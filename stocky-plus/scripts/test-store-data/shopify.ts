/**
 * Minimal Admin GraphQL client for the test-data run. It can only ever talk to
 * the development test store: the domain is fixed here and checked again
 * against the shop the token belongs to.
 *
 * It signs in as the "ProPo test data (test store only)" app, whose key is in
 * the Mac's login Keychain. orderCreate refuses a person's Shopify CLI sign-in.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

export const TEST_STORE_DOMAIN = "stocky-test-store.myshopify.com";
const API_VERSION = "2026-07";
const MAX_ATTEMPTS = 5;
const REQUEST_TIMEOUT_MS = 60_000;
const KEYCHAIN_SERVICE = "propo-test-store-data";

export type GraphqlOptions = {
  /**
   * For writes Shopify cannot deduplicate (orderCreate): a server error or a
   * dropped connection may still have applied the write, so throw
   * UncertainWriteError instead of sending it again.
   */
  notIdempotent?: boolean;
};

export type AdminClient = {
  graphql<T>(query: string, variables?: Record<string, unknown>, options?: GraphqlOptions): Promise<T>;
};

/** The write may or may not have happened; check before sending it again. */
export class UncertainWriteError extends Error {
  /** `answered`: Shopify replied with an error, so sending the same write again would fail the same way. */
  constructor(message: string, readonly answered = false) {
    super(message);
  }
}

/** Shopify kept refusing because of a rate limit; the request was never run. */
export class RateLimitError extends Error {}

type GraphqlResponse<T> = {
  data?: T;
  errors?: { message: string; extensions?: { code?: string } }[];
};

export type Page<N> = { nodes: N[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export type AppKey = { clientId: string; clientSecret: string };

/** Reads one Keychain password and returns it. */
export type KeychainReader = (service: string, account: string) => Promise<string>;

const readKeychain: KeychainReader = async (service, account) => {
  const { stdout } = await promisify(execFile)("security", ["find-generic-password", "-s", service, "-a", account, "-w"]);
  return stdout.trim();
};

export async function readAppKey(read: KeychainReader = readKeychain): Promise<AppKey> {
  const item = async (account: string) => {
    const value = await read(KEYCHAIN_SERVICE, account).catch(() => "");
    if (!value) throw new Error(`Keychain has no readable "${account}" item for ${KEYCHAIN_SERVICE}`);
    return value;
  };
  return { clientId: await item("client-id"), clientSecret: await item("client-secret") };
}

export async function fetchAccessToken({ clientId, clientSecret }: AppKey): Promise<string> {
  const request = () =>
    fetch(`https://${TEST_STORE_DOMAIN}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  let response: Response | null;
  // The daily run can start as the Mac wakes, before its network is up.
  for (let attempt = 1; ; attempt++) {
    response = await request().catch(() => null);
    if (response) break;
    if (attempt >= MAX_ATTEMPTS) throw new Error("Could not reach Shopify to sign in");
    await sleep(2000 * attempt);
  }
  if (!response.ok) {
    // The body can echo request details; report the status only.
    throw new Error(`Token request refused with HTTP ${response.status}`);
  }
  const body = (await response.json()) as { access_token?: string };
  if (!body.access_token) throw new Error("Token response had no access_token");
  return body.access_token;
}

export function createAdminClient(accessToken: string): AdminClient {
  const url = `https://${TEST_STORE_DOMAIN}/admin/api/${API_VERSION}/graphql.json`;
  return {
    async graphql<T>(query: string, variables: Record<string, unknown> = {}, options: GraphqlOptions = {}) {
      for (let attempt = 1; ; attempt++) {
        let status = "no response";
        let body: GraphqlResponse<T> | null = null;
        let retryable = true;
        try {
          const response = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": accessToken },
            body: JSON.stringify({ query, variables }),
            redirect: "error",
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          });
          status = `HTTP ${response.status}`;
          // 429 means the request was not run, so repeating it is safe even for a write.
          retryable = response.status === 429 || response.status >= 500;
          if (options.notIdempotent && response.status >= 500) throw new Error(status);
          if (response.ok) body = (await response.json()) as GraphqlResponse<T>;
        } catch {
          // The connection failed, timed out or broke off mid-answer, or the server failed.
          if (options.notIdempotent) throw new UncertainWriteError(`Write not confirmed (${status})`);
          retryable = true;
        }
        const throttled = body?.errors?.some((e) => e.extensions?.code === "THROTTLED") ?? false;
        if (retryable || throttled) {
          if (attempt >= MAX_ATTEMPTS) {
            const message = `Shopify still not answering after ${MAX_ATTEMPTS} attempts (${status})`;
            throw throttled || status === "HTTP 429" ? new RateLimitError(message) : new Error(message);
          }
          await sleep(2000 * attempt);
          continue;
        }
        if (!body) throw new Error(`Shopify answered ${status}`);
        if (body.errors?.length) {
          const message = `GraphQL error: ${body.errors.map((e) => e.message).join("; ")}`;
          // Shopify can apply a write and then refuse to show its result.
          throw options.notIdempotent ? new UncertainWriteError(message, true) : new Error(message);
        }
        if (!body.data) throw new Error("GraphQL response had no data");
        return body.data;
      }
    },
  };
}

export type ShopInfo = { ianaTimezone: string; currencyCode: string };

/** Refuses to continue unless the token really belongs to the test store. */
export async function assertTestStore(client: AdminClient): Promise<ShopInfo> {
  const { shop } = await client.graphql<{
    shop: { myshopifyDomain: string; ianaTimezone: string; currencyCode: string };
  }>(`{ shop { myshopifyDomain ianaTimezone currencyCode } }`);
  if (shop.myshopifyDomain !== TEST_STORE_DOMAIN) {
    throw new Error(`Refusing to write: token belongs to ${shop.myshopifyDomain}, not ${TEST_STORE_DOMAIN}`);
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
