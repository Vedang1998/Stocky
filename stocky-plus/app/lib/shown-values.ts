/**
 * A form that saves many fields at once sends all of them, also the ones the
 * person left alone. Sent from a page that was opened a while ago, those put
 * back what someone else has changed since. So each such form also sends the
 * stored values it was filled from, and a save is refused when they are no
 * longer the stored ones.
 */

/** The hidden field with the stored values a form was filled from. */
export const SHOWN_FIELD = "shown";

type FieldValue = string | number | boolean | null;
/** Stored values by form field name, in the same order on both sides. */
export type StoredFields = Record<string, FieldValue>;

export const CHANGED_SINCE_SHOWN_MESSAGE =
  "Someone else saved changes here while this page was open, so nothing was saved. The form now shows their changes. Check it, then save again.";

export const shownValues = (stored: StoredFields): string =>
  JSON.stringify(stored);

/** A stored value as its field submits it; a ticked box submits "on". */
function submitted(value: FieldValue): string {
  if (typeof value === "boolean") return value ? "on" : "";
  return value === null ? "" : String(value);
}

/**
 * Whether a save would put back values that changed after its form was shown.
 * Saving what is already stored puts nothing back, so pressing Save twice is
 * fine. A form that does not say what it showed is not refused.
 */
export function changedSinceShown(
  form: FormData,
  stored: StoredFields,
): boolean {
  const shown = form.get(SHOWN_FIELD);
  if (typeof shown !== "string" || shown === shownValues(stored)) return false;
  return Object.entries(stored).some(
    ([name, value]) => (form.get(name) ?? "") !== submitted(value),
  );
}
