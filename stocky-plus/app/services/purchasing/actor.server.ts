/**
 * Who performed a purchasing action.
 *
 * Embedded admin requests carry a Shopify session token whose `sub` claim is
 * the staff member's Shopify user id. It is recorded on purchasing events so
 * the history says who did what; it is not an authorization decision.
 */
import {
  requireAdminTenant,
  type AdminTenantContext,
} from "../../tenant/require-admin-tenant.server";
import { readAdminActor } from "../inventory-writes/actor.server";
import type { InventoryActor } from "../inventory-writes/types";

/** What Shopify's own authenticate.admin returned for a request. */
export type AdminAuthentication = Awaited<
  ReturnType<(typeof import("../../shopify.server"))["authenticate"]["admin"]>
>;

export type PurchasingActor =
  | { type: "STAFF"; id: string | null }
  | { type: "SYSTEM"; id: string };

export type PurchasingContext = AdminTenantContext & {
  actor: PurchasingActor;
  /**
   * The same staff member as the inventory ledger names them, for receiving.
   * Null when the request carries no staff identity; stock writes refuse it.
   */
  inventoryActor: InventoryActor | null;
};

export const systemActor = (id: string): PurchasingActor => ({
  type: "SYSTEM",
  id,
});

function staffUserId(auth: unknown): string | null {
  const sub = (auth as { sessionToken?: { sub?: unknown } }).sessionToken?.sub;
  return typeof sub === "string" && sub.length > 0 && sub.length <= 64
    ? sub
    : null;
}

export async function requirePurchasingContext(input: {
  request: Request;
  params?: Record<string, string | undefined>;
  /** See RequireAdminTenantInput.maxMultipartBytes. */
  maxMultipartBytes?: number;
  /**
   * authenticate.admin's result for this same request, when the page already
   * signed in before reading the body: the session token is checked once, so
   * a long upload does not outlive it (S251-7). The guard still takes the
   * shop from this verified session.
   */
  authenticated?: AdminAuthentication;
}): Promise<PurchasingContext> {
  const { authenticated, ...guardInput } = input;
  let actorId: string | null = null;
  let inventoryActor: InventoryActor | null = null;
  const context = await requireAdminTenant({
    ...guardInput,
    authenticateAdmin: async (request) => {
      const auth =
        authenticated ??
        (await (await import("../../shopify.server")).authenticate.admin(request));
      actorId = staffUserId(auth);
      inventoryActor = readAdminActor(
        (auth as { sessionToken?: unknown }).sessionToken,
      );
      return auth;
    },
  });
  return { ...context, actor: { type: "STAFF", id: actorId }, inventoryActor };
}
