import { isRouteErrorResponse } from "react-router";
import { SUPPORT_EMAIL } from "./help-links";

export type RouteErrorView = {
  status: number;
  title: string;
  message: string;
};

const MAX_DETAIL_LENGTH = 200;

/**
 * Body of the 503 an admin request answers when a reinstalled shop is still
 * being switched back on (see require-admin-tenant.server.ts).
 */
export const REINSTALL_PENDING_MESSAGE =
  "ProPo is finishing setting up your store. Reload the page in a moment.";

/** Status text the Shopify library puts on the App Bridge pages it throws. */
const APP_BRIDGE_STATUS_TEXT = "Shopify-App-Bridge";

/**
 * The Shopify library signals auth steps by throwing Responses meant for
 * `boundary.error`: its App Bridge page (session-token bounce, exit-iframe) or
 * an empty 401 carrying App Bridge retry/reauthorize headers. The page is
 * recognised by its status text, or by its opening script tag where HTTP/2
 * drops the status text. Everything else is an application error, including
 * any other HTML body, which the library would print as raw text, and the
 * empty 500 it throws when token exchange or the afterAuth hook fails, which
 * `boundary.error` would leave on a blank "Handling response" screen.
 */
export function isShopifyAuthFlowResponse(error: unknown): boolean {
  if (!isRouteErrorResponse(error)) return false;
  if (error.statusText === APP_BRIDGE_STATUS_TEXT) return true;
  const body = typeof error.data === "string" ? error.data.trim() : error.data;
  if (body == null || body === "") return error.status === 401;
  return typeof body === "string" && body.startsWith("<script data-api-key=");
}

// Only short, single-line plain text thrown by our own routes is shown.
// Router-generated responses (`internal`) carry developer messages.
function safeDetail(error: { data: unknown; internal?: boolean }): string | null {
  if (error.internal || typeof error.data !== "string") return null;
  const text = error.data.trim();
  if (
    text === "" ||
    text.startsWith("<") ||
    text.includes("\n") ||
    text.length > MAX_DETAIL_LENGTH
  ) {
    return null;
  }
  return text;
}

/**
 * Map a thrown route error to merchant-facing copy. Server errors never expose
 * their message or stack; 4xx responses may show the short plain-text body the
 * route threw (for example "Supplier not found"). The only 503 with its own
 * copy is the one asking the merchant to reload after a reinstall.
 */
export function describeRouteError(
  error: unknown,
  /** A save was under way when this happened (see save-in-flight.ts). */
  saving = false,
): RouteErrorView {
  if (isConnectionFailure(error)) return connectionLost(saving);
  if (isRouteErrorResponse(error)) {
    const detail = safeDetail(error);

    if (error.status === 404) {
      return {
        status: 404,
        title: "Page not found",
        message: detail ?? "This page doesn't exist or is no longer available.",
      };
    }
    if (error.status === 401 || error.status === 403) {
      return {
        status: error.status,
        title: "Access not available",
        message:
          detail ?? "Your account or plan doesn't include access to this page.",
      };
    }
    if (error.status >= 400 && error.status < 500) {
      return {
        status: error.status,
        title: "Request couldn't be completed",
        message: detail ?? "Check the information you entered and try again.",
      };
    }
    if (error.status === 503 && detail === REINSTALL_PENDING_MESSAGE) {
      return { status: 503, title: "Almost ready", message: detail };
    }
    return serverError(error.status, saving);
  }

  return serverError(500, saving);
}

/**
 * What a browser throws when a request never got an answer: Chrome and Edge
 * say "Failed to fetch", Safari "Load failed", Firefox "NetworkError when
 * attempting to fetch resource". Other TypeErrors are program faults.
 */
const FETCH_FAILURE = /failed to fetch|load failed|networkerror|network request failed/i;

function isConnectionFailure(error: unknown): boolean {
  return error instanceof TypeError && FETCH_FAILURE.test(error.message);
}

// Said only when a save was under way. It never claims the save failed or
// went through, because the page cannot know.
const SAVE_ADVICE =
  " You were saving. Check the page before you save again: the change may or may not have gone through, and what you typed was not kept.";

function connectionLost(saving: boolean): RouteErrorView {
  return {
    status: 503,
    title: "Connection lost",
    message: `ProPo could not reach the server.${saving ? SAVE_ADVICE : ""} Reload when your connection is back.`,
  };
}

function serverError(status: number, saving: boolean): RouteErrorView {
  return {
    status,
    title: "Something went wrong",
    message: `${saving ? "ProPo could not finish that request." : "ProPo couldn't load this page."}${saving ? SAVE_ADVICE : ""} Reload to try again. If the problem continues, write to ${SUPPORT_EMAIL}.`,
  };
}
