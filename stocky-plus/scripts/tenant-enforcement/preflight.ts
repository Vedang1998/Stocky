/**
 * Zero-unresolved enforcement preflight — fail-closed, non-mutating.
 * Never logs merchant data values — only table names and safe counts.
 *
 * Modes (F-PR3-01):
 *   initial — data readiness before first enforcement; requires Prisma schema drift ok
 *   resume  — allows already-correct prior enforcement objects; skips Prisma drift
 *             when partial/complete enforcement divergence is present
 *   final   — requires complete exact enforcement (used by drift CLI path)
 */
import type { Client } from "pg";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  COMPOSITE_FOREIGN_KEYS,
  COMPOSITE_PARENT_KEYS,
  MERCHANT_SQL_TABLES,
  MERCHANT_TABLES,
} from "./manifest";
import { quoteIdent } from "./sql";

const APP_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

export type PreflightMode = "initial" | "resume" | "final";

export type TablePreflight = {
  table: string;
  shopIdColumnExists: boolean;
  rowCount: number;
  nullShopIdCount: number;
  openQuarantineCount: number;
  parentMismatchCount: number;
  crossDomainMismatchCount: number;
  orphanParentRefCount: number;
  duplicateCompositeKeyCount: number;
  ok: boolean;
  failures: string[];
};

export type EnforcementProgress = {
  forcedRlsCount: number;
  enabledRlsCount: number;
  notNullCount: number;
  compositeFkCount: number;
  partial: boolean;
  complete: boolean;
  notStarted: boolean;
};

export type PreflightResult = {
  event: "tenant_enforcement_preflight";
  ok: boolean;
  mode: PreflightMode;
  merchantTableCount: number;
  tables: TablePreflight[];
  globalFailures: string[];
  productionDataInspected: false;
  mutating: false;
  progress: EnforcementProgress;
  recoveryHint?: string;
  /**
   * Classification of resume-preflight findings (F-PR3C-07).
   * incomplete_enforcement — missing objects from interrupted apply
   * known_safe_partial_state — partial but safe to resume
   * dangerous_definition_drift — policy/trigger/FK tampering
   * dangerous_privilege_drift — grants/membership/default ACL
   * repair_authorization_required — needs --acknowledge-dangerous-drift-repair
   * policy_upgrade_pending — complete, but policies carry the previous
   *   approved tenant predicate; apply rewrites them
   */
  driftClass?:
    | "incomplete_enforcement"
    | "known_safe_partial_state"
    | "policy_upgrade_pending"
    | "dangerous_definition_drift"
    | "dangerous_privilege_drift"
    | "repair_authorization_required"
    | "clean";
  dangerousDriftCodes?: string[];
};

