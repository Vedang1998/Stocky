/**
 * Verified admin-request helper.
 *
 * Authority derives only from Shopify authenticate.admin + canonical Shop.
 * Client-supplied shop identifiers never establish or replace authority.
 */

import type { Session } from "@shopify/shopify-api";
import { rejectNulInput } from "../lib/http/nul-input.server";
import {
  issueTenantAuthority,
  type TenantAuthority,
} from "./authority.server";
import {
  normalizeVerifiedShopifyDomain,
  resolveCanonicalShopByDomain,
  type CanonicalShopIdentity,
} from "./bootstrap.server";
import { denyConflictingClientShop } from "./client-shop.server";
import { TenantAuthorityError } from "./errors";
import { createTenantDb, type TenantDb } from "./tenant-db.server";
import { REINSTALL_PENDING_MESSAGE } from "../lib/route-error";

type AdminAuthResult = Awaited<
  ReturnType<
    Awaited<typeof import("../shopify.server")>["authenticate"]["admin"]
  >
>;

type AdminClient = AdminAuthResult["admin"];
type AdminRedirect = AdminAuthResult extends { redirect: infer R } ? R : never;

type AuthenticateAdmin = (
  request: Request,
) => Promise<
  { admin: AdminClient; session: Session } & Partial<{ redirect: AdminRedirect }>
>;

export type AdminTenantContext = {
  admin: AdminClient;
  session: Session;
  /** Embedded-app redirect helper from authenticate.admin when available. */
  redirect: AdminRedirect | undefined;
  shop: CanonicalShopIdentity;
  tenant: TenantAuthority;
  db: TenantDb;
};

export type RequireAdminTenantInput = {
  request: Request;
  params?: Record<string, string | undefined>;
  authenticateAdmin?: AuthenticateAdmin;
  /** How long to wait for an install's afterAuth hook; tests shorten it. */
  reinstallWait?: { timeoutMs: number; pollMs: number };
  /** A larger multipart body ceiling for a file-upload route (see ClientShopHintLimits). */
  maxMultipartBytes?: number;
};

export const REINSTALL_WAIT = { timeoutMs: 5_000, pollMs: 100 } as const;

/**
 * After a reinstall the page's loaders authenticate alongside the request
 * that runs the afterAuth hook, and a loader that found the new session
 * already stored can reach the database before the hook has re-enabled the
 * shop (#123). Every tenant policy hides a disabled shop's rows: reads come
 * back empty and writes are refused. So a request for a shop that the
 * uninstall webhook disabled waits, for a bounded time, until the shop is
 * enabled again.
 *
 * It does not re-enable the shop itself. A request that authenticated with a
 * session stored before the uninstall (the webhook deletes sessions only
 * after it has disabled the shop) must not switch a shop back on that is
 * actually uninstalled: its data would then never be erased.
 *
 * Returns false when the shop is still disabled at the deadline.
 */
async function waitForReinstall(
  shop: CanonicalShopIdentity,
  wait: { timeoutMs: number; pollMs: number },
): Promise<boolean> {
  const deadline = Date.now() + wait.timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, wait.pollMs));
    const state = await resolveCanonicalShopByDomain(shop.myshopifyDomain, {
      withProcessingState: true,
    });
    if (
      !state ||
      state.id !== shop.id ||
      state.processingEnabled !== false ||
      state.processingDisabledReason !== "UNINSTALLED"
    ) {
      return true;
    }
  }
  return false;
}

/**
 * On a first install the same loaders race the hook before the shop has a
 * row at all (#487): the Shopify library runs the hook for one of them and
 * lets the others go on. They wait here instead of answering an error page.
 */
async function waitForFirstInstall(
  domain: string,
  wait: { timeoutMs: number; pollMs: number },
) {
  const deadline = Date.now() + wait.timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, wait.pollMs));
    const shop = await resolveCanonicalShopByDomain(domain, {
      withProcessingState: true,
    });
    if (shop) return shop;
  }
  return null;
}

/**
 * A page that went on with the shop still disabled would show an empty store
 * and fail on its first write (TEN-02), so the request stops with a 503 that
 * the error page shows as "reload in a moment".
 */
function reinstallPending(): Response {
  return new Response(REINSTALL_PENDING_MESSAGE, {
    status: 503,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Retry-After": "5",
    },
  });
}

/**
 * Derive branded tenant authority from a verified admin request.
 * Pass route `params` so conflicting shop identifiers in the path are denied.
 */
export async function requireAdminTenant(
  input: RequireAdminTenantInput,
): Promise<AdminTenantContext> {
  const { request, params, authenticateAdmin, maxMultipartBytes } = input;
  const authenticate =
    authenticateAdmin ??
    (await import("../shopify.server")).authenticate.admin;

  const auth = await authenticate(request);
  const { admin, session } = auth;
  const redirect =
    "redirect" in auth
      ? (auth as { redirect: AdminRedirect }).redirect
      : undefined;

  const normalizedDomain = normalizeVerifiedShopifyDomain(session.shop);
  const wait = input.reinstallWait ?? REINSTALL_WAIT;
  const found =
    (await resolveCanonicalShopByDomain(normalizedDomain, {
      withProcessingState: true,
    })) ?? (await waitForFirstInstall(normalizedDomain, wait));
  if (!found) {
    throw new TenantAuthorityError(
      "canonical_shop_missing",
      "Canonical Shop missing for authenticated domain — complete afterAuth bootstrap first",
    );
  }
  const shop: CanonicalShopIdentity = {
    id: found.id,
    myshopifyDomain: found.myshopifyDomain,
  };

  await denyConflictingClientShop(request, shop, params, { maxMultipartBytes });
  await rejectNulInput(request);

  if (
    found.processingEnabled === false &&
    found.processingDisabledReason === "UNINSTALLED"
  ) {
    const enabled = await waitForReinstall(shop, wait);
    if (!enabled) throw reinstallPending();
  }

  const tenant = issueTenantAuthority({
    shopId: shop.id,
    myshopifyDomain: shop.myshopifyDomain,
    source: "verified_admin_request",
  });

  const db = createTenantDb(tenant);

  return { admin, session, redirect, shop, tenant, db };
}
