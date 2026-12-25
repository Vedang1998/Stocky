/**
 * The first order import when its worker process stops (issue 421): it goes on
 * by itself after the restart, and other stores are not held up by what the
 * stopped process left on the disk.
 */
import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PrismaClient } from "@prisma/client";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { inspectDScratchOccupancy } from "../../../app/lib/order-facts/sync/source-stage";
import {
  getControlPlanePrisma,
  resetControlPlanePrismaForTests,
} from "../../../app/sync/control-plane-db.server";
import { importThreeOrders, orderGids } from "./pr6-d-import-restart-child";
import {
  SHOP_B_DOMAIN,
  countForShop,
  setupPr6DDatabase,
} from "./pr6-d-pg-harness";

const HERE = path.dirname(fileURLToPath(import.meta.url));

describe("a first order import whose worker stops", () => {
  let prisma: PrismaClient;
  let shopAId: string;
  let shopBId: string;
  let scratchRoot: string;
  let worker: ChildProcess | undefined;

  beforeAll(async () => {
    ({ prisma, shopAId, shopBId } = await setupPr6DDatabase());
  }, 600_000);

  afterAll(async () => {
    await resetControlPlanePrismaForTests();
    await prisma?.$disconnect();
  });

  beforeEach(() => {
    scratchRoot = mkdtempSync(path.join(os.tmpdir(), "pr6-d-restart-"));
  });

  afterEach(() => {
    worker?.kill("SIGKILL");
    rmSync(scratchRoot, { recursive: true, force: true });
  });

  const storedOrders = (shopId: string, name: string) =>
    countForShop(
      shopId,
      `SELECT count(*)::int AS n FROM "ShopifyOrderFact" WHERE "shopifyGid" = ANY($1)`,
      [orderGids(name)],
    );

  /** Starts shop A's import in its own process and waits until two orders are in. */
  async function startWorker(name: string): Promise<void> {
    const statusPath = `${scratchRoot}-status`;
    rmSync(statusPath, { force: true });
    worker = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        path.join(HERE, "pr6-d-import-restart-child.ts"),
      ],
      {
        env: {
          ...process.env,
          PR6_D_RESTART_STATUS_PATH: statusPath,
          PR6_D_RESTART_SHOP_ID: shopAId,
          PR6_D_RESTART_NAME: name,
          PR6_D_RESTART_SCRATCH_ROOT: scratchRoot,
        },
        stdio: ["ignore", "ignore", "inherit"],
      },
    );
    await expect
      .poll(() => existsSync(statusPath) && readFileSync(statusPath, "utf8"), {
        timeout: 60_000,
      })
      .toBe("parked");
    rmSync(statusPath, { force: true });
  }

  async function stopWorker(signal: NodeJS.Signals): Promise<void> {
    const stopped = new Promise((resolve) => worker?.once("exit", resolve));
    worker?.kill(signal);
    await stopped;
  }

  for (const signal of ["SIGKILL", "SIGTERM"] as const) {
    it(`goes on and finishes after a restart (${signal})`, async () => {
      const name = `restart-${signal.toLowerCase()}`;
      await startWorker(name);
      expect(await storedOrders(shopAId, name)).toBe(2);
      await stopWorker(signal);

      const result = await importThreeOrders({
        shopId: shopAId,
        name,
        scratchRoot,
      });

      expect(result.status, JSON.stringify(result)).toBe("SUCCEEDED");
      expect(await storedOrders(shopAId, name)).toBe(3);
      expect(
        readdirSync(scratchRoot).filter((entry) => entry.startsWith("att-")),
      ).toEqual([]);
      const occupancy = await inspectDScratchOccupancy({ scratchRoot });
      expect(occupancy.operatorInterventionRequired).toBe(false);
      expect(occupancy.reservedBytes).toBe(0);
    });
  }

  it("does not hold up another store after the worker is gone", async () => {
    await startWorker("other-store-a");
    await stopWorker("SIGKILL");
    const result = await importThreeOrders({
      shopId: shopBId,
      domain: SHOP_B_DOMAIN,
      name: "other-store-b",
      scratchRoot,
    });
    expect(result.status, JSON.stringify(result)).toBe("SUCCEEDED");
    expect(await storedOrders(shopBId, "other-store-b")).toBe(3);
  });

  it("makes another store wait, without a failure, while the import still runs", async () => {
    await startWorker("wait-a");
    const secondStore = {
      shopId: shopBId,
      domain: SHOP_B_DOMAIN,
      name: "wait-b",
      scratchRoot,
    };
    let cancelled = 0;
    const waiting = await importThreeOrders({
      ...secondStore,
      onDownloadCancelled: () => void (cancelled += 1),
    });
    expect(cancelled).toBe(1);
    expect(waiting).toEqual({
      status: "CONTINUE",
      backoffMs: 30_000,
      reason: "waiting_for_another_import",
      waitsForExport: true,
    });
    const control = getControlPlanePrisma();
    const run = await control.syncRun.findFirstOrThrow({
      where: { shopId: shopBId, correlationId: "wait-b" },
    });
    expect(run.status).toBe("RUNNING");
    expect(
      await control.dataIssue.count({ where: { syncRunId: run.id } }),
    ).toBe(0);

    await stopWorker("SIGKILL");
    const result = await importThreeOrders(secondStore);
    expect(result.status, JSON.stringify(result)).toBe("SUCCEEDED");
    expect(await storedOrders(shopBId, "wait-b")).toBe(3);
  });
});
