/**
 * Merchant policies read the tenant context once per statement (issue 356).
 *
 * Until this change every policy called its three functions for each row it
 * looked at, and the planner guessed their result. The functions now sit in
 * one sub-select that PostgreSQL runs once per statement. These tests hold
 * four things: the number of calls no longer grows with the rows, the rows a
 * session may see and write are exactly those the old predicate allowed, a
 * database still on the old predicate is upgraded by a plain apply, and the
 * Suppliers list opens at the Pro plan's size.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { Client } from "pg";
import { listSuppliers } from "../../../app/services/purchasing/suppliers.server";
import { resolveAuthorityAfterVerifiedAuth } from "../../../app/tenant/bootstrap.server";
import { createTenantDb } from "../../../app/tenant/tenant-db.server";
import { applyEnforcement } from "../apply";
import {
  defaultRuntimeRoleName,
  getBootstrapClient,
  getMigrationClient,
} from "../connection";
import {
  ENFORCEMENT_CONTEXT_VERSION,
  MERCHANT_SQL_TABLES,
  rlsPolicyName,
} from "../manifest";
import { runPreflight } from "../preflight";
import { quoteIdent } from "../sql";
import {
  SUPERSEDED_POLICY_PREDICATE_CODE,
  detectEnforcementDrift,
  verifyEnforcement,
} from "../verify";
import { resetSchemaAndApplyEnforcement } from "./helpers";

const SHOP_A = "policy-once-a.myshopify.com";
const SHOP_B = "policy-once-b.myshopify.com";
const RUNTIME = quoteIdent(defaultRuntimeRoleName());

/**
 * The predicate as it stood before this change, written out here so the
 * comparison does not lean on the tooling it checks.
 */
const OLD_PREDICATE = `"shopId" IS NOT NULL AND "shopId" = stocky_current_tenant_id()
  AND stocky_current_tenant_context_version() = 'phase1-db-tenant-context-v1'
  AND stocky_shop_processing_enabled("shopId")`;

const POLICY_FUNCTIONS = [
  "stocky_current_tenant_context_version",
  "stocky_current_tenant_id",
  "stocky_shop_processing_enabled",
] as const;

async function setContext(
  client: Client,
  tenant: string | null,
  version: string | null,
): Promise<void> {
  if (tenant !== null) {
    await client.query(
      `SELECT set_config('stocky.current_shop_id', $1, true)`,
      [tenant],
    );
  }
  if (version !== null) {
    await client.query(
      `SELECT set_config('stocky.tenant_context_version', $1, true)`,
      [version],
    );
  }
}

/**
 * Runs `fn` as the runtime role inside the open transaction of a superuser.
 * When `fn` fails the transaction is over, and its rollback restores the role.
 */
async function asRuntime<T>(client: Client, fn: () => Promise<T>): Promise<T> {
  await client.query(`SET LOCAL ROLE ${RUNTIME}`);
  const result = await fn();
  await client.query(`RESET ROLE`);
  return result;
}

async function policyFunctionCalls(client: Client): Promise<number> {
  const res = await client.query<{ calls: string }>(
    `SELECT COALESCE(SUM(calls), 0)::text AS calls
     FROM pg_stat_xact_user_functions
     WHERE schemaname = 'public' AND funcname = ANY($1)`,
    [[...POLICY_FUNCTIONS]],
  );
  return Number(res.rows[0].calls);
}

async function putOldPredicateOn(client: Client, table: string): Promise<void> {
  const t = quoteIdent(table);
  const name = (cmd: "select" | "insert" | "update" | "delete") =>
    quoteIdent(rlsPolicyName(table, cmd));
  await client.query(`
    DROP POLICY ${name("select")} ON ${t};
    DROP POLICY ${name("insert")} ON ${t};
    DROP POLICY ${name("update")} ON ${t};
    DROP POLICY ${name("delete")} ON ${t};
    CREATE POLICY ${name("select")} ON ${t} FOR SELECT TO ${RUNTIME}
      USING (${OLD_PREDICATE});
    CREATE POLICY ${name("insert")} ON ${t} FOR INSERT TO ${RUNTIME}
      WITH CHECK (${OLD_PREDICATE});
    CREATE POLICY ${name("update")} ON ${t} FOR UPDATE TO ${RUNTIME}
      USING (${OLD_PREDICATE}) WITH CHECK (${OLD_PREDICATE});
    CREATE POLICY ${name("delete")} ON ${t} FOR DELETE TO ${RUNTIME}
      USING (${OLD_PREDICATE});
  `);
}

