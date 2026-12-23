/**
 * Admin GraphQL access for the test-data run through Shopify CLI on the
 * owner's Mac (`shopify store execute`, after a one-time `shopify store auth`).
 * The store is fixed here, so the run can only ever reach the development
 * test store, and the shop is checked again before any write.
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const TEST_STORE_DOMAIN = "stocky-test-store.myshopify.com";
export const STORE_SCOPES = "read_products,write_products,read_inventory,write_inventory,read_orders,write_orders,read_locations";
const API_VERSION = "2026-07";
const MAX_ATTEMPTS = 5;
const CLI_TIMEOUT_MS = 120_000;

export type GraphqlOptions = {
  /**
   * For writes Shopify cannot deduplicate (orderCreate): a failed call may
   * still have applied the write, so throw UncertainWriteError instead of
   * sending it again.
   */
  notIdempotent?: boolean;
};

export type AdminClient = {
  graphql<T>(query: string, variables?: Record<string, unknown>, options?: GraphqlOptions): Promise<T>;
};

/** The write may or may not have happened; check before sending it again. */
export class UncertainWriteError extends Error {}

type GraphqlResponse<T> = {
  data?: T;
  errors?: { message: string; extensions?: { code?: string } }[];
};

export type Page<N> = { nodes: N[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };

/** Runs the CLI with arguments and returns its exit code and output. */
export type CommandRunner = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const runShopifyCli: CommandRunner = (args) =>
  new Promise((resolve) => {
    execFile("shopify", args, { maxBuffer: 64 * 1024 * 1024, timeout: CLI_TIMEOUT_MS }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      resolve({ code, stdout, stderr });
    });
  });

/** `store execute --json` may print the whole response or only its data; null when it is not JSON. */
function parseOutput<T>(stdout: string): GraphqlResponse<T> | null {
  let parsed: GraphqlResponse<T> | T;
  try {
    parsed = JSON.parse(stdout) as GraphqlResponse<T> | T;
  } catch {
    return null;
  }
  return parsed && typeof parsed === "object" && ("data" in parsed || "errors" in parsed)
    ? (parsed as GraphqlResponse<T>)
    : { data: parsed as T };
}

export function createCliClient(run: CommandRunner = runShopifyCli): AdminClient {
  return {
    async graphql<T>(query: string, variables: Record<string, unknown> = {}, options: GraphqlOptions = {}) {
      const dir = await mkdtemp(join(tmpdir(), "propo-test-store-"));
      try {
        const queryFile = join(dir, "query.graphql");
        const variableFile = join(dir, "variables.json");
        await writeFile(queryFile, query);
        await writeFile(variableFile, JSON.stringify(variables));
        const args = [
          "store", "execute",
          "--store", TEST_STORE_DOMAIN,
          "--version", API_VERSION,
          "--query-file", queryFile,
          "--variable-file", variableFile,
          "--json", "--no-input", "--no-color",
          ...(query.trimStart().startsWith("mutation") ? ["--allow-mutations"] : []),
        ];

        for (let attempt = 1; ; attempt++) {
          const result = await run(args);
          const body = result.code === 0 ? parseOutput<T>(result.stdout) : null;
          const throttled = body?.errors?.some((e) => e.extensions?.code === "THROTTLED") ?? false;
          // A throttled request was not run, so it is safe to repeat.
          if (throttled && attempt < MAX_ATTEMPTS) {
            await sleep(2000 * attempt);
            continue;
          }
          // A failed, timed-out or unreadable call: a write may still have happened.
          if (!body) {
            if (options.notIdempotent) throw new UncertainWriteError("Shopify CLI failed during a write");
            if (attempt < MAX_ATTEMPTS) {
              await sleep(2000 * attempt);
              continue;
            }
            // stderr can include request details with --verbose; report the first line only.
            throw new Error(`Shopify CLI failed: ${result.stderr.split("\n")[0] || `exit ${result.code}`}`);
          }
          if (body.errors?.length) throw new Error(`GraphQL error: ${body.errors.map((e) => e.message).join("; ")}`);
          if (!body.data) throw new Error("GraphQL response had no data");
          return body.data;
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

export type ShopInfo = { ianaTimezone: string; currencyCode: string };

/** Refuses to continue unless the signed-in store really is the test store. */
export async function assertTestStore(client: AdminClient): Promise<ShopInfo> {
  const { shop } = await client.graphql<{
    shop: { myshopifyDomain: string; ianaTimezone: string; currencyCode: string };
  }>(`{ shop { myshopifyDomain ianaTimezone currencyCode } }`);
  if (shop.myshopifyDomain !== TEST_STORE_DOMAIN) {
    throw new Error(`Refusing to write: connected to ${shop.myshopifyDomain}, not ${TEST_STORE_DOMAIN}`);
  }
  return { ianaTimezone: shop.ianaTimezone, currencyCode: shop.currencyCode };
}

/** Walks every page of a connection; `select` returns the connection from one response. */
export async function collectAll<D, N>(
  client: AdminClient,
  query: string,
  variables: Record<string, unknown>,
  select: (data: D) => Page<N>,
): Promise<N[]> {
  const nodes: N[] = [];
  let after: string | null = null;
  do {
    const page: Page<N> = select(await client.graphql<D>(query, { ...variables, after }));
    nodes.push(...page.nodes);
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  return nodes;
}
