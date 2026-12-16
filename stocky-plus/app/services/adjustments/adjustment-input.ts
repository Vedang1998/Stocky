import type { ShopifyInventoryReason } from "../inventory-writes/types";

export const MAX_ADJUSTMENT_LINES = 250;
export const MAX_ADJUSTMENT_QUANTITY = 1_000_000;
export const MAX_ADJUSTMENT_NOTE_LENGTH = 500;
/** Far above 250 lines of the longest codes; anything larger is not a list of items. */
export const MAX_ADJUSTMENT_TEXT_LENGTH = 100_000;
const MAX_CODE_LENGTH = 255;

/**
 * Reasons a merchant can give for an adjustment. Each one is a reason code
 * Shopify accepts for `available`, so it also appears in Shopify's own
 * inventory history.
 */
export const ADJUSTMENT_REASONS = [
  { code: "correction", label: "Correction" },
  { code: "cycle_count_available", label: "Recount" },
  { code: "damaged", label: "Damaged" },
  { code: "shrinkage", label: "Theft or loss" },
  { code: "received", label: "Received stock" },
  { code: "restock", label: "Returned to stock" },
  { code: "promotion", label: "Promotion or donation" },
  { code: "other", label: "Other" },
] as const satisfies ReadonlyArray<{
  code: ShopifyInventoryReason;
  label: string;
}>;

export type AdjustmentReasonCode = (typeof ADJUSTMENT_REASONS)[number]["code"];

export function isAdjustmentReason(
  value: unknown,
): value is AdjustmentReasonCode {
  return ADJUSTMENT_REASONS.some((reason) => reason.code === value);
}

export function adjustmentReasonLabel(code: string): string {
  return (
    ADJUSTMENT_REASONS.find((reason) => reason.code === code)?.label ?? code
  );
}

export const MAX_ADJUSTMENT_REASON_NAME_LENGTH = 60;
/** Bounds the list every adjustment form renders. */
export const MAX_OWN_ADJUSTMENT_REASONS = 50;

/**
 * Characters that draw nothing on a page: control characters, half characters
 * the database refuses, the ones Unicode says to ignore when drawing
 * (zero-width spaces and joiners, the soft hyphen, direction marks and
 * overrides, variation selectors, fillers), and a few blanks that list
 * misses (the braille blank, the interlinear annotation marks, the Egyptian
 * format controls, the musical null notehead). With one of them inside it, a
 * name can look exactly like another name and still be a different text.
 */
const DRAWS_NOTHING =
  /[\p{Cc}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800\ufff9-\ufffb\u{13430}-\u{1343f}\u{1d159}]/gu;

/**
 * The four of them a name is sometimes spelled with: the zero-width joiner
 * and non-joiner (emoji such as a family or a profession, Persian and Indic
 * words) and the two selectors that say whether a sign is drawn as an emoji.
 * A stored name keeps these where they follow something visible;
 * `reasonNameKey` does not count them.
 */
const SPELLED_WITH = new Set(["\u200c", "\u200d", "\ufe0e", "\ufe0f"]);
/** One of the four at the start of a name or after a space joins or selects nothing. */
const SPELLS_NOTHING = /(^| )(?:\u200c|\u200d|\ufe0e|\ufe0f)+/gu;

/**
 * A reason name as it is stored: surrounding space removed, runs of space
 * inside it collapsed and the characters that draw nothing taken out, so two
 * names that look the same are the same. Letters are put in one form twice:
 * before, so a pasted full-width letter is an ordinary one, and after, so a
 * letter and an accent that had something hidden between them are one letter.
 */
export function normalizeReasonName(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .replace(DRAWS_NOTHING, (hidden) =>
      SPELLED_WITH.has(hidden) ? hidden : "",
    )
    .replace(SPELLS_NOTHING, "$1")
    .normalize("NFKC")
    .replace(/ +/g, " ")
    .trim();
}

/**
 * What makes two reason names the same name: their letters, not their
 * capitals and not anything in them that cannot be seen. Nothing is left
 * where a hidden character stood: no doubled or outer space, and no accent
 * apart from its letter.
 */
