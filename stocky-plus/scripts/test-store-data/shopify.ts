/**
 * Minimal Admin GraphQL client for the test-data run. It can only ever talk to
 * the development test store: the domain is fixed here and checked again
 * against the shop the token belongs to.
 */

export const TEST_STORE_DOMAIN = "stocky-test-store.myshopify.com";
const API_VERSION = "2026-07";
const MAX_ATTEMPTS = 5;

export type AdminClient = {
  graphql<T>(query: string, variables?: Record<string, unknown>): Promise<T>;
};

type GraphqlResponse<T> = {
  data?: T;
  errors?: { message: string; extensions?: { code?: string } }[];
};

export type Page<N> = { nodes: N[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function fetchAccessToken(clientId: string, clientSecret: string): Promise<string> {
  const response = await fetch(`https://${TEST_STORE_DOMAIN}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });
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
    async graphql<T>(query: string, variables: Record<string, unknown> = {}) {
      for (let attempt = 1; ; attempt++) {
        const response = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": accessToken },
          body: JSON.stringify({ query, variables }),
        });
        const retryable = response.status === 429 || response.status >= 500;
        const body = retryable || !response.ok ? null : ((await response.json()) as GraphqlResponse<T>);
        const throttled = body?.errors?.some((e) => e.extensions?.code === "THROTTLED") ?? false;
        if (retryable || throttled) {
          if (attempt >= MAX_ATTEMPTS) {
            throw new Error(`Shopify still refusing after ${MAX_ATTEMPTS} attempts (HTTP ${response.status})`);
          }
          await sleep(2000 * attempt);
          continue;
        }
        if (!body) throw new Error(`Shopify answered HTTP ${response.status}`);
        if (body.errors?.length) {
          throw new Error(`GraphQL error: ${body.errors.map((e) => e.message).join("; ")}`);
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
