/**
 * Whether a save was under way when a page failed.
 *
 * A failed request lands on the app's error page, which replaces the form the
 * merchant was filling in. The page cannot tell whether the server received the
 * save, but it can tell that one was sent, and then says to check before saving
 * again. A save is a submit of a form whose method is post; it ends when the
 * router is idle again, and a stale mark is ignored after a few minutes.
 */
const STALE_AFTER_MS = 3 * 60 * 1000;

let startedAt: number | null = null;

export function markSaveEnded(): void {
  startedAt = null;
}

export function wasSaving(now = Date.now()): boolean {
  return startedAt !== null && now - startedAt < STALE_AFTER_MS;
}

type SubmitSource = {
  addEventListener: (
    type: "submit",
    listener: (event: { target: unknown }) => void,
    capture: true,
  ) => void;
  removeEventListener: (
    type: "submit",
    listener: (event: { target: unknown }) => void,
    capture: true,
  ) => void;
};

/** Marks every post form's submit as a save under way; returns the stop function. */
export function watchSaves(source: SubmitSource, now = Date.now): () => void {
  const onSubmit = (event: { target: unknown }) => {
    const method = (event.target as { method?: unknown } | null)?.method;
    if (typeof method === "string" && method.toLowerCase() === "post") {
      startedAt = now();
    }
  };
  source.addEventListener("submit", onSubmit, true);
  return () => source.removeEventListener("submit", onSubmit, true);
}