export function reasonNameKey(name: string): string {
  return name
    .normalize("NFKC")
    .replace(DRAWS_NOTHING, "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export function isBuiltInReasonName(name: string): boolean {
  const key = reasonNameKey(name);
  return ADJUSTMENT_REASONS.some(
    (reason) => reasonNameKey(reason.label) === key,
  );
}

/** The heading the history gives a reversal; a reason of that name would read as one. */
export const REVERSAL_LABEL = "Reversal";

export function isReversalName(name: string): boolean {
  return reasonNameKey(name) === reasonNameKey(REVERSAL_LABEL);
}

const OWN_REASON_PREFIX = "own:";

/** The form value of one of the shop's own reasons; a built-in reason's value is its code. */
export function ownReasonValue(id: string): string {
  return `${OWN_REASON_PREFIX}${id}`;
}

/** The ID in a form value made by `ownReasonValue`, or null for any other value. */
export function readOwnReasonId(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith(OWN_REASON_PREFIX)) {
    return null;
  }
  const id = value.slice(OWN_REASON_PREFIX.length);
  return /^[a-z0-9]{1,64}$/i.test(id) ? id : null;
}

/**
 * ADJUST changes the quantity by a signed amount. SET moves it to a target,
 * guarded by the quantity Shopify held when the adjustment was prepared.
 */
export const ADJUSTMENT_MODES = ["ADJUST", "SET"] as const;
export type AdjustmentMode = (typeof ADJUSTMENT_MODES)[number];

export function isAdjustmentMode(value: unknown): value is AdjustmentMode {
  return ADJUSTMENT_MODES.includes(value as AdjustmentMode);
}

export interface ParsedAdjustmentLine {
  /** 1-based line of the pasted text, for error messages. */
  lineNumber: number;
  /** SKU, barcode or variant ID exactly as entered. */
  code: string;
  quantity: number;
}

export type ParsedAdjustmentLines =
  { ok: true; lines: ParsedAdjustmentLine[] } | { ok: false; errors: string[] };

const WHOLE_NUMBER = /^[+-]?\d{1,7}$/;

/**
 * Parse pasted adjustment lines, one per row: a SKU, barcode or variant ID,
 * then a quantity, separated by a tab, comma or semicolon (a two-column
 * spreadsheet selection pastes as tab-separated). The quantity is the last
 * field, so a code may itself contain commas.
 */
export function parseAdjustmentLines(
  text: string,
  mode: AdjustmentMode,
): ParsedAdjustmentLines {
  if (text.length > MAX_ADJUSTMENT_TEXT_LENGTH) {
    return {
      ok: false,
      errors: [
        `That is too much text for one adjustment. Enter at most ${MAX_ADJUSTMENT_LINES} lines.`,
      ],
    };
  }

  const errors: string[] = [];
  const lines: ParsedAdjustmentLine[] = [];
  const seen = new Map<string, number>();

  const rows = text.split(/\r\n|\r|\n/);
  rows.forEach((row, index) => {
    const lineNumber = index + 1;
    const trimmed = row.trim();
    if (trimmed === "") return;

    const separator = Math.max(
      trimmed.lastIndexOf("\t"),
      trimmed.lastIndexOf(","),
      trimmed.lastIndexOf(";"),
    );
    const code = separator === -1 ? "" : trimmed.slice(0, separator).trim();
    const rawQuantity =
      separator === -1 ? "" : trimmed.slice(separator + 1).trim();
    if (code === "" || rawQuantity === "") {
      errors.push(
        `Line ${lineNumber}: enter a SKU or barcode, a comma, then a quantity.`,
      );
      return;
    }
    if (code.length > MAX_CODE_LENGTH) {
      errors.push(`Line ${lineNumber}: the SKU or barcode is too long.`);
      return;
    }
    const quantity = WHOLE_NUMBER.test(rawQuantity) ? Number(rawQuantity) : NaN;
    if (
      !Number.isInteger(quantity) ||
      Math.abs(quantity) > MAX_ADJUSTMENT_QUANTITY
    ) {
      errors.push(
        `Line ${lineNumber}: "${rawQuantity}" is not a whole number of at most ${MAX_ADJUSTMENT_QUANTITY.toLocaleString("en-US")}.`,
      );
      return;
    }
    if (mode === "ADJUST" && quantity === 0) {
      errors.push(`Line ${lineNumber}: a change of 0 does nothing.`);
      return;
    }
    if (mode === "SET" && quantity < 0) {
      errors.push(`Line ${lineNumber}: a quantity cannot be set below 0.`);
      return;
    }
    const firstSeen = seen.get(code);
    if (firstSeen !== undefined) {
      errors.push(
        `Line ${lineNumber}: ${code} is already on line ${firstSeen}.`,
      );
      return;
    }
    seen.set(code, lineNumber);
    lines.push({ lineNumber, code, quantity });
  });

  if (errors.length === 0 && lines.length === 0) {
    errors.push("Enter at least one line.");
  }
  if (lines.length > MAX_ADJUSTMENT_LINES) {
    errors.push(
      `One adjustment can change at most ${MAX_ADJUSTMENT_LINES} items. Split the rest into another adjustment.`,
    );
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, lines };
}
