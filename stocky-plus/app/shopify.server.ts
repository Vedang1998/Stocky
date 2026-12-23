import "@shopify/shopify-app-react-router/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import type { SessionStorage } from "@shopify/shopify-app-session-storage";
import {
  requireUsableOfflineToken,
  shopifySessionStorage,
} from "./tenant/bootstrap.server";
import { REQUEST_RENEWAL_WAIT_MS } from "./lib/session-tokens/offline-token-renewal.server";
import { runAfterAuthTenantBootstrap } from "./tenant/after-auth.server";
import { createTenantDb } from "./tenant/tenant-db.server";
import { refreshPlanSnapshotAfterAuth } from "./billing/entitlements.server";
import {
  enqueueAfterAuthCatalogSync,
  enqueueOrderFactsSync,
} from "./jobs/queue.server";
import {
  readBoundedRequest,
  WEBHOOK_MAX_BODY_BYTES,
} from "./lib/http/bounded-request.server";
import { POLARIS_URL } from "./lib/polaris";

const appConfig = {
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion: ApiVersion.July26,
  scopes: process.env.SCOPES?.split(","),
  appUrl: process.env.SHOPIFY_APP_URL || "",
  authPathPrefix: "/auth",
  distribution: AppDistribution.AppStore as const,
  polarisUrl: POLARIS_URL,
  future: {
    expiringOfflineAccessTokens: true,
  },
  ...(process.env.SHOP_CUSTOM_DOMAIN
    ? { customShopDomains: [process.env.SHOP_CUSTOM_DOMAIN] }
    : {}),
};

const shopify = shopifyApp({
  ...appConfig,
  sessionStorage: shopifySessionStorage,
  hooks: {
    afterAuth: async ({ session, admin }) => {
      const { tenant, reactivated } =
        await runAfterAuthTenantBootstrap(session);
      // Runs alongside the enqueues below and is awaited at the end. The
      // empty catch only stops a rejection being reported as unhandled while
      // the enqueues run; the await below still throws it.
      const planRefresh = refreshPlanSnapshotAfterAuth({
        admin,
        db: createTenantDb(tenant),
        reactivated,
      });
      planRefresh.catch(() => {});
      try {
        await enqueueAfterAuthCatalogSync(tenant);
      } catch (err) {
        // Redis may be down — durable PENDING job still created when DB available.
        console.warn("Catalog sync enqueue skipped:", err);
      }
      try {
        // Imports the order history and stores the shop's time zone and
        // currency, which the reports need. Once per install.
        await enqueueOrderFactsSync(tenant, "install");
      } catch (err) {
        console.warn("Order history import enqueue skipped:", err);
      }
      await planRefresh;
    },
  },
});

/**
 * Session storage for webhook verification: it holds nothing and refuses
 * writes, so verifying a delivery can never load, refresh or store a token.
 */
const noSessionStorage: SessionStorage = {
  loadSession: async () => undefined,
  findSessionsByShop: async () => [],
  storeSession: async () => {
    throw new Error("Webhook verification must not store sessions");
  },
  deleteSession: async () => {
    throw new Error("Webhook verification must not delete sessions");
  },
  deleteSessions: async () => {
    throw new Error("Webhook verification must not delete sessions");
  },
};

/**
 * Verifies webhook deliveries from the HMAC and headers alone.
 *
 * The library's webhook authentication also loads the shop's offline session
 * and, with expiring offline tokens, refreshes it when it is close to expiry
 * before the route runs. Shopify rejects that refresh once the app is
 * uninstalled, which turned app/uninstalled and the compliance topics into
 * HTTP 500 so they were never processed (#83). Deliveries are therefore
 * verified against an app instance that has no sessions; `session` and
 * `admin` are always undefined in the result. The one route that calls the
 * Admin API (app_subscriptions/update) gets the offline session itself with
 * `unauthenticated.admin`; after an uninstall that read fails and the route
 * answers 500 until app/uninstalled is processed, then skips the shop.
 */
const webhookVerifier = shopifyApp({
  ...appConfig,
  sessionStorage: noSessionStorage,
});

export default shopify;
export const apiVersion = ApiVersion.July26;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;

/**
 * Webhook routes are reachable without credentials and the library buffers
 * the full body before it can reject a bad HMAC, so every webhook request is
 * size-bounded before verification (413 above WEBHOOK_MAX_BODY_BYTES).
 */
export const authenticate: typeof shopify.authenticate = {
  ...shopify.authenticate,
  webhook: async (request) =>
    webhookVerifier.authenticate.webhook(
      await readBoundedRequest(request, WEBHOOK_MAX_BODY_BYTES),
    ),
};
type UnauthenticatedAdmin = (
  shop: string,
  options?: {
    /**
     * Set by a caller that a person or Shopify is waiting on (a POS request,
     * a webhook delivery): it then waits only briefly for a token renewal.
     */
    whileRequestWaits?: boolean;
  },
) => ReturnType<typeof shopify.unauthenticated.admin>;

/**
 * Renews an expiring access token here, one renewal per store at a time,
 * before the library looks at it. Left to the library, every job that found
 * the token close to expiry renewed it by itself, and Shopify refused most of
 * them (#371).
 */
export const unauthenticated: Omit<typeof shopify.unauthenticated, "admin"> & {
  admin: UnauthenticatedAdmin;
} = {
  ...shopify.unauthenticated,
  admin: async (shop, options) => {
    await requireUsableOfflineToken(
      shop,
      options?.whileRequestWaits ? REQUEST_RENEWAL_WAIT_MS : undefined,
    );
    return shopify.unauthenticated.admin(shop);
  },
};
export const login = shopify.login;
export const registerWebhooks = shopify.registerWebhooks;
export const sessionStorage = shopify.sessionStorage;
