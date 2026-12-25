/**
 * What a purchasing route action returns, and the one place a command's
 * PurchasingError or a timeout becomes a message on the page. Anything else a
 * command throws is a defect and is left to the route error boundary.
 */
import type { FieldErrors, FormReader } from "../../lib/purchasing/form-input";
import { readBoundedBytes } from "../../lib/http/bounded-request.server";
import { isTransactionTimeout } from "../inventory-writes/errors";
import { PurchasingError } from "./errors";

export type PurchasingActionResult =
  | { ok: true; intent: string; notice: string }
  | {
      ok: false;
      intent: string;
      error: string;
      fieldErrors: FieldErrors;
      /** Refused by the plan rule: the page links to Billing. */
      needsPlan?: true;
    };

export const FIX_FIELDS_MESSAGE = "Fix the highlighted fields and try again.";

export const STALE_PAGE_MESSAGE =
  "This page is out of date. Reload it and try again.";

/**
 * A command that ran out of time, usually waiting for a long change to the same
 * record. A database that answers late may still have saved it, so the message
 * does not say that nothing was saved.
 */
export const TOO_SLOW_MESSAGE =
  "This took too long, probably because the same record is being changed elsewhere. Reload the page to see whether it was saved, then try again if it was not.";

const MAX_VERSION = 2_147_483_647;

/** The plan rule answers in a sentence or two. */
const MAX_REFUSAL_BYTES = 4096;

export function actionFailure(
  intent: string,
  error: string,
  fieldErrors: FieldErrors = {},
): PurchasingActionResult {
  return { ok: false, intent, error, fieldErrors };
}

async function refusalMessage(refusal: Response): Promise<string> {
  const body = await readBoundedBytes(refusal, MAX_REFUSAL_BYTES);
  if (body === null) throw new Error("The plan refusal is too long to show.");
  return new TextDecoder().decode(body);
}

/**
 * Runs the page's plan check. A refusal comes back as a failure to show, so
 * the merchant stays on the page with what they typed and a way to Billing;
 * the caller must return it and do nothing else. Null means the change may go
 * on.
 */
export async function planRefusal(
  intent: string,
  check: () => Promise<unknown>,
): Promise<Extract<PurchasingActionResult, { ok: false }> | null> {
  try {
    await check();
    return null;
  } catch (error) {
    if (error instanceof Response && error.status === 403) {
      return {
        ok: false,
        intent,
        error: await refusalMessage(error),
        fieldErrors: {},
        needsPlan: true,
      };
    }
    throw error;
  }
}

/** The failure for a form whose reader recorded field errors. */
export function invalidForm(
  intent: string,
  form: FormReader,
): PurchasingActionResult {
  return actionFailure(intent, FIX_FIELDS_MESSAGE, form.errors);
}

/** The purchase-order version the page was rendered from, or null when absent. */
export function readExpectedVersion(form: FormData): number | null {
  const value = form.get("version");
  if (typeof value !== "string" || !/^\d{1,10}$/.test(value)) return null;
  const version = Number(value);
  return version >= 1 && version <= MAX_VERSION ? version : null;
}

/**
 * Run a command for a form intent. The command returns the confirmation to
 * show, a result it built itself, or a Response (a redirect) to send instead.
 */
export async function purchasingAction(
  intent: string,
  command: () => Promise<string | PurchasingActionResult | Response>,
): Promise<PurchasingActionResult | Response> {
  try {
    const outcome = await command();
    return typeof outcome === "string"
      ? { ok: true, intent, notice: outcome }
      : outcome;
  } catch (error) {
    if (error instanceof PurchasingError) {
      return actionFailure(intent, error.message, error.fieldErrors);
    }
    if (isTransactionTimeout(error)) return actionFailure(intent, TOO_SLOW_MESSAGE);
    throw error;
  }
}
