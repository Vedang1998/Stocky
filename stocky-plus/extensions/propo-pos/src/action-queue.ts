/** How an action ended, which decides whether the ones queued behind it still go. */
export type ActionOutcome =
  /** Done. */
  | "ok"
  /** The app refused it and said why; the rest still go. */
  | "refused"
  /** The answer was lost; what came after may rest on a wrong picture, so stop. */
  | "unsure"
  /** The device may not go on (sign-in, plan, too many requests); stop. */
  | "halt";

/** Pick the outcome of a failed answer: stop on anything that is not a plain refusal. */
export function failureOutcome(failure: { status?: number; message: string }): ActionOutcome {
  if (failure.status === 400 || failure.status === 404 || failure.status === 409) return "refused";
  return failure.status === undefined || failure.status >= 500 ? "unsure" : "halt";
}

/**
 * Runs scans, count edits and the receipt one at a time, in the order they
 * were asked for, so a receipt is never built from a partly counted transfer.
 * When one ends "unsure" or "halt" the ones behind it are dropped and counted.
 */
export function createActionQueue(options: { onIdle: (dropped: number) => void }) {
  const pending: Array<() => Promise<ActionOutcome>> = [];
  let draining = false;

  async function drain() {
    draining = true;
    let dropped = 0;
    try {
      while (pending.length > 0) {
        const action = pending.shift() as () => Promise<ActionOutcome>;
        // An action that throws did not finish, so it is unsure like a lost answer.
        const outcome = await action().catch((): ActionOutcome => "unsure");
        if (outcome === "unsure" || outcome === "halt") {
          dropped += pending.length;
          pending.length = 0;
        }
      }
    } finally {
      draining = false;
      options.onIdle(dropped);
    }
  }

  return {
    push(action: () => Promise<ActionOutcome>) {
      pending.push(action);
      if (!draining) void drain();
    },
  };
}
