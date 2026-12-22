/**
 * The whole release sequence, twice, as a migration owner that is not a
 * superuser, on a database that owner owns.
 *
 * The sync roles keep their real names, because the migrations name them. A
 * role that already exists in this cluster was made by the bootstrap
 * superuser, so the owner is given what a role's creator holds on PostgreSQL
 * 16 and later: membership WITH ADMIN OPTION and nothing else. A role that
 * does not exist yet is created by the owner during the release.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import {
  ensureFunctionOwnerRole,
  withPrivilegesOfRole,
} from "../../sync-control-plane/owner-role";
import {
  defaultPrivacyErasureOwnerRoleName,
  provisionPrivacyErasureOwner,
  verifyPrivacyErasure,
} from "../../sync-control-plane/privacy-erasure";
import {
  defaultControlPlaneRoleName,
  defaultReceiptProbeOwnerRoleName,
} from "../../sync-control-plane/roles";
import { getBootstrapClient } from "../connection";
import {
  createNonSuperuserMigrationOwnerFixture,
  destroyNonSuperuserMigrationOwnerFixture,
  requireRuntimeRolePassword,
  type NonSuperuserOwnerFixture,
} from "./helpers";

const APP_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

const npmRun = (script: string, ...args: string[]): string[] =>
  args.length === 0
    ? ["npm", "run", "-s", script]
    : ["npm", "run", "-s", script, "--", ...args];

/** The release steps, in the order a deploy runs them. */
const RELEASE_COMMANDS: string[][] = [
  ["npx", "prisma", "migrate", "deploy"],
  npmRun("tenant:indexes:apply", "--apply"),
  npmRun("tenant:indexes:verify"),
  npmRun("tenant:roles:provision", "--apply"),
  npmRun("tenant:enforcement:preflight"),
  npmRun("tenant:enforcement:apply", "--apply"),
  npmRun("sync:roles:provision", "--apply"),
  npmRun("tenant:roles:verify"),
  npmRun("tenant:rls:verify"),
  npmRun("tenant:immutability:verify"),
  npmRun("tenant:enforcement:verify"),
  npmRun("tenant:enforcement:drift"),
  npmRun("sync:roles:verify"),
];

const RECEIPT_PROBE = "public.stocky_has_application_receipt(text, text)";

/** What a migration that changes a handed-over function runs around it. */
const openOwnerRole = (role: string) => `DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}')
     AND NOT pg_has_role(current_user, '${role}', 'USAGE') THEN
    GRANT "${role}" TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END $$`;
const closeOwnerRole = (role: string) => `DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE "${role}" FROM CURRENT_USER;
  END IF;
END $$`;

