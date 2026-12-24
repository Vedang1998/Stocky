/**
 * A form that saves many fields at once sends all of them, also the ones the
 * person left alone. Sent from a page that was opened a while ago, those put
 * back what someone else has changed since. So each such form also sends the
 * stored values it was filled from, and a save is refused when they are no
 * longer the stored ones.
 */

/** The hidden field with the stored values a form was filled from. */
export const SHOWN_FIELD = "shown";

/** The values a form edits, as plain data and by name. */
export type StoredFields = Record<string, string | number | boolean | null>;

export const CHANGED_SINCE_SHOWN_MESSAGE =
  "Someone else saved changes here while this page was open, so nothing was saved. The form now shows their changes. Check it, then save again.";

export const shownValues = (stored: StoredFields): string =>
  JSON.stringify(stored, Object.keys(stored).sort());

/**
 * Whether saving `next` would put back values that changed after its form was
 * shown. Saving what is already stored puts nothing back, so pressing Save
 * twice is fine. A form that does not say what it showed is not refused.
 */
export function changedSinceShown(
  form: FormData,
  stored: StoredFields,
  next: StoredFields,
): boolean {
  const shown = form.get(SHOWN_FIELD);
  const current = shownValues(stored);
  return (
    typeof shown === "string" &&
    shown !== current &&
    shownValues(next) !== current
  );
}
