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
  const text = typed.replace(NOT_IN_A_NUMBER, "").replaceAll(",", "");
  return /^\d+(?:\.\d+)?$/.test(text) ? text : null;
}

const digits = (text: string) => text.replace(/\D/g, "");

/** `badInput`: the browser shows the characters but reads no number in them. */
type NumberField = { value: string; validity: { badInput: boolean } };

/** The typed characters of one number field, next to what the browser kept. */
export class TypedAmount {
  /** What the field can hold after the last change, the likeliest first. */
  private candidates = [""];

  /** Call before a change, with the field as it still is. */
  change(field: NumberField, inputType: string, data: string | null): void {
    const before = this.matching(field);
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
   * anew, and after any other change only the value itself is known.
   */
  private matching({ value, validity }: NumberField): string {
    if (validity.badInput) return this.candidates[0];
    const kept = this.candidates.find((text) => digits(text) === digits(value));
    return kept ?? value;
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
    // Leaving the field without a change event: the stored amount was typed
    // again with the other sign.
    if (event.type === "focusout") {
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
  const followKey = (event: KeyboardEvent) => {
    pressed = event.key.length === 1 ? event.key : "";
    if (event.key === "Enter") correct(event);
  };

  document.addEventListener("beforeinput", follow, true);
  document.addEventListener("focusout", correct, true);
  document.addEventListener("keydown", followKey, true);
  return () => {
    document.removeEventListener("beforeinput", follow, true);
    document.removeEventListener("focusout", correct, true);
    document.removeEventListener("keydown", followKey, true);
  };
}
