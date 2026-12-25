/**
 * Reads an amount the way it was typed into a number field.
 *
 * A browser keeps only the decimal sign of its own language in a number field
 * and drops the other one without a word: with the browser in English, "12,50"
 * becomes 1250 while it is being typed, and 1250 is what would be saved. The
 * typed characters are followed here, and the field is corrected when the
 * merchant leaves it or presses Enter.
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

const digits = (text: string) => text.replace(/\D/g, "");

/** `badInput`: the browser shows the characters but reads no number in them. */
type NumberField = { value: string; validity: { badInput: boolean } };

/** The typed characters of one number field, next to what the browser kept. */
export class TypedAmount {
  private typed = "";
  private lastInsert = "";

  /** Call before a change, with the field as it still is. */
  change(field: NumberField, inputType: string, data: string | null): void {
    const before = this.matching(field);
    this.lastInsert = data ?? "";
    this.typed =
      inputType === "deleteContentBackward"
        ? before.slice(0, -1)
        : before + this.lastInsert;
  }

  /** The amount to put in the field instead of the browser's reading, if any. */
  correction(field: NumberField): string | null {
    const meant = meantAmount(this.matching(field));
    return meant === null || meant === field.value ? null : meant;
  }

  /**
   * What was typed to arrive at this value. Typing over a selection starts
   * anew, and after any other change only the value itself is known.
   */
  private matching({ value, validity }: NumberField): string {
    if (validity.badInput) return this.typed;
    const kept = [this.typed, this.lastInsert].find(
      (text) => digits(text) === digits(value),
    );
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
    amount.change(input, event.inputType, event.data);
  };
  const correctOnEnter = (event: KeyboardEvent) => {
    if (event.key === "Enter") correct(event);
  };

  document.addEventListener("beforeinput", follow, true);
  document.addEventListener("focusout", correct, true);
  document.addEventListener("keydown", correctOnEnter, true);
  return () => {
    document.removeEventListener("beforeinput", follow, true);
    document.removeEventListener("focusout", correct, true);
    document.removeEventListener("keydown", correctOnEnter, true);
  };
}
