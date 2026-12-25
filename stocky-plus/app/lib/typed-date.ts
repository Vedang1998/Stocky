/**
 * Makes a date count that is typed over an old one in Polaris' date field.
 *
 * The field keeps its first ten characters and drops the rest without a word.
 * Clicking it selects only the day, so typing 2027-02-20 over 2027-01-15 left
 * a mix of both or the old date in the field, and that was saved.
 */

/** YYYY-MM-DD */
const DATE_LENGTH = 10;

const digitsOf = (text: string) => text.replace(/\D/g, "");

/** What was typed into one date field without a break. */
export class TypedDate {
  text = "";
  /** The text without the word a phone's keyboard is still composing. */
  private finished = "";

  startAnew() {
    this.text = this.finished = "";
  }

  finishWord() {
    this.finished = this.text;
  }

  /**
   * The text for the field after a change. Typing one part of the date after
   * the other leaves the typed digits before the cursor; where they are not,
   * or the date is too long, only what was typed is meant.
   */
  change(
    shown: string,
    cursor: number | null,
    { inputType, data }: Pick<InputEvent, "inputType" | "data">,
  ): string {
    if (data === null) {
      this.startAnew();
      return shown;
    }
    if (this.finished.length >= DATE_LENGTH) this.finished = "";
    this.text =
      inputType === "insertFromPaste" ? data.trim() : this.finished + data;
    if (inputType !== "insertCompositionText") this.finishWord();
    const beforeCursor = digitsOf(shown.slice(0, cursor ?? undefined));
    const fits =
      shown.length <= DATE_LENGTH && beforeCursor.endsWith(digitsOf(this.text));
    return fits ? shown : this.text;
  }
}

function dateField(event: Event) {
  const { target } = event;
  return target instanceof HTMLElement && target.localName === "s-date-field"
    ? (target as HTMLElementTagNameMap["s-date-field"])
    : null;
}

/** Follows every date field of the page. Returns the way to stop. */
export function readDatesAsTyped(): () => void {
  const typedDate = new TypedDate();

  const startAnew = (event: Event) => {
    if (dateField(event)) typedDate.startAnew();
  };
  // The field handles a key itself when it moves to another part of the date.
  const startAnewInNextPart = (event: KeyboardEvent) => {
    if (event.defaultPrevented && event.key.length > 1) startAnew(event);
  };
  const follow = (event: Event) => {
    const [input] = event.composedPath();
    if (!dateField(event) || !(input instanceof HTMLInputElement)) return;
    const text = typedDate.change(
      input.value,
      input.selectionStart,
      event as InputEvent,
    );
    if (text !== input.value) input.value = text;
  };
  // While its calendar is closed the field puts the old date back in place of
  // a text it cannot read. Kept, the text is refused when it is saved.
  const keepUnread = (event: Event) => {
    const field = dateField(event);
    const [input] = event.composedPath();
    if (
      field &&
      typedDate.text &&
      input instanceof HTMLInputElement &&
      input.value === typedDate.text
    ) {
      field.value = typedDate.text;
    }
  };

  const finishWord = () => typedDate.finishWord();

  const listeners = new AbortController();
  const { signal } = listeners;
  document.addEventListener("focusin", startAnew, { signal });
  document.addEventListener("pointerdown", startAnew, { signal });
  document.addEventListener("keydown", startAnewInNextPart, { signal });
  document.addEventListener("compositionend", finishWord, { signal });
  document.addEventListener("input", follow, { capture: true, signal });
  document.addEventListener("blur", keepUnread, { capture: true, signal });
  return () => listeners.abort();
}
