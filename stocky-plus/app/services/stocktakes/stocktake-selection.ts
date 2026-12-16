/**
 * Counting part of a location: the items of one vendor, one product type,
 * one collection or one tag. Types, form values and wording only, for the
 * server and the browser; the catalog is read in
 * stocktake-selection.server.ts.
 */

export const COUNT_SELECTION_KINDS = [
  "VENDOR",
  "PRODUCT_TYPE",
  "COLLECTION",
  "TAG",
] as const;
export type CountSelectionKind = (typeof COUNT_SELECTION_KINDS)[number];

/** Which items a count starts with. For a collection the value is its Shopify ID. */
export interface CountSelection {
  kind: CountSelectionKind;
  value: string;
}

/** Longer than any vendor, product type or tag Shopify stores, and than a collection ID. */
export const MAX_SELECTION_VALUE_LENGTH = 255;

/** Values of one kind the new count form lists. A catalog with more shows the first ones by name. */
export const MAX_SELECTION_CHOICES = 500;

/** The scope option that takes its tag from the tag field. */
export const TAG_SCOPE = "TAG";

/** The value of the "What to count" option for a vendor, product type or collection. */
export function selectionOptionValue(selection: CountSelection): string {
  return `${selection.kind}:${selection.value}`;
}

/** A control character or half a character: no name in a catalog has one, and the database refuses both. */
const NOT_A_NAME = /[\p{Cc}\p{Cs}]/u;

export type CountScopeChoice =
  | { scope: "FULL"; selection: null }
  | { scope: "PARTIAL"; selection: CountSelection | null };

/**
 * What the "What to count" field of the new count form asks for, with the tag
 * typed next to it. Null when the value is none the form offers, or names
 * nothing.
 */
export function readCountScopeChoice(
  scope: string,
  tag: string,
): CountScopeChoice | null {
  if (scope === "" || scope === "FULL")
    return { scope: "FULL", selection: null };
  if (scope === "PARTIAL") return { scope: "PARTIAL", selection: null };
  const cut = scope.indexOf(":");
  const kind = cut === -1 ? scope : scope.slice(0, cut);
  // A tag is typed; the other three are picked from the catalog's own values.
  const value = (kind === TAG_SCOPE ? tag : scope.slice(cut + 1)).trim();
  if (
    (kind === TAG_SCOPE) !== (cut === -1) ||
    !(COUNT_SELECTION_KINDS as readonly string[]).includes(kind) ||
    value === "" ||
    value.length > MAX_SELECTION_VALUE_LENGTH ||
    NOT_A_NAME.test(value)
  ) {
    return null;
  }
  return {
    scope: "PARTIAL",
    selection: { kind: kind as CountSelectionKind, value },
  };
}

const KIND_WORD: Record<CountSelectionKind, string> = {
  VENDOR: "vendor",
  PRODUCT_TYPE: "product type",
  COLLECTION: "collection",
  TAG: "tag",
};

/** "vendor Acme", "collection Summer": `name` is what the merchant calls it. */
export function selectionLabel(kind: CountSelectionKind, name: string): string {
  return `${KIND_WORD[kind]} ${name}`;
}
