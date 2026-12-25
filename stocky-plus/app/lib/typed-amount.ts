/**
 * Reads an amount the way it was typed into a number field.
 *
 * A browser keeps only the decimal sign of its own language in a number field
 * and drops the other one without a word: with the browser in English, "12,50"
 * becomes 1250 while it is being typed, and 1250 is what would be saved.
 * Firefox keeps the comma on the screen and reads no number at all, so an empty
 * amount would be saved, also for "1,234". The typed characters are followed
 * here, and the field is corrected when the merchant leaves it or presses Enter.
 */

/** Spaces, apostrophes and currency signs. */
const NOT_IN_A_NUMBER = /[^\d.,+-]/g;
const POINT_DECIMALS = /^\d{1,3}(?:,\d{3})+\.\d+$/;
const COMMA_DECIMALS = /^\d{1,3}(?:\.\d{3})+,\d+$/;
/** Three digits after the comma can also be thousands: 1,234. */
const ONE_COMMA = /^(?:\d*,(?:\d{1,2}|\d{4,})|0,\d+)$/;
/** 1,234 and 1,234,567, and an amount left at its comma: 12, */
const THOUSANDS = /^(?:\d{1,3}(?:,\d{3})+|\d+,)$/;

/**
 * The amount that was meant, or null when the characters leave no doubt that
 * the browser reads them right, or can be read in two ways.
 */
export function meantAmount(typed: string): string | null {
  const text = typed.replace(NOT_IN_A_NUMBER, "");
  if (POINT_DECIMALS.test(text)) return text.replaceAll(",", "");
  if (COMMA_DECIMALS.test(text) || ONE_COMMA.test(text)) {
    return text.replaceAll(".", "").replace(/^,/, "0,").replace(",", ".");
  }
  return null;
}

/** What the other browsers make of an amount that Firefox does not read. */
function withoutCommas(typed: string): string | null {
  const text = typed.replace(NOT_IN_A_NUMBER, "");
  return THOUSANDS.test(text) ? text.replaceAll(",", "") : null;
}

const digits = (text: string) => text.replace(/\D/g, "");

/** `badInput`: the browser shows the characters but reads no number in them. */
type NumberField = { value: string; validity: { badInput: boolean } };

/** The typed characters of one number field, next to what the browser kept. */
export class TypedAmount {
  /** What the field can hold after the last change, the likeliest first. */
  private candidates = [""];
  private caretMoved = false;
  /** A change was made somewhere else than at the end. */
  private lost = false;

  /** Call when the next change can be anywhere in the field. */
  moveCaret(): void {
    this.caretMoved = true;
  }

  /** Call before a change, with the field as it still is. */
  change(field: NumberField, inputType: string, data: string | null): void {
    const before = this.matching(field);
    const atTheEnd =
      inputType.startsWith("insert") || inputType === "deleteContentBackward";
    this.lost =
      this.caretMoved ||
      !atTheEnd ||
      (this.lost && this.known(field) === undefined);
    this.caretMoved = false;
    const insert = data ?? "";
    const joined =
      inputType === "deleteContentBackward"
        ? before.slice(0, -1)
        : before + insert;
    // Whether the stored amount was selected cannot be seen; pasting replaces it.
    this.candidates =
      inputType === "insertFromPaste" ? [insert, joined] : [joined, insert];
  }

  /** The amount to put in the field instead of the browser's reading, if any. */
  correction(field: NumberField): string | null {
    const typed = this.matching(field);
    const meant =
      meantAmount(typed) ??
      (field.validity.badInput ? withoutCommas(typed) : null);
    return meant === null || meant === field.value ? null : meant;
  }

  /**
   * What was typed to arrive at this value. Typing over a selection starts
   * anew, and after any other change only the value itself is known. Without a
   * value nothing tells a change in the middle, so then nothing is known.
   */
  private matching(field: NumberField): string {
    if (field.validity.badInput) return this.lost ? "" : this.candidates[0];
    return this.known(field) ?? field.value;
  }

  private known({ value, validity }: NumberField): string | undefined {
    if (validity.badInput) return undefined;
    return this.candidates.find((text) => digits(text) === digits(value));
  }
}

function numberField(event: Event): HTMLInputElement | null {
  const [target] = event.composedPath();
  return target instanceof HTMLInputElement && target.type === "number"
    ? target
    : null;
}

/** Follows every number field of the page. Returns the way to stop. */
export function readAmountsAsTyped(): () => void {
  let field: HTMLInputElement | null = null;
  let amount = new TypedAmount();
  let pressed = "";

  const correct = (event: Event) => {
    const input = numberField(event);
    if (!input || input !== field) return;
    const meant = amount.correction(input);
    field = null;
    if (meant === null) return;
    input.value = meant;
    input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    // A browser sends no change event of its own for an amount set here.
    if (event.type !== "change") {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }
  };
  const follow = (event: InputEvent) => {
    const input = numberField(event);
    if (!input) return;
    if (input !== field) {
      field = input;
      amount = new TypedAmount();
      // Before the field's own listeners, so none of them sees the misread
      // amount. A change event does not leave the field's shadow root.
      input.addEventListener("change", correct, true);
    }
    // Safari's engine reports a character that it drops as an empty text.
    const data = event.data === "" ? pressed : event.data;
    amount.change(input, event.inputType, data);
  };
  const followCaret = (event: Event) => {
    if (numberField(event) === field) amount.moveCaret();
  };
  const followKey = (event: KeyboardEvent) => {
    pressed = event.key.length === 1 ? event.key : "";
    if (event.key === "Enter") correct(event);
    if (/^(?:Arrow(?:Left|Right)|Home)$/.test(event.key)) followCaret(event);
  };

  document.addEventListener("beforeinput", follow, true);
  document.addEventListener("focusout", correct, true);
  document.addEventListener("keydown", followKey, true);
  document.addEventListener("pointerdown", followCaret, true);
  return () => {
    document.removeEventListener("beforeinput", follow, true);
    document.removeEventListener("focusout", correct, true);
    document.removeEventListener("keydown", followKey, true);
    document.removeEventListener("pointerdown", followCaret, true);
  };
}
