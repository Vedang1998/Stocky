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
export function createActionQueue(options: {
  /** `threw` is true when an action threw, so its outcome is not known. */
  onIdle: (dropped: number, threw: boolean) => void;
}) {
  const pending: Array<() => Promise<ActionOutcome>> = [];
  let draining = false;

  async function drain() {
    draining = true;
    let dropped = 0;
    let threw = false;
    try {
      while (pending.length > 0) {
        const action = pending.shift() as () => Promise<ActionOutcome>;
        // An action that throws did not finish, so it is unsure like a lost answer.
        const outcome = await action().catch((): ActionOutcome => {
          threw = true;
          return "unsure";
        });
        if (outcome === "unsure" || outcome === "halt") {
          dropped += pending.length;
          pending.length = 0;
        }
      }
    } finally {
      draining = false;
      options.onIdle(dropped, threw);
    }
  }

  return {
    push(action: () => Promise<ActionOutcome>) {
      pending.push(action);
      if (!draining) void drain();
    },
  };
}


/**
 * What to tell staff once the queue goes idle after stopping, or null when it
 * ran to the end. An action that threw has no answer on screen, so say so even
 * when nothing was queued behind it.
 */
export function stoppedDetail(dropped: number, threw: boolean): string | null {
  const parts: string[] = [];
  if (threw) parts.push("The last action didn’t finish.");
  if (dropped > 0) {
    parts.push(`${dropped} later ${dropped === 1 ? "action was" : "actions were"} not sent.`);
  }
  return parts.length > 0 ? `${parts.join(" ")} Check the counts shown, then try again.` : null;
}
