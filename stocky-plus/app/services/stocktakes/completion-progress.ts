/**
 * What is left when one request did only part of completing a count: items
 * whose quantity in Shopify is still to be read, or differences still to be
 * sent. Completing again carries on from there, so the count page does that
 * itself instead of asking the merchant to press again each time.
 */
export type CompletionRemainder = {
  step: "READ" | "SEND";
  remaining: number;
};

/**
 * Most requests the page sends by itself after one press of Complete. A
 * count at the largest plan's 50,000 items needs about 30; past this the
 * merchant is asked again, so a page left open cannot press forever.
 */
export const MAX_AUTOMATIC_COMPLETIONS = 100;

/** Where the count page stands in completing a count by itself. */
export type CarryOn = {
  /** The action result this was worked out for. */
  result: unknown;
  left: CompletionRemainder | null;
  /** Requests sent without a press since the merchant last pressed Complete. */
  automatic: number;
  /** Whether the page sends the next request itself. */
  goesOn: boolean;
};

export const NOT_CARRYING_ON: CarryOn = {
  result: undefined,
  left: null,
  automatic: 0,
  goesOn: false,
};

/** Reads the remainder from whatever a route action returned. */
export function readCompletionRemainder(
  data: unknown,
): CompletionRemainder | null {
  const value = (data as { continues?: unknown } | null | undefined)
    ?.continues as Partial<CompletionRemainder> | null | undefined;
  if (!value || (value.step !== "READ" && value.step !== "SEND")) return null;
  return typeof value.remaining === "number" &&
    Number.isInteger(value.remaining) &&
    value.remaining > 0
    ? { step: value.step, remaining: value.remaining }
    : null;
}

/**
 * Where the page stands once `result` has come back. It carries on while
 * each request gets further than the one before. A request that left as much
 * as the last one, in the same step, made no headway: the merchant sees its
 * message instead, and so they do after `MAX_AUTOMATIC_COMPLETIONS` requests,
 * while paused, and for any result that leaves nothing to carry on with
 * (completed, stock moved, a refusal).
 */
export function advanceCarryOn(
  before: CarryOn,
  result: unknown,
  paused: boolean,
): CarryOn {
  const left = readCompletionRemainder(result);
  if (!left) return { ...NOT_CARRYING_ON, result };
  const madeHeadway = !(
    before.left &&
    before.left.step === left.step &&
    left.remaining >= before.left.remaining
  );
  const goesOn =
    !paused && madeHeadway && before.automatic < MAX_AUTOMATIC_COMPLETIONS;
  return {
    result,
    left,
    automatic: before.automatic + (goesOn ? 1 : 0),
    goesOn,
  };
}

/**
 * The merchant pressed Complete: a new run, which goes as far as it can
 * whatever the run before left, and nothing is sent beside their request.
 */
export function restartCarryOn(before: CarryOn): CarryOn {
  return { ...NOT_CARRYING_ON, result: before.result };
}

/**
 * The fields of the request the page sends by itself, or null when it sends
 * none. Uncounted items are treated as the merchant chose on their press.
 */
export function carryOnFields(state: CarryOn): Record<string, string> | null {
  if (!state.goesOn) return null;
  const kept = state.result as { acceptUncounted?: unknown } | null;
  return {
    intent: "complete",
    ...(kept?.acceptUncounted === true ? { acceptUncounted: "1" } : {}),
  };
}

/** What the page says while it carries on. */
export function completionProgressText(left: CompletionRemainder): string {
  const count = left.remaining.toLocaleString("en-US");
  const one = left.remaining === 1;
  return left.step === "READ"
    ? `Shopify's current quantity is still to be read for ${count} ${one ? "item" : "items"}. Nothing is sent to Shopify until every item is read.`
    : `${count} ${one ? "difference is" : "differences are"} still to be sent to Shopify. Differences Shopify has confirmed are not sent twice.`;
}
