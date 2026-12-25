/**
 * Whether a save was under way when a page failed.
 *
 * A failed request lands on the app's error page, which replaces the form the
 * merchant was filling in. The page cannot tell whether the server received the
 * save, but it can tell that one was sent, and then says to check before saving
 * again. The app shell marks a save while the router has a write (anything but
 * GET) in flight, as a form submit, a fetcher or `useSubmit`, and clears the
 * mark when the router is idle again. A failure unmounts the shell before it
 * can clear it, so the error page still sees the mark; a stale one is ignored
 * after a few minutes.
 */
const STALE_AFTER_MS = 3 * 60 * 1000;

let startedAt: number | null = null;

export function markSaveStarted(now = Date.now()): void {
  startedAt ??= now;
}

export function markSaveEnded(): void {
  startedAt = null;
}

export function wasSaving(now = Date.now()): boolean {
  return startedAt !== null && now - startedAt < STALE_AFTER_MS;
}

type Request = { state: string; formMethod?: string };

const isWrite = (request: Request) =>
  request.state === "submitting" &&
  typeof request.formMethod === "string" &&
  request.formMethod.toUpperCase() !== "GET";

/** A write is on its way: a navigation submit, or any fetcher. */
export function savingNow(
  navigation: Request,
  fetchers: readonly Request[],
): boolean {
  return isWrite(navigation) || fetchers.some(isWrite);
}

/** Nothing is on its way at all, so an earlier save is over. */
export function allIdle(
  navigation: Request,
  fetchers: readonly Request[],
): boolean {
  return (
    navigation.state === "idle" && fetchers.every((f) => f.state === "idle")
  );
}
