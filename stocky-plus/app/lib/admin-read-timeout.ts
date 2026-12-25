/**
 * Longest wait for Shopify's answer to one read. Without a limit of its own a
 * request that gets no answer ends after 5 minutes (Node's default), and holds
 * a worker for all of them.
 */
export const ADMIN_READ_TIMEOUT_MS = 30_000;

type GraphQLRequest<Response> = (
  query: string,
  options?: { variables?: Record<string, unknown> },
) => Promise<Response>;

/**
 * An Admin client that gives up a request after `ADMIN_READ_TIMEOUT_MS`. Only
 * for reads: a change that got no answer may have been made, so ending it early
 * would not say what happened.
 */
export function withReadTimeout<Response>(admin: {
  graphql: GraphQLRequest<Response>;
}): { graphql: GraphQLRequest<Response> } {
  return {
    graphql: (query, options) => {
      const signal = AbortSignal.timeout(ADMIN_READ_TIMEOUT_MS);
      const limited = { ...options, signal };
      return admin.graphql(query, limited);
    },
  };
}