async function columnExists(
  client: Client,
  table: string,
  column: string,
): Promise<boolean> {
  const res = await client.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`,
    [table, column],
  );
  return (res.rowCount ?? 0) > 0;
}

async function countNullShopId(client: Client, table: string): Promise<number> {
  const res = await client.query<{ c: string }>(
    `SELECT COUNT(*)::text AS c FROM ${quoteIdent(table)} WHERE ${quoteIdent("shopId")} IS NULL`,
  );
  return Number(res.rows[0]?.c ?? 0);
}

async function countRows(client: Client, table: string): Promise<number> {
  const res = await client.query<{ c: string }>(
    `SELECT COUNT(*)::text AS c FROM ${quoteIdent(table)}`,
  );
  return Number(res.rows[0]?.c ?? 0);
}

async function countOpenQuarantine(
  client: Client,
  table: string,
): Promise<number> {
  const exists = await client.query(
    `SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = 'TenantOwnershipIssue'`,
  );
  if ((exists.rowCount ?? 0) === 0) return 0;
  const res = await client.query<{ c: string }>(
    `SELECT COUNT(*)::text AS c FROM "TenantOwnershipIssue"
     WHERE "tableName" = $1 AND status = 'OPEN'`,
    [table],
  );
  return Number(res.rows[0]?.c ?? 0);
}

/**
 * Child rows whose parent reference does not hold up under a composite
 * foreign key.
 *
 * Most tables point at their parent's row id, which names one row across all
 * shops: the parent can be found by id alone, and a parent under another shop
 * is a tenant mismatch.
 *
 * Catalog and order facts point at a key that is unique only within a shop
 * (a Shopify GID). There the parent is the row with the child's shop and that
 * key, so the two must be matched together; a child without one is an orphan
 * whichever other shops hold the same key. A NULL reference is not checked,
 * as for the foreign key itself. Looking these parents up by row id counted
 * every fact row as an orphan.
 */
async function countParentMismatches(
  client: Client,
  child: string,
  childColumn: string,
  parent: string,
  parentKeyColumn: string,
): Promise<{ mismatch: number; orphan: number }> {
  const shopId = quoteIdent("shopId");
  const reference = quoteIdent(childColumn);
  const sql =
    parentKeyColumn === "id"
      ? `
    SELECT
      COUNT(*) FILTER (
        WHERE c.${shopId} IS NOT NULL
          AND p.${shopId} IS NOT NULL
          AND c.${shopId} IS DISTINCT FROM p.${shopId}
      )::text AS mismatch,
      COUNT(*) FILTER (WHERE p.id IS NULL)::text AS orphan
    FROM ${quoteIdent(child)} c
    LEFT JOIN ${quoteIdent(parent)} p ON p.id = c.${reference}
  `
      : `
    SELECT '0' AS mismatch, COUNT(*)::text AS orphan
    FROM ${quoteIdent(child)} c
    WHERE c.${reference} IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM ${quoteIdent(parent)} p
        WHERE p.${shopId} = c.${shopId}
          AND p.${quoteIdent(parentKeyColumn)} = c.${reference}
      )
  `;
  const res = await client.query<{ mismatch: string; orphan: string }>(sql);
  return {
    mismatch: Number(res.rows[0]?.mismatch ?? 0),
    orphan: Number(res.rows[0]?.orphan ?? 0),
  };
}

async function countDuplicateCompositeKeys(
  client: Client,
  table: string,
): Promise<number> {
  const res = await client.query<{ c: string }>(
    `SELECT COUNT(*)::text AS c FROM (
       SELECT ${quoteIdent("shopId")}, id
       FROM ${quoteIdent(table)}
       WHERE ${quoteIdent("shopId")} IS NOT NULL
       GROUP BY 1, 2
       HAVING COUNT(*) > 1
     ) d`,
  );
  return Number(res.rows[0]?.c ?? 0);
}

function runExternalCheck(command: string, args: string[]): string | null {
  try {
    execFileSync("npm", ["run", command, ...args], {
      cwd: APP_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
    return null;
  } catch (err) {
    const e = err as { status?: number; message?: string };
    return `${command}_failed_exit_${e.status ?? "unknown"}`;
  }
}

export async function assessEnforcementProgress(
  client: Client,
): Promise<EnforcementProgress> {
  const forced = await client.query<{ c: string }>(
    `SELECT COUNT(*)::text AS c
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname = ANY($1::text[])
       AND c.relforcerowsecurity`,
    [MERCHANT_SQL_TABLES],
  );
  const enabled = await client.query<{ c: string }>(
    `SELECT COUNT(*)::text AS c
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname = ANY($1::text[])
       AND c.relrowsecurity`,
    [MERCHANT_SQL_TABLES],
  );
  const notNull = await client.query<{ c: string }>(
    `SELECT COUNT(*)::text AS c
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = ANY($1::text[])
       AND column_name = 'shopId'
       AND is_nullable = 'NO'`,
    [MERCHANT_SQL_TABLES],
  );
  const cfkNames = COMPOSITE_FOREIGN_KEYS.map((f) => f.name);
  const cfk = await client.query<{ c: string }>(
    `SELECT COUNT(*)::text AS c
     FROM pg_constraint c
     JOIN pg_class t ON t.oid = c.conrelid
     JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public'
       AND c.contype = 'f'
       AND c.conname = ANY($1::text[])`,
    [cfkNames],
  );

  const forcedRlsCount = Number(forced.rows[0]?.c ?? 0);
  const enabledRlsCount = Number(enabled.rows[0]?.c ?? 0);
  const notNullCount = Number(notNull.rows[0]?.c ?? 0);
  const compositeFkCount = Number(cfk.rows[0]?.c ?? 0);
  const complete =
    forcedRlsCount === MERCHANT_SQL_TABLES.length &&
    notNullCount === MERCHANT_SQL_TABLES.length &&
    compositeFkCount === COMPOSITE_FOREIGN_KEYS.length;
  const notStarted =
    forcedRlsCount === 0 &&
    enabledRlsCount === 0 &&
    notNullCount === 0 &&
    compositeFkCount === 0;
  const partial = !complete && !notStarted;

  return {
    forcedRlsCount,
    enabledRlsCount,
    notNullCount,
    compositeFkCount,
    partial,
    complete,
    notStarted,
  };
}

export async function runPreflight(
  client: Client,
  options: {
    mode?: PreflightMode;
    acknowledgeDangerousDriftRepair?: boolean;
  } = {},
): Promise<PreflightResult> {
  const mode: PreflightMode = options.mode ?? "resume";
  const globalFailures: string[] = [];
  const tables: TablePreflight[] = [];

  let progress: EnforcementProgress;
  try {
    progress = await assessEnforcementProgress(client);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      event: "tenant_enforcement_preflight",
      ok: false,
      mode,
      merchantTableCount: MERCHANT_SQL_TABLES.length,
      tables: [],
      globalFailures: [`preflight_catalog_error:${message}`],
      productionDataInspected: false,
      mutating: false,
      progress: {
        forcedRlsCount: 0,
        enabledRlsCount: 0,
        notNullCount: 0,
        compositeFkCount: 0,
        partial: false,
        complete: false,
        notStarted: true,
      },
      recoveryHint:
        "Catalog read failed (lock/timeout?). Retry preflight; no mutation occurred.",
    };
  }

  // Prisma schema drift — only for initial/not-started. After any enforcement
  // divergence (NOT NULL / composite FK / RLS), live DB intentionally diverges.
  const skipPrismaDrift =
    mode === "resume" ||
    mode === "final" ||
    progress.partial ||
    progress.complete;
  if (!skipPrismaDrift) {
    const driftFail = runExternalCheck("tenant:schema:drift", []);
    if (driftFail) globalFailures.push(driftFail);
  }

  // Access inventory freshness — only skip in disposable fixture tests.
  // Refuse skip when STOCKY_PREFLIGHT_ALLOW_SKIP_ACCESS_INVENTORY is unset
  // AND NODE_ENV=production.
  const skipInv = process.env.STOCKY_PREFLIGHT_SKIP_ACCESS_INVENTORY === "1";
  if (skipInv && process.env.NODE_ENV === "production") {
    globalFailures.push("preflight_skip_access_inventory_forbidden_in_production");
  } else if (!skipInv) {
    const invFail = runExternalCheck("tenant:access:inventory:check", []);
    if (invFail) globalFailures.push(invFail);
  }

  const idxFail = runExternalCheck("tenant:indexes:verify", []);
  if (idxFail) globalFailures.push(idxFail);

  for (const spec of MERCHANT_TABLES) {
    const failures: string[] = [];
    const shopIdColumnExists = await columnExists(client, spec.sqlTable, "shopId");
    if (!shopIdColumnExists) failures.push("shopId_column_missing");

    const rowCount = shopIdColumnExists
      ? await countRows(client, spec.sqlTable)
      : 0;
    const nullShopIdCount = shopIdColumnExists
      ? await countNullShopId(client, spec.sqlTable)
      : -1;
    if (nullShopIdCount > 0) failures.push("null_shopId_rows");

    const openQuarantineCount = await countOpenQuarantine(client, spec.sqlTable);
    if (openQuarantineCount > 0) failures.push("open_quarantine_issues");

    let parentMismatchCount = 0;
    let orphanParentRefCount = 0;
    let crossDomainMismatchCount = 0;

    for (const fk of COMPOSITE_FOREIGN_KEYS.filter(
      (f) => f.childTable === spec.sqlTable,
    )) {
      const { mismatch, orphan } = await countParentMismatches(
        client,
        fk.childTable,
        fk.childColumns[1],
        fk.parentTable,
        fk.parentColumns[1],
      );
      if (fk.purpose === "cross_domain" || fk.purpose === "secondary_lineage") {
        crossDomainMismatchCount += mismatch;
      } else {
        parentMismatchCount += mismatch;
      }
      orphanParentRefCount += orphan;
    }

    if (parentMismatchCount > 0) failures.push("parent_tenant_mismatch");
    if (crossDomainMismatchCount > 0) failures.push("cross_domain_mismatch");
    if (orphanParentRefCount > 0) failures.push("orphan_parent_refs");

    const duplicateCompositeKeyCount = shopIdColumnExists
      ? await countDuplicateCompositeKeys(client, spec.sqlTable)
      : 0;
    if (duplicateCompositeKeyCount > 0) {
      failures.push("duplicate_composite_keys");
    }

    tables.push({
      table: spec.sqlTable,
      shopIdColumnExists,
      rowCount,
      nullShopIdCount,
      openQuarantineCount,
      parentMismatchCount,
      crossDomainMismatchCount,
      orphanParentRefCount,
      duplicateCompositeKeyCount,
      ok: failures.length === 0,
      failures,
    });
  }

  const globalOpen = await client
    .query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM "TenantOwnershipIssue" WHERE status = 'OPEN'`,
    )
    .catch(() => ({ rows: [{ c: "0" }] }));
  if (Number(globalOpen.rows[0]?.c ?? 0) > 0) {
    globalFailures.push("global_open_quarantine_issues");
  }

  for (const key of COMPOSITE_PARENT_KEYS) {
    const pr1Existing = MERCHANT_TABLES.find(
      (t) => t.sqlTable === key.table && t.existingShopIdIdUnique,
    );
    if (!pr1Existing) continue;
    const idx = await client.query(
      `SELECT i.indisvalid
       FROM pg_class c
       JOIN pg_index i ON i.indexrelid = c.oid
       JOIN pg_class t ON t.oid = i.indrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       WHERE n.nspname = 'public' AND c.relname = $1 AND t.relname = $2`,
      [key.name, key.table],
    );
    if ((idx.rowCount ?? 0) === 0) {
      globalFailures.push(`missing_pr1_composite_index:${key.name}`);
    } else if (!idx.rows[0].indisvalid) {
      globalFailures.push(`invalid_pr1_composite_index:${key.name}`);
    }
  }

  if (mode === "final" && !progress.complete) {
    globalFailures.push(
      `enforcement_incomplete:forced=${progress.forcedRlsCount}/${MERCHANT_SQL_TABLES.length}`,
    );
  }

  // F-PR3C-07: resume/final preflight must distinguish incomplete vs dangerous drift.
  const dangerousDriftCodes: string[] = [];
  let driftClass: NonNullable<PreflightResult["driftClass"]> = "clean";

  if (mode === "resume" || mode === "final") {
    const { SUPERSEDED_POLICY_PREDICATE_CODE, verifyEnforcement } =
      await import("./verify");
    const {
      verifyRoles,
      collectDefaultAclFailures,
      merchantTablesWithRuntimeDml,
    } = await import("./roles");
    const { defaultRuntimeRoleName } = await import("./connection");

    const def = await verifyEnforcement(client);
    // Incomplete/missing codes are expected during interrupted apply resume.
    // Tampered/altered definitions are dangerous and require acknowledgement.
    const incompleteCode =
      /_(missing|not_enabled|not_forced|nullable)$|^fk_missing$|^composite_key_missing$|^policy_count_mismatch$|^rls_not_|^not_null_check_unvalidated$|^fk_not_validated$/;
    // Missing objects are resumable only during a genuine first/partial apply.
    // Once every merchant table has the terminal NOT NULL + FORCE RLS posture,
    // a later missing FK/policy or disabled RLS is tampering, not harmless
    // incompleteness. This also prevents ordinary apply from silently erasing
    // drift while runtime DML is already live.
    const terminalTablePosture =
      progress.forcedRlsCount === MERCHANT_SQL_TABLES.length &&
      progress.notNullCount === MERCHANT_SQL_TABLES.length;
    // The same holds for one table as soon as the runtime role can use it:
    // when a later migration has added a table, enforcement is incomplete
    // again, but only for that table. A missing object on a table that is
    // already in use is still tampering (SEC-22).
    const inRuntimeUse = await merchantTablesWithRuntimeDml(client);
    const definitionDanger = def.issues.filter(
      (i) =>
        (!incompleteCode.test(i.code) ||
          terminalTablePosture ||
          (i.table !== undefined && inRuntimeUse.has(i.table))) &&
        /^(policy_|trigger_|fk_|composite_|rls_|shopId_|helper_|unexpected_|not_null_)/.test(
          i.code,
        ),
    );
    for (const issue of definitionDanger) {
      const code = issue.table
        ? `dangerous_definition_drift:${issue.code}:${issue.table}`
        : `dangerous_definition_drift:${issue.code}`;
      dangerousDriftCodes.push(code);
    }

    const roles = await verifyRoles(client, {
      requireMerchantDml: progress.complete,
    });
    const privilegeDanger = roles.failures.filter(
      (f) =>
        !f.startsWith("missing_priv:") &&
        !f.startsWith("missing_execute_") &&
        !f.startsWith("runtime_role_missing") &&
        (f.startsWith("public_grant:") ||
          f.startsWith("excess_") ||
          f.startsWith("member_of") ||
          f.startsWith("admin_option") ||
          f.startsWith("runtime_has_") ||
          f.startsWith("runtime_is_") ||
          f.startsWith("runtime_can_") ||
          f.startsWith("runtime_owns_") ||
          f.startsWith("unsafe_default_") ||
          f.startsWith("public_schema_create") ||
          f.startsWith("unexpected_merchant_priv") ||
          f.startsWith("excess_sequence")),
    );
    for (const f of privilegeDanger) {
      dangerousDriftCodes.push(`dangerous_privilege_drift:${f}`);
    }

    // Incomplete (missing objects) vs tampered (altered definitions):
    // if progress is partial and only missing_* / incomplete codes exist, that
    // is known_safe_partial_state. Altered policies/triggers/grants are dangerous.
    if (dangerousDriftCodes.length > 0) {
      const hasDefinition = dangerousDriftCodes.some((c) =>
        c.startsWith("dangerous_definition_drift:"),
      );
      const hasPrivilege = dangerousDriftCodes.some((c) =>
        c.startsWith("dangerous_privilege_drift:"),
      );
      driftClass = hasPrivilege
        ? "dangerous_privilege_drift"
        : hasDefinition
          ? "dangerous_definition_drift"
          : "repair_authorization_required";

      if (!options.acknowledgeDangerousDriftRepair) {
        driftClass = "repair_authorization_required";
        for (const code of dangerousDriftCodes) {
          globalFailures.push(code);
        }
        globalFailures.push(
          "repair_authorization_required:pass_--acknowledge-dangerous-drift-repair",
        );
      }
      // When acknowledged, leave ok based on data-readiness failures only;
      // apply may normalize definition drift. Wrong same-named FKs still refuse.
    } else if (progress.partial) {
      driftClass = "known_safe_partial_state";
    } else if (!progress.complete && !progress.notStarted) {
      driftClass = "incomplete_enforcement";
    } else if (progress.notStarted) {
      driftClass = "incomplete_enforcement";
    } else if (
      def.issues.some((i) => i.code === SUPERSEDED_POLICY_PREDICATE_CODE)
    ) {
      driftClass = "policy_upgrade_pending";
      if (mode === "final") globalFailures.push("policy_upgrade_pending");
    } else {
      driftClass = "clean";
    }

    // Default ACLs always surface even when roles.verify is otherwise clean.
    const defaults = await collectDefaultAclFailures(
      client,
      defaultRuntimeRoleName(),
    );
    for (const d of defaults) {
      if (!dangerousDriftCodes.includes(`dangerous_privilege_drift:${d}`)) {
        dangerousDriftCodes.push(`dangerous_privilege_drift:${d}`);
        if (!options.acknowledgeDangerousDriftRepair) {
          globalFailures.push(`dangerous_privilege_drift:${d}`);
          driftClass = "repair_authorization_required";
        }
      }
    }
  }

  const ok = globalFailures.length === 0 && tables.every((t) => t.ok);

  return {
    event: "tenant_enforcement_preflight",
    ok,
    mode,
    merchantTableCount: MERCHANT_SQL_TABLES.length,
    tables,
    globalFailures,
    productionDataInspected: false,
    mutating: false,
    progress,
    driftClass,
    dangerousDriftCodes:
      dangerousDriftCodes.length > 0 ? dangerousDriftCodes : undefined,
    recoveryHint: !ok && dangerousDriftCodes.length > 0
      ? "Dangerous definition/privilege drift detected — re-run with --acknowledge-dangerous-drift-repair only after reviewing exact codes; verifiers remain read-only"
      : progress.partial
        ? "Partial enforcement detected — resume apply is allowed; Prisma drift gate skipped"
        : driftClass === "policy_upgrade_pending"
          ? "Policies carry the previous tenant predicate — enforcement apply rewrites them"
        : progress.complete
          ? "Enforcement complete — use tenant:enforcement:drift for final definition checks"
          : undefined,
  };
}
