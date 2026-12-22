/**
 * Write-once tables (SEC156-N1): the runtime role gets no DELETE on the
 * tables the app only adds rows to. Disposable PostgreSQL 16, enforcement
 * applied, statements issued as the restricted runtime role.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { Client } from "pg";
import { applyEnforcement } from "../apply";
import { defaultRuntimeRoleName, getMigrationClient } from "../connection";
import { MERCHANT_TABLES } from "../manifest";
import { runPreflight } from "../preflight";
import { grantMerchantDml, verifyRoles } from "../roles";
import { verifyEnforcement } from "../verify";
import { resetSchemaAndApplyEnforcement } from "./helpers";
import { rollbackAndClose, runtimeClientForShop } from "./pr5-f3-test-helpers";

const WRITE_ONCE_TABLES = [
  "AverageCostEvent",
  "DailyStockLevel",
  "InventoryOperation",
  "InventoryOperationLine",
  "PurchaseOrderReceipt",
  "PurchaseOrderReceiptLine",
  "PurchasingEvent",
  "ReplenishmentLevelChange",
  "StocktakeRecountEvent",
];
const LEGACY_GRANT = "withheld_priv_granted:InventoryOperation:DELETE";

describe("write-once tables and the runtime role", () => {
  const runtimeRole = defaultRuntimeRoleName();
  let prisma: PrismaClient;
  let shopId: string;

  const withMigrationClient = async <T>(
    fn: (client: Client) => Promise<T>,
  ): Promise<T> => {
    const client = await getMigrationClient({
      requireExplicitMigrationUrl: true,
    });
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  };

  const runtimeHas = async (
    client: Client,
    table: string,
    privilege: string,
  ): Promise<boolean> => {
    const res = await client.query<{ has: boolean }>(
      `SELECT has_table_privilege($1, format('%I.%I', 'public', $2::text), $3) AS has`,
      [runtimeRole, table, privilege],
    );
    return res.rows[0].has;
  };

  const grantLegacyDelete = (client: Client) =>
    client.query(
      `GRANT DELETE ON TABLE public."InventoryOperation" TO ${runtimeRole}`,
    );

  beforeAll(async () => {
    ({ prisma } = await resetSchemaAndApplyEnforcement());
    const shop = await prisma.shop.create({
      data: {
        myshopifyDomain: "write-once.myshopify.com",
        processingEnabled: true,
      },
    });
    shopId = shop.id;
  }, 300_000);

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it("the manifest withholds DELETE on the eight write-once tables and on no other", () => {
    const withheld = MERCHANT_TABLES.filter(
      (t) => !t.expectedRuntimePrivileges.includes("DELETE"),
    );
    expect(withheld.map((t) => t.sqlTable).sort()).toEqual(WRITE_ONCE_TABLES);
    for (const t of withheld) {
      expect(t.expectedRuntimePrivileges, t.sqlTable).toEqual([
        "SELECT",
        "INSERT",
        "UPDATE",
      ]);
    }
  });

  it("after an apply the runtime role holds exactly what the manifest names", async () => {
    await withMigrationClient(async (client) => {
      for (const t of MERCHANT_TABLES) {
        for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
          expect(
            await runtimeHas(client, t.sqlTable, privilege),
            `${t.sqlTable} ${privilege}`,
          ).toBe(
            privilege !== "DELETE" || !WRITE_ONCE_TABLES.includes(t.sqlTable),
          );
        }
      }
      const roles = await verifyRoles(client);
      expect(roles.ok, roles.failures.join("|")).toBe(true);
    });
  });

  it("refuses a DELETE on each write-once table, with the shop's own tenant context", async () => {
    const asShop = await runtimeClientForShop(shopId);
    try {
      for (const table of WRITE_ONCE_TABLES) {
        await asShop.query("SAVEPOINT refused_delete");
        await expect(
          asShop.query(`DELETE FROM "${table}"`),
          table,
        ).rejects.toMatchObject({ code: "42501" });
        await asShop.query("ROLLBACK TO SAVEPOINT refused_delete");
        // Reading and the other merchant tables are as before.
        await asShop.query(`SELECT 1 FROM "${table}" LIMIT 1`);
      }
      const deleted = await asShop.query(`DELETE FROM "Supplier"`);
      expect(deleted.rowCount).toBe(0);
    } finally {
      await rollbackAndClose(asShop);
    }
  });

  it("a snapshot day the app deletes still takes its stock levels with it", async () => {
    const dayEndedAt = new Date("2026-11-02T00:00:00Z");
    await prisma.dailyStockSnapshot.create({
      data: {
        shopId,
        localDate: "2026-11-01",
        timeZone: "UTC",
        dayEndedAt,
        capturedAt: dayEndedAt,
        levelCount: 2,
      },
    });
    await prisma.dailyStockLevel.createMany({
      data: [11, 12].map((location) => ({
        shopId,
        localDate: "2026-11-01",
        variantGid: "gid://shopify/ProductVariant/1",
        locationGid: `gid://shopify/Location/${location}`,
        onHandQuantity: 3,
        priceAmount: "9.99",
        priceCurrencyCode: "USD",
      })),
    });
    expect(await prisma.dailyStockLevel.count({ where: { shopId } })).toBe(2);

    // What retention does (pruneStockSnapshots): delete the day, as the
    // runtime role. The levels go by the foreign key's cascade, which does
    // not need the role's own DELETE on DailyStockLevel.
    const asShop = await runtimeClientForShop(shopId);
    try {
      const deleted = await asShop.query(
        `DELETE FROM "DailyStockSnapshot" WHERE "localDate" = '2026-11-01'`,
      );
      expect(deleted.rowCount).toBe(1);
      await asShop.query("COMMIT");
    } finally {
      await rollbackAndClose(asShop);
    }
    expect(await prisma.dailyStockLevel.count({ where: { shopId } })).toBe(0);
  });

  it("a grant left by an earlier apply is reported, is not dangerous drift, and the next apply takes it away", async () => {
    await withMigrationClient(async (client) => {
      await grantLegacyDelete(client);

      const roles = await verifyRoles(client);
      expect(roles.failures).toEqual([LEGACY_GRANT]);
      const enforcement = await verifyEnforcement(client);
      expect(enforcement.issues.map((i) => i.code)).toEqual([LEGACY_GRANT]);

      // No acknowledgement flag is needed to get from here to the fix.
      const preflight = await runPreflight(client);
      expect(preflight.ok, preflight.globalFailures.join("|")).toBe(true);
      expect(preflight.driftClass).toBe("clean");
      expect(preflight.dangerousDriftCodes).toBeUndefined();

      const applied = await applyEnforcement(client, { apply: true });
      expect(applied.ok).toBe(true);
      expect(await runtimeHas(client, "InventoryOperation", "DELETE")).toBe(
        false,
      );
      expect((await verifyRoles(client)).ok).toBe(true);
    });
  });

  it("the grant step on its own takes a withheld privilege away", async () => {
    // The disposable test harness grants without the revoke an apply does
    // first, on databases that may hold grants from an earlier run.
    await withMigrationClient(async (client) => {
      await grantLegacyDelete(client);
      const grants = await grantMerchantDml(client, runtimeRole);
      expect(grants).toContain("InventoryOperation:SELECT/INSERT/UPDATE");
      expect(grants).toContain("Supplier:DML");
      expect((await verifyRoles(client)).failures).toEqual([]);
    });
  });

  it("an apply that stops before its grants step leaves access as it was when that grant is all verify reports", async () => {
    await withMigrationClient(async (client) => {
      await grantLegacyDelete(client);
      const stopped = await applyEnforcement(client, {
        apply: true,
        failAfterStepId: "helpers",
      });
      expect(stopped.ok).toBe(false);
      expect(await runtimeHas(client, "Supplier", "SELECT")).toBe(true);
      expect(await runtimeHas(client, "InventoryOperation", "INSERT")).toBe(
        true,
      );

      // Anything else verify reports still takes all access away.
      await client.query(
        `GRANT TRIGGER ON TABLE public."Supplier" TO ${runtimeRole}`,
      );
      const stoppedWithDrift = await applyEnforcement(client, {
        apply: true,
        failAfterStepId: "helpers",
        acknowledgeDangerousDriftRepair: true,
      });
      expect(stoppedWithDrift.ok).toBe(false);
      expect(await runtimeHas(client, "Supplier", "SELECT")).toBe(false);
      expect(await runtimeHas(client, "InventoryOperation", "INSERT")).toBe(
        false,
      );

      const repaired = await applyEnforcement(client, {
        apply: true,
        acknowledgeDangerousDriftRepair: true,
      });
      expect(repaired.ok).toBe(true);
      const roles = await verifyRoles(client);
      expect(roles.ok, roles.failures.join("|")).toBe(true);
    });
  });
});
