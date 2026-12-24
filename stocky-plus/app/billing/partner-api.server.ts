/**
 * The Partner API: settings, one request, and the errors it can end in.
 *
 * The access token belongs to the Partner organization, not to a shop. It is
 * read from the environment, sent only to partners.shopify.com and kept out
 * of every log line and error.
 */
const PARTNER_API_VERSION = "2026-07";
const REQUEST_TIMEOUT_MS = 10_000;

const ENV_NAMES = [
  "SHOPIFY_PARTNER_ORG_ID",
  "SHOPIFY_PARTNER_API_ACCESS_TOKEN",
  "SHOPIFY_APP_GID",
] as const;

const APP_GID = /^gid:\/\/shopify\/App\/\d+$/;

export interface PartnerApiConfig {
  organizationId: string;
  accessToken: string;
  appGid: string;
}

export class PartnerApiConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PartnerApiConfigError";
  }
}

export type PartnerApiErrorCode =
  | "request_failed"
  | "http_error"
  | "graphql_error"
  | "malformed_response"
  | "shop_mismatch";

export class PartnerApiError extends Error {
  constructor(
    readonly code: PartnerApiErrorCode,
    message: string,
    /** Shopify turned the request away before running it. */
    readonly notRun = false,
  ) {
    super(message);
    this.name = "PartnerApiError";
  }
}

/**
 * Null when no Partner API setting is present. A partial or malformed set is
 * a configuration error, not a reason to fall back to another source.
 */
export function loadPartnerApiConfig(
  env: NodeJS.ProcessEnv = process.env,
): PartnerApiConfig | null {
  const [organizationId, accessToken, appGid] = ENV_NAMES.map(
    (name) => env[name]?.trim() ?? "",
  );
  const missing = ENV_NAMES.filter((name) => !env[name]?.trim());
  if (missing.length === ENV_NAMES.length) return null;
  if (missing.length > 0) {
    throw new PartnerApiConfigError(
      `Partner API settings are incomplete: ${missing.join(", ")} not set`,
    );
  }
  if (!/^\d+$/.test(organizationId)) {
    throw new PartnerApiConfigError(
      "SHOPIFY_PARTNER_ORG_ID must be the Partner ID, the number in the Partner Dashboard URL",
    );
  }
  if (!APP_GID.test(appGid)) {
    throw new PartnerApiConfigError(
      "SHOPIFY_APP_GID must look like gid://shopify/App/<number>",
    );
  }
  return { organizationId, accessToken, appGid };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function graphqlErrorSummary(errors: unknown): string {
  if (!Array.isArray(errors)) return "unreadable error list";
  return errors
    .map((error) =>
      isRecord(error) && typeof error.message === "string"
        ? error.message
        : "error without a message",
    )
    .join("; ")
    .slice(0, 300);
}

const NOT_RUN_CODES = new Set([
  "THROTTLED",
  "ACCESS_DENIED",
  "SHOP_INACTIVE",
  "INVALID_VARIABLE",
]);

/**
 * Whether an error object says that Shopify turned the request away: over the
 * rate limit, not allowed, or a query or variables that fail validation.
 * Shopify can send any of these with status 200. An error it does not explain
 * is not one of them, because the request may have run.
 */
function isTurnedAway(error: unknown, hasData: boolean): boolean {
  if (!isRecord(error)) return false;
  if (error.message === "Too many requests") return true;
  const code = isRecord(error.extensions) ? error.extensions.code : undefined;
  if (code !== undefined && /^\d{3}$/.test(String(code))) {
    return String(code).startsWith("4");
  }
  if (typeof code === "string" && NOT_RUN_CODES.has(code)) return true;
  // A validation error points at the query, and there is no data next to it.
  return (
    !hasData &&
    Array.isArray(error.locations) &&
    code !== "INTERNAL_SERVER_ERROR"
  );
}

function wasTurnedAway(body: Record<string, unknown>): boolean {
  const { errors } = body;
  return (
    Array.isArray(errors) &&
    errors.length > 0 &&
    errors.every((error) => isTurnedAway(error, "data" in body))
  );
}

/**
 * Sends one GraphQL request and returns its `data`. Everything else throws
 * `PartnerApiError`, a throttled or partly failed answer included.
 */
export async function partnerApiRequest({
  config,
  query,
  variables,
  fetchImpl = fetch,
}: {
  config: PartnerApiConfig;
  query: string;
  variables: Record<string, unknown>;
  fetchImpl?: typeof fetch;
}): Promise<Record<string, unknown>> {
  const endpoint = `https://partners.shopify.com/${config.organizationId}/api/${PARTNER_API_VERSION}/graphql.json`;

  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": config.accessToken,
      },
      body: JSON.stringify({ query, variables }),
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    // The cause is not attached: a fetch failure can echo request details.
    const reason =
      error instanceof Error && error.name === "TimeoutError"
        ? "timed out"
        : "could not be sent";
    throw new PartnerApiError(
      "request_failed",
      `Partner API request ${reason}`,
    );
  }

  if (!response.ok) {
    throw new PartnerApiError(
      "http_error",
      `Partner API responded with HTTP ${response.status}`,
      response.status >= 400 && response.status < 500,
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new PartnerApiError(
      "malformed_response",
      "Partner API response was not JSON",
    );
  }
  if (!isRecord(body)) {
    throw new PartnerApiError(
      "malformed_response",
      "Partner API response was not an object",
    );
  }
  // A throttled or failed query must not read as an empty answer.
  if (body.errors !== undefined && body.errors !== null) {
    throw new PartnerApiError(
      "graphql_error",
      `Partner API returned errors: ${graphqlErrorSummary(body.errors)}`,
      wasTurnedAway(body),
    );
  }
  if (!isRecord(body.data)) {
    throw new PartnerApiError(
      "malformed_response",
      "Partner API response has no data",
    );
  }
  return body.data;
}
