/**
 * One import of three orders, shared by pr6-d-import-restart.test.ts and the
 * worker process that test kills. Run as a program with PR6_D_RESTART_STATUS_PATH
 * set, it stops before the third order and waits to be killed. Not a vitest file.
 */
import { writeFileSync } from "node:fs";
import { runOrderFactsImportStep } from "../../../app/lib/order-facts/sync/import";
import {
  SHOP_A_DOMAIN,
  bulkARoot,
  createOrderFactsAdmin,
  jsonlLines,
  standardStore,
  withTxnHost,
} from "./pr6-d-pg-harness";

type Admin = ReturnType<typeof createOrderFactsAdmin>;

export type ImportInput = {
  shopId: string;
  domain?: string;
  /** Names the orders, the export and the job. */
  name: string;
  scratchRoot: string;
  beforeRead?: (gid: string) => Promise<void>;
  onDownloadCancelled?: () => void;
};

export const orderGids = (name: string): string[] =>
  [1, 2, 3].map((n) => `gid://shopify/Order/${name}-${n}`);

/** The export as the body of a download, which is what a worker reads. */
function download(
  gids: string[],
  onCancel?: () => void,
): ReadableStream<Uint8Array> {
  const lines = jsonlLines(
    gids.map((gid) => bulkARoot(gid, { currentSubtotalLineItemsQuantity: 0 })),
  )[Symbol.asyncIterator]();
  return new ReadableStream({
    async pull(controller) {
      const next = await lines.next();
      if (next.done) controller.close();
      else controller.enqueue(new TextEncoder().encode(String(next.value)));
    },
    cancel: onCancel,
  });
}

export function importThreeOrders(input: ImportInput) {
  const gids = orderGids(input.name);
  const shop = {
    id: input.shopId,
    myshopifyDomain: input.domain ?? SHOP_A_DOMAIN,
  };
  const store = createOrderFactsAdmin({
    stores: Object.fromEntries(gids.map((gid) => [gid, standardStore(gid)])),
    bulk: {
      id: `gid://shopify/BulkOperation/${input.name}`,
      status: "COMPLETED",
      objectCount: "3",
      rootObjectCount: "3",
      url: `https://example.invalid/${input.name}.jsonl`,
    },
  });
  const admin: Admin = {
    ...store,
    graphql: async (query, options) => {
      const read = Object.values(options?.variables ?? {});
      for (const gid of gids) {
        if (read.includes(gid)) await input.beforeRead?.(gid);
      }
      return store.graphql(query, options);
    },
  };
  return withTxnHost(input.shopId, (db) =>
    runOrderFactsImportStep({
      db,
      admin,
      shop,
      shopId: input.shopId,
      durableJobId: input.name,
      correlationId: input.name,
      pollBulkOperation: true,
      scratchRoot: input.scratchRoot,
      fetchJsonl: async () => download(gids, input.onDownloadCancelled),
    }),
  );
}

const statusPath = process.env.PR6_D_RESTART_STATUS_PATH;
if (statusPath) {
  const name = String(process.env.PR6_D_RESTART_NAME);
  const third = orderGids(name)[2];
  const report = (text: string) => writeFileSync(statusPath, text);
  importThreeOrders({
    shopId: String(process.env.PR6_D_RESTART_SHOP_ID),
    name,
    scratchRoot: String(process.env.PR6_D_RESTART_SCRATCH_ROOT),
    beforeRead: async (gid) => {
      if (gid !== third) return;
      report("parked");
      await new Promise((resolve) => setTimeout(resolve, 120_000));
    },
  }).then(
    (result) => report(`ended ${JSON.stringify(result)}`),
    (error: unknown) => report(`failed ${String(error)}`),
  );
}