describe.sequential("merchant policies read the tenant context once per statement", () => {
  let prisma: PrismaClient;
  let migration: Client;
  let superuser: Client;
  let shopA: string;
  let shopB: string;

  beforeAll(async () => {
    ({ prisma } = await resetSchemaAndApplyEnforcement());
    migration = await getMigrationClient({ requireExplicitMigrationUrl: true });
    superuser = await getBootstrapClient();
    const [a, b] = await Promise.all([
      prisma.shop.create({
        data: { myshopifyDomain: SHOP_A, processingEnabled: true },
      }),
      prisma.shop.create({
        data: { myshopifyDomain: SHOP_B, processingEnabled: true },
      }),
    ]);
    shopA = a.id;
    shopB = b.id;
    // 400 suppliers and 50,000 product links for shop A, the Pro plan's size
    // in issue 356, and a small second shop beside it.
    await migration.query(
      `INSERT INTO "Supplier" (id, shop, "shopId", name, "updatedAt")
       SELECT 'a-sup-' || lpad(s::text, 4, '0'), $1, $2,
              'Supplier ' || lpad(s::text, 4, '0'), now()
       FROM generate_series(0, 399) s`,
      [SHOP_A, shopA],
    );
    await migration.query(
      `INSERT INTO "SupplierSkuMapping" (id, "shopId", "supplierId", "shopifyVariantId")
       SELECT 'a-map-' || n, $1, 'a-sup-' || lpad((n % 400)::text, 4, '0'),
              'gid://shopify/ProductVariant/' || n
       FROM generate_series(1, 50000) n`,
      [shopA],
    );
    await migration.query(
      `INSERT INTO "Supplier" (id, shop, "shopId", name, "updatedAt")
       SELECT 'b-sup-' || s, $1, $2, 'Other shop supplier ' || s, now()
       FROM generate_series(1, 20) s`,
      [SHOP_B, shopB],
    );
    await migration.query(
      `INSERT INTO "SupplierSkuMapping" (id, "shopId", "supplierId", "shopifyVariantId")
       SELECT 'b-map-' || n, $1, 'b-sup-' || (1 + n % 20),
              'gid://shopify/ProductVariant/' || n
       FROM generate_series(1, 200) n`,
      [shopB],
    );
    await migration.query(`ANALYZE "Supplier"; ANALYZE "SupplierSkuMapping"`);
  }, 300_000);

  afterAll(async () => {
    await superuser?.end();
    await migration?.end();
    await prisma?.$disconnect();
  });

  describe("calls do not grow with the rows", () => {
    /**
     * Function calls made by one statement run as the runtime role. Counted
     * with `track_functions`, which only a superuser may switch on, so the
     * superuser session takes the runtime role for the statement itself.
     */
    async function callsOf(
      statement: string,
      values: unknown[] = [],
    ): Promise<{ calls: number; rowCount: number }> {
      await superuser.query(`SET track_functions = 'all'`);
      await superuser.query("BEGIN");
      try {
        await setContext(superuser, shopA, ENFORCEMENT_CONTEXT_VERSION);
        const before = await policyFunctionCalls(superuser);
        const res = await asRuntime(superuser, () =>
          superuser.query(statement, values),
        );
        const after = await policyFunctionCalls(superuser);
        return { calls: after - before, rowCount: res.rowCount ?? 0 };
      } finally {
        await superuser.query("ROLLBACK");
      }
    }

    it("the runtime role is held to its own shop in this harness", async () => {
      const { rowCount } = await callsOf(`SELECT id FROM "Supplier"`);
      expect(rowCount).toBe(400);
    });

    it.each([
      {
        name: "SELECT",
        few: `SELECT id FROM "SupplierSkuMapping" WHERE id = 'a-map-1'`,
        many: `SELECT id FROM "SupplierSkuMapping" WHERE id LIKE 'a-map-%'`,
      },
      {
        name: "UPDATE",
        few: `UPDATE "SupplierSkuMapping" SET moq = 2 WHERE id = 'a-map-1'`,
        many: `UPDATE "SupplierSkuMapping" SET moq = 2 WHERE id LIKE 'a-map-%'`,
      },
      {
        name: "DELETE",
        few: `DELETE FROM "SupplierSkuMapping" WHERE id = 'a-map-1'`,
        many: `DELETE FROM "SupplierSkuMapping" WHERE id LIKE 'a-map-%'`,
      },
    ])("$name: one row and 50,000 rows make the same calls", async (c) => {
      const few = await callsOf(c.few);
      const many = await callsOf(c.many);

      expect(few.rowCount).toBe(1);
      expect(many.rowCount).toBe(50_000);
      expect(few.calls).toBeGreaterThan(0);
      expect(many.calls).toBe(few.calls);
    });

    it("INSERT: one row and 5,000 rows make the same calls", async () => {
      const insert = (rows: number) =>
        callsOf(
          `INSERT INTO "Supplier" (id, shop, "shopId", name, "updatedAt")
           SELECT 'new-' || g, $1, $2, 'New ' || g, now()
           FROM generate_series(1, $3::int) g`,
          [SHOP_A, shopA, rows],
        );
      const few = await insert(1);
      const many = await insert(5_000);

      expect(few.rowCount).toBe(1);
      expect(many.rowCount).toBe(5_000);
      expect(few.calls).toBeGreaterThan(0);
      expect(many.calls).toBe(few.calls);
    });

    it("the plan filters rows on a value computed once, not on the functions", async () => {
      await superuser.query("BEGIN");
      try {
        await setContext(superuser, shopA, ENFORCEMENT_CONTEXT_VERSION);
        const res = await asRuntime(superuser, () =>
          superuser.query<{ "QUERY PLAN": string }>(
            `EXPLAIN (COSTS OFF) SELECT count(*) FROM "SupplierSkuMapping"`,
          ),
        );
        const lines = res.rows.map((r) => r["QUERY PLAN"]);
        expect(lines.some((l) => /InitPlan/.test(l))).toBe(true);
        // No scan, filter or join condition names a policy function.
        expect(lines.filter((l) => /stocky_/.test(l))).toEqual([]);
      } finally {
        await superuser.query("ROLLBACK");
      }
    });
  });

  describe("the rows allowed are exactly those the old predicate allowed", () => {
    const TENANTS = ["unset", "empty", "A", "B", "unknown"] as const;
    const VERSIONS = ["unset", "wrong", "right"] as const;

    const tenantValue = (t: (typeof TENANTS)[number]): string | null =>
      ({ unset: null, empty: "", A: shopA, B: shopB, unknown: "no-such-shop" })[t];
    const versionValue = (v: (typeof VERSIONS)[number]): string | null =>
      ({ unset: null, wrong: "wrong-version", right: ENFORCEMENT_CONTEXT_VERSION })[v];

    const CASES = TENANTS.flatMap((tenant) =>
      VERSIONS.flatMap((version) =>
        [true, false].map((processingA) => ({ tenant, version, processingA })),
      ),
    );

    /**
     * What the old predicate allows in the session's context, computed by the
     * superuser, whom row-level security does not filter.
     */
    async function oldPredicateAllows(): Promise<{
      visible: string[];
      insertA: boolean;
      insertB: boolean;
    }> {
      const visible = await superuser.query<{ id: string }>(
        `SELECT id FROM "Supplier" WHERE ${OLD_PREDICATE} ORDER BY id`,
      );
      const insert = await superuser.query<{ a: boolean; b: boolean }>(
        `SELECT
           COALESCE((SELECT ${OLD_PREDICATE} FROM (SELECT $1::text AS "shopId") r), false) AS a,
           COALESCE((SELECT ${OLD_PREDICATE} FROM (SELECT $2::text AS "shopId") r), false) AS b`,
        [shopA, shopB],
      );
      return {
        visible: visible.rows.map((r) => r.id),
        insertA: insert.rows[0].a,
        insertB: insert.rows[0].b,
      };
    }

    /** Whether the runtime role may insert a supplier for `shopId`. */
    async function runtimeMayInsert(shopId: string): Promise<boolean> {
      // The savepoint's rollback undoes the insert and the role with it.
      await superuser.query("SAVEPOINT try_insert");
      try {
        await superuser.query(`SET LOCAL ROLE ${RUNTIME}`);
        await superuser.query(
          `INSERT INTO "Supplier" (id, shop, "shopId", name, "updatedAt")
           VALUES ('matrix-' || $1, 'matrix', $1, 'Matrix', now())`,
          [shopId],
        );
        return true;
      } catch (err) {
        expect(String(err)).toMatch(/row-level security policy/);
        return false;
      } finally {
        await superuser.query("ROLLBACK TO SAVEPOINT try_insert");
      }
    }

    it.each(CASES)(
      "tenant $tenant, version $version, shop A processing $processingA",
      async ({ tenant, version, processingA }) => {
        await superuser.query("BEGIN");
        try {
          await superuser.query(
            `UPDATE "Shop" SET "processingEnabled" = $2 WHERE id = $1`,
            [shopA, processingA],
          );
          await setContext(superuser, tenantValue(tenant), versionValue(version));
          const old = await oldPredicateAllows();

          const visible = await asRuntime(superuser, () =>
            superuser.query<{ id: string }>(
              `SELECT id FROM "Supplier" ORDER BY id`,
            ),
          );
          expect(visible.rows.map((r) => r.id)).toEqual(old.visible);

          const updated = await asRuntime(superuser, () =>
            superuser.query(`UPDATE "Supplier" SET "vendorNotes" = 'seen'`),
          );
          expect(updated.rowCount).toBe(old.visible.length);

          expect(await runtimeMayInsert(shopA)).toBe(old.insertA);
          expect(await runtimeMayInsert(shopB)).toBe(old.insertB);

          const oldDeletable = await superuser.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM "SupplierSkuMapping" WHERE ${OLD_PREDICATE}`,
          );
          const deleted = await asRuntime(superuser, () =>
            superuser.query(`DELETE FROM "SupplierSkuMapping"`),
          );
          expect(deleted.rowCount).toBe(Number(oldDeletable.rows[0].n));
        } finally {
          await superuser.query("ROLLBACK");
        }
      },
    );

    it("the cases above cover a context that sees rows and ones that see none", async () => {
      await superuser.query("BEGIN");
      try {
        await setContext(superuser, shopA, ENFORCEMENT_CONTEXT_VERSION);
        expect((await oldPredicateAllows()).visible).toHaveLength(400);
        await setContext(superuser, shopB, ENFORCEMENT_CONTEXT_VERSION);
        expect((await oldPredicateAllows()).visible).toHaveLength(20);
        await setContext(superuser, shopA, "wrong-version");
        expect((await oldPredicateAllows()).visible).toHaveLength(0);
      } finally {
        await superuser.query("ROLLBACK");
      }
    });

    it.each(["force_generic_plan", "force_custom_plan"])(
      "a prepared statement follows the tenant of each transaction on one connection (%s)",
      async (planCacheMode) => {
        const counted = {
          name: `suppliers_seen_${planCacheMode}`,
          text: `SELECT count(*)::int AS n FROM "Supplier"`,
        };
        const seenAs = async (
          tenant: string | null,
          version: string | null,
        ): Promise<number> => {
          await superuser.query("BEGIN");
          try {
            await superuser.query(
              `SET LOCAL plan_cache_mode = ${planCacheMode}`,
            );
            await setContext(superuser, tenant, version);
            const res = await asRuntime(superuser, () =>
              superuser.query<{ n: number }>(counted),
            );
            return res.rows[0].n;
          } finally {
            await superuser.query("ROLLBACK");
          }
        };

        expect(await seenAs(shopA, ENFORCEMENT_CONTEXT_VERSION)).toBe(400);
        expect(await seenAs(shopB, ENFORCEMENT_CONTEXT_VERSION)).toBe(20);
        expect(await seenAs(null, ENFORCEMENT_CONTEXT_VERSION)).toBe(0);
        expect(await seenAs(shopA, "wrong-version")).toBe(0);
        expect(await seenAs(shopA, ENFORCEMENT_CONTEXT_VERSION)).toBe(400);
      },
    );
  });

  describe("the Suppliers list at the Pro plan's size", () => {
    it("lists 400 suppliers with 50,000 product links well inside the request limit", async () => {
      const { tenant } = await resolveAuthorityAfterVerifiedAuth({
        verifiedDomain: SHOP_A,
        source: "verified_admin_request",
        correlationId: "policy-once-per-query-test",
        createIfMissing: false,
      });
      const db = createTenantDb(tenant);

      const started = performance.now();
      const result = await listSuppliers(db, { status: "ACTIVE", page: 1 });
      const elapsedMs = performance.now() - started;

      expect(result.suppliers).toHaveLength(50);
      expect(result.hasNextPage).toBe(true);
      expect(result.suppliers.every((s) => s.productCount === 125)).toBe(true);
      // The old policies took about a minute here and the request failed at
      // its 15 second limit. The same list now takes well under a second.
      expect(elapsedMs).toBeLessThan(5_000);
    });
  });

  describe("a database still on the old predicate", () => {
    const withOldPredicateEverywhere = async () => {
      for (const table of MERCHANT_SQL_TABLES) {
        await putOldPredicateOn(migration, table);
      }
    };

    it("is reported as waiting for apply, not as tampering", async () => {
      await withOldPredicateEverywhere();

      const verify = await verifyEnforcement(migration);
      expect(verify.ok).toBe(false);
      expect(new Set(verify.issues.map((i) => i.code))).toEqual(
        new Set([SUPERSEDED_POLICY_PREDICATE_CODE]),
      );
      // One USING or WITH CHECK clause each for select, insert and delete,
      // and both for update.
      expect(verify.issues).toHaveLength(MERCHANT_SQL_TABLES.length * 5);
      expect((await detectEnforcementDrift(migration)).ok).toBe(false);

      const preflight = await runPreflight(migration, { mode: "resume" });
      expect(preflight.ok).toBe(true);
      expect(preflight.driftClass).toBe("policy_upgrade_pending");
      expect(preflight.dangerousDriftCodes).toBeUndefined();
      expect(preflight.globalFailures).toEqual([]);
    });

    it("is not accepted as finished", async () => {
      const preflight = await runPreflight(migration, { mode: "final" });
      expect(preflight.ok).toBe(false);
      expect(preflight.globalFailures).toContain("policy_upgrade_pending");
    });

    it("still refuses a tampered policy while the upgrade is waiting", async () => {
      await migration.query(`
        DROP POLICY "Supplier_tenant_select" ON "Supplier";
        CREATE POLICY "Supplier_tenant_select" ON "Supplier"
          FOR SELECT TO ${RUNTIME} USING (true);
      `);
      try {
        const preflight = await runPreflight(migration, { mode: "resume" });
        expect(preflight.ok).toBe(false);
        expect(preflight.driftClass).toBe("repair_authorization_required");
        expect(preflight.dangerousDriftCodes).toContain(
          "dangerous_definition_drift:policy_using_drift:Supplier",
        );
        expect((await applyEnforcement(migration, { apply: true })).ok).toBe(
          false,
        );
      } finally {
        await putOldPredicateOn(migration, "Supplier");
      }
    });

    it("does not take a weaker look-alike for the old predicate", async () => {
      await migration.query(`
        DROP POLICY "Supplier_tenant_select" ON "Supplier";
        CREATE POLICY "Supplier_tenant_select" ON "Supplier"
          FOR SELECT TO ${RUNTIME}
          USING ("shopId" IS NOT NULL AND "shopId" = stocky_current_tenant_id()
            AND stocky_current_tenant_context_version() = 'phase1-db-tenant-context-v1');
      `);
      try {
        const preflight = await runPreflight(migration, { mode: "resume" });
        expect(preflight.ok).toBe(false);
        expect(preflight.dangerousDriftCodes).toContain(
          "dangerous_definition_drift:policy_using_drift:Supplier",
        );
      } finally {
        await putOldPredicateOn(migration, "Supplier");
      }
    });

    it("is upgraded by a plain apply, with no drift acknowledgement", async () => {
      const applied = await applyEnforcement(migration, { apply: true });
      expect(applied.ok).toBe(true);

      expect((await verifyEnforcement(migration)).ok).toBe(true);
      expect((await detectEnforcementDrift(migration)).ok).toBe(true);
      const preflight = await runPreflight(migration, { mode: "resume" });
      expect(preflight.ok).toBe(true);
      expect(preflight.driftClass).toBe("clean");
    });

    it("an apply stopped halfway leaves old and new policies, and resumes", async () => {
      await withOldPredicateEverywhere();
      const stopAfter = `rls:${MERCHANT_SQL_TABLES[0]}`;
      const stopped = await applyEnforcement(migration, {
        apply: true,
        failAfterStepId: stopAfter,
      });
      expect(stopped.ok).toBe(false);

      const verify = await verifyEnforcement(migration);
      expect(new Set(verify.issues.map((i) => i.code))).toEqual(
        new Set([SUPERSEDED_POLICY_PREDICATE_CODE]),
      );
      expect(verify.issues).toHaveLength((MERCHANT_SQL_TABLES.length - 1) * 5);

      expect((await applyEnforcement(migration, { apply: true })).ok).toBe(true);
      expect((await verifyEnforcement(migration)).ok).toBe(true);
    });
  });
});
