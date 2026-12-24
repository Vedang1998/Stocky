import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACCESS_EXCEPTIONS,
  assertAllowlistPathsAreExact,
  exceptionForPath,
  RAW_SQL_GATEWAYS,
} from "./allowlist";
import { inventoryRows, renderTenantAccessInventory } from "./inventory-render";
import { assertNoViolations, scanRepository, type AccessFinding } from "./scan";
import { EXPECTED_MERCHANT_TABLE_COUNT } from "../tenant-enforcement/manifest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, "fixtures");
const APP_ROOT = path.resolve(HERE, "../..");
const TMP = path.join(APP_ROOT, ".tmp-tenant-audit");

afterEach(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

function scanFixture(
  fixtureName: string,
  destRelPath: string,
): AccessFinding[] {
  const dest = path.join(TMP, destRelPath);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(path.join(FIXTURES, fixtureName), dest);
  const result = scanRepository({
    roots: [TMP],
    pathRoot: TMP,
    checkAllowlistPaths: false,
  });
  return result.violations;
}

/** Scans files written from the given sources, keyed by their path. */
function scanSources(sources: Record<string, string>) {
  fs.rmSync(TMP, { recursive: true, force: true });
  for (const [relPath, source] of Object.entries(sources)) {
    const dest = path.join(TMP, relPath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, source);
  }
  return scanRepository({
    roots: [TMP],
    pathRoot: TMP,
    checkAllowlistPaths: false,
  });
}

describe("tenant access architecture audit", () => {
  it("passes on the real repository (approved exceptions only)", () => {
    const result = scanRepository();
    expect(result.violations).toEqual([]);
    // Includes SyncApplicationReceipt (PR 4 D-043 merchant-domain receipt).
    expect(result.modelsCovered.length).toBe(EXPECTED_MERCHANT_TABLE_COUNT);
    // P3-c: EX-RAW-001 removed — construction lives in EX-RAW-002 only.
    expect(result.exceptionsUsed).toContain("EX-RAW-002");
    expect(result.exceptionsUsed).not.toContain("EX-RAW-001");
    expect(result.exceptionsUsed).toContain("EX-BOOT-001");
    expect(result.exceptionsUsed).toContain("EX-TDB-001");
    expect(result.contentDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  it("fails on direct db.server route import", () => {
    const violations = scanFixture(
      "route-db-import.ts.fixture",
      "app/routes/bad-route.ts",
    );
    expect(violations.some((v) => v.kind === "db_server_import")).toBe(true);
  });

  it("fails on direct db.server service import", () => {
    const violations = scanFixture(
      "service-db-import.ts.fixture",
      "app/services/bad-service.ts",
    );
    expect(violations.some((v) => v.kind === "db_server_import")).toBe(true);
  });

  it("fails on worker PrismaClient construction + merchant access", () => {
    const violations = scanFixture(
      "worker-prisma-import.ts.fixture",
      "app/jobs/workers/bad-worker.ts",
    );
    expect(
      violations.some(
        (v) =>
          v.kind === "prisma_client_construction" ||
          v.kind === "merchant_delegate_call",
      ),
    ).toBe(true);
  });

  it("fails on unauthorized raw query", () => {
    const violations = scanFixture(
      "unauthorized-raw-query.ts.fixture",
      "app/services/bad-raw.ts",
    );
    expect(
      violations.some(
        (v) => v.kind === "raw_sql" || v.kind === "db_server_import",
      ),
    ).toBe(true);
  });

  it("fails when bootstrap accesses a merchant model", () => {
    const violations = scanFixture(
      "bootstrap-merchant-access.ts.fixture",
      "app/tenant/bootstrap.server.ts",
    );
    expect(
      violations.some(
        (v) =>
          v.kind === "bootstrap_merchant_access" ||
          v.kind === "merchant_delegate_call" ||
          v.kind === "db_server_import",
      ),
    ).toBe(true);
  });

  it("fails on dynamic raw-Prisma import with computed delegate", () => {
    const violations = scanFixture(
      "dynamic-db-import.ts.fixture",
      "app/services/dyn-leak.ts",
    );
    expect(
      violations.some(
        (v) =>
          v.kind === "db_server_dynamic_import" ||
          v.kind === "computed_delegate_access",
      ),
    ).toBe(true);
  });

  it("fails on raw-Prisma re-export chain", () => {
    const violations = scanFixture(
      "reexport-db-server.ts.fixture",
      "app/services/reexport.ts",
    );
    expect(violations.some((v) => v.kind === "db_server_reexport")).toBe(true);
  });

  it("fails on path-alias db.server import", () => {
    const violations = scanFixture(
      "alias-db-import.ts.fixture",
      "app/services/alias-leak.ts",
    );
    expect(violations.some((v) => v.kind === "db_server_import")).toBe(true);
  });

  it("fails on computed delegate access", () => {
    const violations = scanFixture(
      "computed-delegate.ts.fixture",
      "app/services/computed.ts",
    );
    expect(
      violations.some(
        (v) =>
          v.kind === "computed_delegate_access" ||
          v.kind === "db_server_import",
      ),
    ).toBe(true);
  });

  it("fails on aliased delegate access from raw prisma", () => {
    const violations = scanFixture(
      "aliased-delegate.ts.fixture",
      "app/services/aliased.ts",
    );
    expect(
      violations.some(
        (v) =>
          v.kind === "db_server_import" ||
          v.kind === "merchant_delegate_call",
      ),
    ).toBe(true);
  });

  it("fails on raw shop-only queue payload", () => {
    const violations = scanFixture(
      "raw-shop-queue.ts.fixture",
      "app/jobs/bad-queue.ts",
    );
    expect(violations.some((v) => v.kind === "raw_shop_queue_payload")).toBe(
      true,
    );
  });

  it("fails when queue producer accepts arbitrary envelope union", () => {
    const violations = scanFixture(
      "arbitrary-envelope-enqueue.ts.fixture",
      "app/jobs/queue.server.ts",
    );
    expect(
      violations.some((v) => v.kind === "arbitrary_envelope_enqueue"),
    ).toBe(true);
  });

  it("fails on derived dynamic import path concatenation (F-PR2C-07 B-1)", () => {
    const violations = scanFixture(
      "derived-dynamic-import.ts.fixture",
      "app/services/derived-dynamic.ts",
    );
    expect(
      violations.some(
        (v) =>
          v.kind === "db_server_dynamic_import" ||
          v.kind === "merchant_delegate_call",
      ),
    ).toBe(true);
  });

  it("fails on computed join delegate access (F-PR2C-07 B-2)", () => {
    const violations = scanFixture(
      "computed-join-delegate.ts.fixture",
      "app/services/computed-join.ts",
    );
    expect(
      violations.some((v) => v.kind === "computed_delegate_access"),
    ).toBe(true);
  });

  it("fails on destructured raw delegate (F-PR2C-07 B-3)", () => {
    const violations = scanFixture(
      "destructured-delegate.ts.fixture",
      "app/services/destructured.ts",
    );
    expect(
      violations.some(
        (v) =>
          v.kind === "computed_delegate_access" ||
          v.kind === "merchant_delegate_call" ||
          v.kind === "db_server_import",
      ),
    ).toBe(true);
  });

  it("fails on re-export alias of db.server (F-PR2C-07)", () => {
    const violations = scanFixture(
      "reexport-alias-db.ts.fixture",
      "app/services/data-client.ts",
    );
    expect(violations.some((v) => v.kind === "db_server_reexport")).toBe(true);
  });

  it("fails on aliased issueTenantAuthority outside tenant (F-PR2C-07 B-6)", () => {
    const violations = scanFixture(
      "aliased-issue-authority.ts.fixture",
      "app/services/mint-authority.ts",
    );
    expect(
      violations.some((v) => v.kind === "issue_authority_outside_tenant"),
    ).toBe(true);
  });

  it("fails when producer forwards TenantJobEnvelopeV1 (F-PR2C-07 B-5)", () => {
    const violations = scanFixture(
      "forwarding-envelope-producer.ts.fixture",
      "app/jobs/queue.server.ts",
    );
    expect(
      violations.some((v) => v.kind === "arbitrary_envelope_enqueue"),
    ).toBe(true);
  });

  it("fails on computed shop key in queue payload (F-PR2C-07 B-9)", () => {
    const violations = scanFixture(
      "computed-shop-queue-key.ts.fixture",
      "app/jobs/computed-shop-queue.ts",
    );
    expect(
      violations.some(
        (v) =>
          v.kind === "raw_shop_queue_payload" ||
          v.kind === "arbitrary_envelope_enqueue",
      ),
    ).toBe(true);
  });

  it("fails when allowlist contains a directory-wide path via real validator", () => {
    expect(() =>
      assertAllowlistPathsAreExact([
        { id: "EX-BAD", path: "scripts/tenant-backfill/" },
      ]),
    ).toThrow(/wildcard|directory/);
  });

  it("exact allowlist matching does not inherit suffix paths (F-PR2C-11)", () => {
    expect(exceptionForPath("other-workspace/app/db.server.ts")).toBeUndefined();
    expect(exceptionForPath("nested-copy/app/db.server.ts")).toBeUndefined();
    expect(
      exceptionForPath("fixture-root/app/tenant/tenant-db.server.ts"),
    ).toBeUndefined();
    // P3-c: EX-RAW-001 removed; facade has no raw construction exception.
    expect(exceptionForPath("app/db.server.ts")).toBeUndefined();
    expect(exceptionForPath("app/db/runtime-identity.server.ts")?.id).toBe(
      "EX-RAW-002",
    );
  });

  it("fails closed on unused or duplicated raw exception IDs (P3-c)", () => {
    const result = scanRepository();
    expect(() => assertNoViolations(result)).not.toThrow();
    expect(ACCESS_EXCEPTIONS.some((ex) => ex.id === "EX-RAW-001")).toBe(false);
    const ids = ACCESS_EXCEPTIONS.map((ex) => ex.id);
    expect(new Set(ids).size).toBe(ids.length);
    const raw = ACCESS_EXCEPTIONS.filter(
      (ex) => ex.category === "raw_prisma_construction",
    );
    for (const ex of raw) {
      expect(result.exceptionsUsed).toContain(ex.id);
    }
  });

  it("fails when generated inventory would be stale", async () => {
    const inventoryPath = path.join(
      APP_ROOT,
      "docs/phases/phase-1/PR2_TENANT_ACCESS_INVENTORY.md",
    );
    const original = fs.readFileSync(inventoryPath, "utf8");
    try {
      fs.writeFileSync(inventoryPath, original + "\n<!-- stale -->\n");
      let failed = false;
      try {
        const { execFileSync } = await import("node:child_process");
        execFileSync(
          process.execPath,
          [
            path.join(APP_ROOT, "node_modules/tsx/dist/cli.mjs"),
            path.join(HERE, "inventory-check.ts"),
          ],
          { cwd: APP_ROOT, stdio: "pipe" },
        );
      } catch {
        failed = true;
      }
      expect(failed).toBe(true);
    } finally {
      fs.writeFileSync(inventoryPath, original);
    }
  });

  it("approved exact maintenance exceptions remain non-violating on main tree", () => {
    const result = scanRepository();
    const backfill = result.findings.filter((f) =>
      f.file.startsWith("scripts/tenant-backfill/"),
    );
    expect(backfill.length).toBeGreaterThan(0);
    expect(backfill.every((f) => f.conversionStatus !== "violation")).toBe(
      true,
    );
    expect(result.exceptionsUsed.some((id) => id.startsWith("EX-BF-"))).toBe(
      true,
    );
  });
});

/**
 * The committed inventory may only change when tenant access changes.
 * Line numbers, totals and a content digest used to be recorded and made any
 * two open pull requests conflict in the file.
 */
describe("tenant access inventory rendering", () => {
  const ROUTE = "app/routes/inventory-fixture.ts";
  const SOURCE = fs.readFileSync(
    path.join(FIXTURES, "route-db-import.ts.fixture"),
    "utf8",
  );

  it("is unchanged when access sites only move within a file", () => {
    const original = scanSources({ [ROUTE]: SOURCE });
    const moved = scanSources({
      [ROUTE]: `// A comment added above.\n\n\n${SOURCE}`,
    });

    expect(moved.findings.map((f) => f.line)).not.toEqual(
      original.findings.map((f) => f.line),
    );
    expect(renderTenantAccessInventory(moved)).toBe(
      renderTenantAccessInventory(original),
    );
  });

  it("is unchanged when a file without tenant access is added", () => {
    const original = scanSources({ [ROUTE]: SOURCE });
    const withNewFile = scanSources({
      [ROUTE]: SOURCE,
      "app/lib/format-fixture.ts": "export const twice = (n: number) => n * 2;\n",
    });

    expect(withNewFile.scannedFiles.length).toBe(
      original.scannedFiles.length + 1,
    );
    expect(renderTenantAccessInventory(withNewFile)).toBe(
      renderTenantAccessInventory(original),
    );
  });

  it("changes when an access site is added, removed or repeated", () => {
    const original = renderTenantAccessInventory(
      scanSources({ [ROUTE]: SOURCE }),
    );
    const repeated = scanSources({
      [ROUTE]: `${SOURCE}\nexport async function again() {\n  return prisma.supplier.findMany();\n}\n`,
    });
    const added = scanSources({
      [ROUTE]: `${SOURCE}\nexport async function other() {\n  return prisma.purchaseOrder.count();\n}\n`,
    });
    const removed = scanSources({
      [ROUTE]: SOURCE.replace("prisma.supplier.findMany()", "[]"),
    });

    expect(renderTenantAccessInventory(repeated)).not.toBe(original);
    expect(renderTenantAccessInventory(added)).not.toBe(original);
    expect(renderTenantAccessInventory(removed)).not.toBe(original);

    const repeatedRow = inventoryRows(repeated.findings).find((row) =>
      row.cells[1].includes("supplier.findMany"),
    );
    expect(repeatedRow?.sites).toBe(2);
  });

  it("orders rows by file and description, not by position in the file", () => {
    const first = `${SOURCE}\nexport const a = () => prisma.purchaseOrder.count();\n`;
    const swapped = SOURCE.replace(
      "export async function badRoute()",
      "export const a = () => prisma.purchaseOrder.count();\n\nexport async function badRoute()",
    );

    expect(renderTenantAccessInventory(scanSources({ [ROUTE]: swapped }))).toBe(
      renderTenantAccessInventory(scanSources({ [ROUTE]: first })),
    );
  });

  it("records no totals or digest for the real repository", () => {
    const result = scanRepository();
    const markdown = renderTenantAccessInventory(result);

    expect(markdown).not.toContain(result.contentDigest);
    expect(markdown).not.toMatch(/Scanned files|\*\*Findings:\*\*/);
    const siteTotal = inventoryRows(result.findings).reduce(
      (sum, row) => sum + row.sites,
      0,
    );
    expect(siteTotal).toBe(
      result.findings.filter((f) => f.kind !== "type_only_prisma_import").length,
    );
  });
});

describe("raw SQL in the tenant access audit", () => {
  const LIB = "app/lib/stock/read.ts";
  /** A file RAW_SQL_GATEWAYS lists. */
  const LISTED = "app/lib/catalog-facts/observation-generation.ts";
  const TYPES = `type Db = { $queryRaw: (s: TemplateStringsArray, ...v: unknown[]) => Promise<unknown> };\n`;

  const rawSql = (sources: Record<string, string>) =>
    scanSources(sources).violations.filter((v) => v.kind === "raw_sql");

  /** Runs `scan` with `paths` added to the gateway list, then takes them out again. */
  function withGateways<T>(paths: string[], scan: () => T): T {
    const added = paths.map((gatewayPath) => ({ path: gatewayPath, reason: "test" }));
    RAW_SQL_GATEWAYS.push(...added);
    try {
      return scan();
    } finally {
      for (const gateway of added) {
        RAW_SQL_GATEWAYS.splice(RAW_SQL_GATEWAYS.indexOf(gateway), 1);
      }
    }
  }

  it("fails on raw SQL written as a tagged template", () => {
    const violations = rawSql({
      [LIB]: `${TYPES}export const read = (db: Db) =>\n  db.$queryRaw\`SELECT 1\`;\n`,
    });

    expect(violations.map((v) => [v.file, v.line, v.symbol])).toEqual([
      [LIB, 3, "$queryRaw"],
    ]);
  });

  it("fails on a tagged template with a row type", () => {
    const violations = rawSql({
      [LIB]: `${TYPES}export const read = (db: any) => db.$executeRaw<number>\`SELECT 1\`;\n`,
    });

    expect(violations.map((v) => v.symbol)).toEqual(["$executeRaw"]);
  });

  it.each([
    ["bound", "const run = db.$queryRaw.bind(db);"],
    ["kept in a variable", "const run = db.$queryRaw;"],
    ["handed on in an object", "const view = { $queryRaw: db.$queryRaw };"],
    ["read through a string key", 'const run = db["$queryRawUnsafe"];'],
    ["read through a key marked as const", 'const run = db["$queryRaw" as const];'],
    ["read through a key in brackets", 'const run = db[("$queryRaw")];'],
    ["read through a key held in a constant", 'const key = "$queryRaw";\n  const run = db[key];'],
    ["read through a key joined from parts", 'const run = db["$query" + "Raw"];'],
    ["read with Reflect.get", 'const run = Reflect.get(db, "$executeRaw");'],
    ["taken by destructuring", "const { $queryRaw } = db;"],
    ["taken by destructuring under another name", "const { $executeRaw: run } = db;"],
    ["taken by destructuring through a key", 'const { ["$queryRaw"]: run } = db;'],
    ["taken apart by an assignment", "let $queryRaw;\n  ({ $queryRaw } = db);"],
    ["taken apart by an assignment under another name", "let run;\n  ({ $executeRaw: run } = db);"],
    ["taken apart by a nested assignment", "let run;\n  ({ db: { $queryRaw: run } } = { db });"],
    ["taken apart by an assignment from a list", "let run;\n  [{ $queryRaw: run }] = [db];"],
    ["taken apart by a loop", "let run;\n  for ({ $queryRaw: run } of [db]) void run;"],
    ["the typed form", "const rows = db.$queryRawTyped(statement);"],
  ])("fails on a raw method that is %s", (_how, statement) => {
    const violations = rawSql({
      [LIB]: `${TYPES}export function read(db: any) {\n  ${statement}\n}\n`,
    });

    expect(violations).toHaveLength(1);
  });

  it("fails on a raw method taken apart by an assignment in a route", () => {
    const route = "app/routes/app.stock.tsx";

    expect(
      rawSql({
        [route]: `export function read(db: any) {\n  let run;\n  ({ $queryRaw: run } = db);\n}\n`,
      }).map((v) => v.file),
    ).toEqual([route]);
  });

  it("does not report a raw method named only in a type, a string or a new object", () => {
    const result = scanSources({
      [LIB]: `${TYPES}type Run = Db["$queryRaw"];\nexport const names = ["$queryRaw", "$executeRaw"];\nexport const stand = { $queryRaw: async () => [] };\nexport type { Run };\n`,
    });

    expect(result.findings.filter((f) => f.kind === "raw_sql")).toEqual([]);
  });

  it("lets a listed file run raw SQL, and nothing else", () => {
    const result = scanSources({
      [LISTED]: `import prisma from "../../db.server";\nexport const next = () => prisma.$queryRaw\`SELECT 1\`;\n`,
    });

    const raw = result.findings.filter((f) => f.kind === "raw_sql");
    expect(raw.map((f) => f.conversionStatus)).toEqual(["approved_exception"]);
    expect(raw[0].authoritySource).toBe("raw_sql_gateway");
    expect(result.violations.map((v) => v.kind)).toContain("db_server_import");
  });

  it.each([
    ["app/routes/app.stock.tsx"],
    ["app/services/stock/read.server.ts"],
    ["app/routes/app.stock.export.tsx"],
  ])("never lets %s be listed", (surface) => {
    const result = withGateways([surface], () =>
      scanSources({
        [surface]: `${TYPES}export const read = (db: Db) => db.$queryRaw\`SELECT 1\`;\n`,
      }),
    );

    expect(result.violations.map((v) => [v.kind, v.file]).sort()).toEqual([
      ["raw_sql", surface],
      ["raw_sql_gateway_list", surface],
    ]);
    expect(
      result.violations.find((v) => v.kind === "raw_sql_gateway_list")
        ?.newAccessMethod,
    ).toBe("a route or a service cannot be a raw SQL gateway");
  });

  it("needs a listed entry, not a general exception, in privacy code", () => {
    const erasure = "app/privacy/erasure.server.ts";
    expect(exceptionForPath(erasure)?.category).toBe("pr4_sync_control_plane");
    const source = `${TYPES}export const read = (db: Db) => db.$queryRaw\`SELECT 1\`;\n`;
    const listed = RAW_SQL_GATEWAYS.findIndex((gateway) => gateway.path === erasure);
    const [entry] = RAW_SQL_GATEWAYS.splice(listed, 1);
    try {
      expect(rawSql({ [erasure]: source })).toHaveLength(1);
    } finally {
      RAW_SQL_GATEWAYS.splice(listed, 0, entry);
    }
    expect(rawSql({ [erasure]: source })).toEqual([]);
  });

  it.each([
    ["app/lib/*.ts", "wildcard/directory raw SQL gateway forbidden"],
    ["app/lib/stock/", "wildcard/directory raw SQL gateway forbidden"],
  ])("rejects the listed path %s", (gatewayPath, fault) => {
    const result = withGateways([gatewayPath], () => scanSources({}));

    expect(
      result.violations.map((v) => [v.kind, v.file, v.newAccessMethod]),
    ).toEqual([["raw_sql_gateway_list", gatewayPath, fault]]);
  });

  it("rejects a listed file that is gone or reads no raw method any more", () => {
    const result = withGateways(
      ["app/lib/no-such-file.ts", "app/tenant/models.ts"],
      () => scanRepository(),
    );

    expect(
      result.violations.map((v) => [v.file, v.newAccessMethod]).sort(),
    ).toEqual([
      ["app/lib/no-such-file.ts", "stale raw SQL gateway path"],
      ["app/tenant/models.ts", "raw SQL gateway entry is not needed any more"],
    ]);
  });

  describe("a statement on a merchant table", () => {
    const HELPER = `declare const queryRows: (db: unknown) => (s: TemplateStringsArray, ...v: unknown[]) => Promise<unknown[]>;\n`;
    const unfenced = (statement: string, file = LIB) =>
      scanSources({
        [file]: `${HELPER}export const read = (db: unknown, shopId: string, id: string) =>\n  queryRows(db)\`${statement}\`;\n`,
      })
        .violations.filter((v) => v.kind === "raw_sql_without_shop")
        .map((v) => [v.file, v.line, v.symbol]);

    it("fails when it never compares shopId", () => {
      expect(unfenced('SELECT id FROM "Supplier" WHERE id = ${id}')).toEqual([
        [LIB, 3, "Supplier"],
      ]);
    });

    it("names every merchant table of the statement", () => {
      expect(
        unfenced(
          'UPDATE "PurchaseOrder" po SET "supplierId" = s.id FROM "Supplier" s WHERE po.id = ${id}',
        ),
      ).toEqual([[LIB, 3, "PurchaseOrder,Supplier"]]);
    });

    it.each([
      ["shopId is only selected", 'SELECT "shopId", id FROM "Supplier" WHERE id = ${id}'],
      [
        "a join compares shopId only between its tables",
        'SELECT po.id FROM "PurchaseOrder" po JOIN "Supplier" s ON s."shopId" = po."shopId" WHERE true',
      ],
      [
        "an INSERT reads another merchant table without a filter",
        'INSERT INTO "DailyStockLevel" ("shopId", "variantGid") SELECT "shopId", "shopifyGid" FROM "ShopifyVariantFact"',
      ],
      [
        "an INSERT names shopId only after its column list",
        'INSERT INTO "Supplier" ("id") VALUES (${id}) ON CONFLICT ("shopId", "id") DO NOTHING',
      ],
      ["shopId is compared only after OR", 'SELECT id FROM "Supplier" WHERE id = ${id} OR "shopId" = ${shopId}'],
      ["shopId is assigned, not compared", 'UPDATE "Supplier" SET "shopId" = ${shopId} WHERE id = ${id}'],
      ["the comparison is in a comment", 'SELECT id FROM "Supplier" WHERE id = ${id} -- AND "shopId" = ${shopId}'],
      ["the comparison is in a block comment", 'SELECT id FROM "Supplier" /* WHERE "shopId" = ${shopId} */ WHERE id = ${id}'],
      ["shopId is compared with a fixed text", `SELECT id FROM "Supplier" WHERE "shopId" = 'a'`],
      ["it is written in small letters", 'select id from "Supplier" where id = ${id}'],
      ["it empties the table", 'TRUNCATE "Supplier"'],
      ["it merges into the table", 'MERGE INTO "Supplier" s USING incoming i ON s.id = i.id WHEN MATCHED THEN DO NOTHING'],
    ])("fails when %s", (_what, statement) => {
      expect(unfenced(statement)).toHaveLength(1);
    });

    it.each([
      ['SELECT id FROM "Supplier" WHERE "shopId" = ${shopId} AND id = ${id}'],
      ['SELECT s.id FROM "Supplier" s WHERE ${shopId} = s."shopId"'],
      ['SELECT id FROM "Supplier" WHERE id = ${id} AND ("shopId" = ${shopId} OR "archived")'],
      ['SELECT id FROM "Supplier" WHERE "shopId" IN (${shopId})'],
      ['SELECT id FROM "Supplier" WHERE "shopId" = ANY(${shopId})'],
      ['select id from "Supplier" where "shopId" = ${shopId}'],
      ['SELECT po.id FROM "PurchaseOrder" po JOIN "Supplier" s ON s."shopId" = po."shopId" WHERE po."shopId" = ${shopId}'],
      ['DELETE FROM "Supplier" WHERE "shopId" = ${shopId}'],
      ['INSERT INTO "Supplier" (id, "shopId", name) VALUES (${id}, ${shopId}, \'a\')'],
      [
        'INSERT INTO "DailyStockLevel" ("shopId", "variantGid") SELECT "shopId", "shopifyGid" FROM "ShopifyVariantFact" WHERE "shopId" = ${shopId}',
      ],
    ])("passes %s", (statement) => {
      expect(unfenced(statement)).toEqual([]);
    });

    it("leaves other tables, other text and tests alone", () => {
      expect(unfenced('SELECT id FROM "SyncDurableJob" WHERE id = ${id}')).toEqual([]);
      expect(unfenced('The "Supplier" was not found: ${id}')).toEqual([]);
      for (const notRuntime of [
        "app/lib/stock/read.test.ts",
        "app/test-utils/stock.ts",
        "scripts/stock/read.ts",
      ]) {
        expect(
          unfenced('SELECT id FROM "Supplier" WHERE id = ${id}', notRuntime),
        ).toEqual([]);
      }
    });
  });
});
