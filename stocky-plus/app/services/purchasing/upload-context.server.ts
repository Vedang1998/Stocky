/**
 * The purchasing context for a page whose form carries a file.
 *
 * The tenant guard reads every request body before the page's own code runs
 * and refuses one over its ceiling. Here the page names the largest form it
 * accepts: the guard reads a multipart form up to that size, and a larger
 * body gives null instead of an error, so the page can say the file is too
 * large. The guard refuses the body only after Shopify has authenticated the
 * request, so null is only ever returned to a signed-in member of staff.
 */
import { RequestBodyTooLargeError } from "../../tenant/errors";
import {
  requirePurchasingContext,
  type AdminAuthentication,
  type PurchasingContext,
} from "./actor.server";

export async function requireUploadContext(input: {
  request: Request;
  params?: Record<string, string | undefined>;
  /** The largest form this page accepts, its file included. */
  maxFormBytes: number;
  /** See requirePurchasingContext's `authenticated`. */
  authenticated?: AdminAuthentication;
}): Promise<PurchasingContext | null> {
  try {
    return await requirePurchasingContext({
      request: input.request,
      params: input.params,
      maxMultipartBytes: input.maxFormBytes,
      authenticated: input.authenticated,
    });
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) return null;
    throw error;
  }
}