describe.sequential("release as a non-superuser migration owner", () => {
  const controlPlane = defaultControlPlaneRoleName();
  const probeOwner = defaultReceiptProbeOwnerRoleName();
  const erasureOwner = defaultPrivacyErasureOwnerRoleName();
  const syncRoles = [controlPlane, probeOwner, erasureOwner];
  /** Sync roles the bootstrap superuser had made before this file ran. */
  const preexisting: string[] = [];

  let fixture: NonSuperuserOwnerFixture;
  let owner: Client;
  let bootstrap: Client;

  const creatorEdge = (role: string) =>
    `GRANT "${role}" TO "${fixture.migrationOwner}" WITH ADMIN TRUE, INHERIT FALSE, SET FALSE`;

  const urlFor = (role: string, password: string): string => {
    const url = new URL(fixture.migrationUrl);
    url.username = role;
    url.password = password;
    return url.toString();
  };

  const memberships = async (role: string): Promise<string[]> => {
    const rows = await owner.query<{ edge: string }>(
      `SELECT m.rolname || ' admin=' || am.admin_option || ' inherit=' ||
              am.inherit_option || ' set=' || am.set_option AS edge
         FROM pg_auth_members am
         JOIN pg_roles r ON r.oid = am.roleid
         JOIN pg_roles m ON m.oid = am.member
        WHERE r.rolname = $1
        ORDER BY 1`,
      [role],
    );
    return rows.rows.map((row) => row.edge);
  };

  const runRelease = (): void => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DATABASE_URL: fixture.migrationUrl,
      DATABASE_MIGRATION_URL: fixture.migrationUrl,
      TENANT_MAINTENANCE_DATABASE_URL: fixture.migrationUrl,
      STOCKY_RUNTIME_ROLE: fixture.runtimeRole,
      STOCKY_RUNTIME_ROLE_PASSWORD: fixture.runtimePassword,
      STOCKY_MIGRATION_ROLE: fixture.migrationOwner,
      STOCKY_REQUIRE_NONSUPERUSER_OWNER: "1",
    };
    // A release is given the migration URL only: no superuser, no app role.
    delete env.STOCKY_BOOTSTRAP_DATABASE_URL;
    delete env.DATABASE_RUNTIME_URL;
    delete env.DATABASE_CONTROL_PLANE_URL;
    for (const [command, ...args] of RELEASE_COMMANDS) {
      const step = spawnSync(command, args, {
        cwd: APP_ROOT,
        env,
        encoding: "utf8",
      });
      if (step.status !== 0) {
        throw new Error(
          `release step failed (exit ${step.status}): ${[command, ...args].join(" ")}\n` +
            `${step.stdout}\n${step.stderr}`.slice(-4000),
        );
      }
    }
  };

  beforeAll(async () => {
    requireRuntimeRolePassword();
    fixture = await createNonSuperuserMigrationOwnerFixture("release");
    bootstrap = await getBootstrapClient();
    for (const role of syncRoles) {
      const exists = await bootstrap.query(
        `SELECT 1 FROM pg_roles WHERE rolname = $1`,
        [role],
      );
      if ((exists.rowCount ?? 0) === 0) continue;
      await bootstrap.query(creatorEdge(role));
      preexisting.push(role);
    }
    owner = new Client({ connectionString: fixture.migrationUrl });
    await owner.connect();
  });

  afterAll(async () => {
    await owner?.end().catch(() => {});
    if (!fixture) return;
    try {
      for (const role of preexisting) {
        await bootstrap.query(
          `REVOKE "${role}" FROM "${fixture.migrationOwner}"`,
        );
      }
      await bootstrap.query(
        `DROP DATABASE IF EXISTS ${fixture.databaseName} WITH (FORCE)`,
      );
      // Roles the owner created hold nothing outside the dropped database.
      for (const role of syncRoles) {
        if (!preexisting.includes(role)) {
          await bootstrap.query(`DROP ROLE IF EXISTS "${role}"`);
        }
      }
    } finally {
      await bootstrap.end();
      await destroyNonSuperuserMigrationOwnerFixture(fixture);
    }
  });

  it("runs every release step twice and ends with all verifiers passing", async () => {
    const identity = await owner.query<{ superuser: boolean }>(
      `SELECT rolsuper AS superuser FROM pg_roles WHERE rolname = current_user`,
    );
    expect(identity.rows[0].superuser).toBe(false);

    runRelease();
    runRelease();

    // At rest the owner holds ADMIN OPTION on each role it administers and
    // nothing more: no privileges of the role, no SET ROLE.
    const adminOnly = `${fixture.migrationOwner} admin=true inherit=false set=false`;
    for (const role of [...syncRoles, fixture.runtimeRole]) {
      expect(await memberships(role), role).toEqual([adminOnly]);
    }

    const handedOver = await owner.query<{ fn: string; owner: string }>(
      `SELECT p.proname AS fn, r.rolname AS owner
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         JOIN pg_roles r ON r.oid = p.proowner
        WHERE n.nspname = 'public' AND r.rolname <> current_user
        ORDER BY 1`,
    );
    expect(handedOver.rows).toEqual([
      { fn: "stocky_has_application_receipt", owner: probeOwner },
      { fn: "stocky_privacy_erase_shop_batch", owner: erasureOwner },
    ]);
    for (const role of [probeOwner, erasureOwner]) {
      const schema = await owner.query<{ may_create: boolean }>(
        `SELECT has_schema_privilege($1, 'public', 'CREATE') AS may_create`,
        [role],
      );
      expect(schema.rows[0].may_create, role).toBe(false);
    }
  }, 900_000);

  it("leaves the app roles able to do their work, and no more", async () => {
    const controlPlanePassword = process.env.STOCKY_CONTROL_PLANE_ROLE_PASSWORD;
    expect(controlPlanePassword).toBeTruthy();
    // The fixture database refuses PUBLIC, so the owner lets the app roles in.
    await owner.query(
      `GRANT CONNECT ON DATABASE ${fixture.databaseName} TO "${fixture.runtimeRole}", "${controlPlane}"`,
    );

    const control = new Client({
      connectionString: urlFor(controlPlane, controlPlanePassword!),
    });
    await control.connect();
    try {
      const probe = await control.query<{ found: boolean }>(
        `SELECT public.stocky_has_application_receipt('none', 'none') AS found`,
      );
      expect(probe.rows[0].found).toBe(false);
      // The erasure function gets as far as looking for the shop, which it
      // can only do if its owner role may use the schema.
      const erasure = await control.query<{ erased: string }>(
        `SELECT public.stocky_privacy_erase_shop_batch('none', 1) AS erased`,
      );
      expect(erasure.rows[0].erased).toBe("0");
    } finally {
      await control.end();
    }

    const runtime = new Client({ connectionString: fixture.runtimeUrl });
    await runtime.connect();
    try {
      await expect(
        runtime.query(
          `SELECT public.stocky_has_application_receipt('none', 'none')`,
        ),
      ).rejects.toMatchObject({ code: "42501" });
      const suppliers = await runtime.query(`SELECT id FROM "Supplier"`);
      expect(suppliers.rows).toEqual([]);
    } finally {
      await runtime.end();
    }
  });

  it("reports a grant an interrupted run left open, and the next run closes it", async () => {
    const roles = {
      controlPlaneRole: controlPlane,
      runtimeRole: fixture.runtimeRole,
    };
    expect(await verifyPrivacyErasure(owner, roles)).toEqual([]);

    await owner.query(
      `GRANT "${erasureOwner}" TO CURRENT_USER WITH INHERIT TRUE, SET TRUE`,
    );
    expect(await verifyPrivacyErasure(owner, roles)).toEqual([
      `privacy_erasure_owner_membership:${erasureOwner}:${fixture.migrationOwner}:admin=false:inherit=true:set=true`,
    ]);

    await provisionPrivacyErasureOwner(owner, roles);
    expect(await verifyPrivacyErasure(owner, roles)).toEqual([]);
  });

  it("closes its grant when the work fails", async () => {
    const before = await memberships(probeOwner);
    await expect(
      withPrivilegesOfRole(owner, probeOwner, async () => {
        expect(await memberships(probeOwner)).not.toEqual(before);
        throw new Error("work failed");
      }),
    ).rejects.toThrow("work failed");
    expect(await memberships(probeOwner)).toEqual(before);
  });

  it("refuses with the repair to run when the owner holds no ADMIN OPTION on a role", async () => {
    const roles = {
      controlPlaneRole: controlPlane,
      runtimeRole: fixture.runtimeRole,
    };
    await bootstrap.query(
      `REVOKE "${erasureOwner}" FROM "${fixture.migrationOwner}"`,
    );
    try {
      await expect(provisionPrivacyErasureOwner(owner, roles)).rejects.toThrow(
        `cannot_act_for_role:${erasureOwner}:`,
      );
    } finally {
      await bootstrap.query(creatorEdge(erasureOwner));
    }
    await provisionPrivacyErasureOwner(owner, roles);
    expect(await verifyPrivacyErasure(owner, roles)).toEqual([]);
  });

  it("repairs an owner role attribute it may change and fails on one it may not", async () => {
    const attribute = async (column: string): Promise<boolean> => {
      const row = await owner.query<{ value: boolean }>(
        `SELECT ${column} AS value FROM pg_roles WHERE rolname = $1`,
        [probeOwner],
      );
      return row.rows[0].value;
    };

    await bootstrap.query(`ALTER ROLE "${probeOwner}" LOGIN`);
    await ensureFunctionOwnerRole(owner, probeOwner);
    expect(await attribute("rolcanlogin")).toBe(false);

    await bootstrap.query(`ALTER ROLE "${probeOwner}" CREATEDB`);
    try {
      await expect(
        ensureFunctionOwnerRole(owner, probeOwner),
      ).rejects.toMatchObject({ code: "42501" });
      expect(await attribute("rolcreatedb")).toBe(true);
    } finally {
      await bootstrap.query(`ALTER ROLE "${probeOwner}" NOCREATEDB`);
    }
    await ensureFunctionOwnerRole(owner, probeOwner);
  });

  it("lets a later migration change a handed-over function with the documented statements", async () => {
    const change = `ALTER FUNCTION ${RECEIPT_PROBE} SET search_path = pg_catalog, pg_temp`;
    await expect(owner.query(change)).rejects.toMatchObject({ code: "42501" });

    const before = await memberships(probeOwner);
    await owner.query(openOwnerRole(probeOwner));
    await owner.query(change);
    await owner.query(closeOwnerRole(probeOwner));
    expect(await memberships(probeOwner)).toEqual(before);
  });
});
