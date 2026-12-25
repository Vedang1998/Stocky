/**
 * Makes a date count that is typed over an old one in Polaris' date field.
 *
 * The field keeps its first ten characters and drops the rest without a word.
 * Clicking it selects only the day, so typing 2027-02-20 over 2027-01-15 left
 * a mix of both or the old date in the field, and that was saved.
 */

const DATE_LENGTH = "YYYY-MM-DD".length;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** A date typed from its year on, however much of it there is. */
const FROM_THE_YEAR = /\d{4}-[\d-]*$/;

/**
 * Follows what is typed into one date field. As long as that can be a part of
 * the date the field is left alone. Once it can only be a whole date it takes
 * the place of the old one, and is refused when saved if it cannot be read.
 */
export class TypedDate {
  /** What the last change left in the field. */
  left = "";
  private typed = "";
  /** `typed` without the word a phone's keyboard is still composing. */
  private finished = "";
  private replaced = false;

  enterField() {
    this.left = "";
    this.replaced = false;
    this.startPart();
  }

  startPart() {
    this.typed = this.finished = "";
  }

  finishWord() {
    this.finished = this.typed;
  }

  /** A key the field keeps out, such as the slash of 02/20/2027. */
  addBlocked(key: string) {
    this.typed += key;
    this.finishWord();
  }

  /** The text for the field after a change. */
  change(
    shown: string,
    { inputType, data }: Pick<InputEvent, "inputType" | "data">,
  ): string {
    if (data !== null) {
      this.typed = this.finished + data.trim();
    } else if (inputType === "deleteContentBackward") {
      this.typed = this.typed.slice(0, -1);
    } else {
      this.typed = "";
    }
    if (inputType !== "insertCompositionText") this.finishWord();

    const whole = this.replaced
      ? FROM_THE_YEAR.exec(data ?? "")?.[0]
      : this.wholeDate(shown.length > DATE_LENGTH);
    this.replaced ||= whole !== undefined;
    this.left = whole ?? shown;
    // The next key belongs to a part of this date or begins another one.
    if (this.replaced && DATE.test(this.left)) {
      this.replaced = false;
      this.startPart();
    }
    return this.left;
  }

  private wholeDate(tooLong: boolean): string | undefined {
    const fromTheYear = FROM_THE_YEAR.exec(this.typed)?.[0];
    if (fromTheYear) return fromTheYear;
    // 02/20/2027, 20270220 and 02-20 would each leave a wrong date in part.
    const unreadable =
      /[/.]|\d{8}/.test(this.typed) || (tooLong && this.typed.includes("-"));
    return unreadable ? this.typed : undefined;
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

  const enterField = (event: Event) => {
    if (dateField(event)) typedDate.enterField();
  };
  const startPart = (event: Event) => {
    if (dateField(event)) typedDate.startPart();
  };
  const followKey = (event: KeyboardEvent) => {
    if (!event.defaultPrevented) return;
    // The field handles a key itself when it moves to another part of the date.
    if (event.key.length > 1) startPart(event);
    else if (dateField(event) && /[/.]/.test(event.key)) {
      typedDate.addBlocked(event.key);
    }
  };
  const follow = (event: Event) => {
    const [input] = event.composedPath();
    if (!dateField(event) || !(input instanceof HTMLInputElement)) return;
    const text = typedDate.change(input.value, event as InputEvent);
    if (text !== input.value) input.value = text;
  };
  // While its calendar is closed the field puts the old date back in place of
  // a text it cannot read. Kept, the text is refused when it is saved.
  const keepUnread = (event: Event) => {
    const field = dateField(event);
    const [input] = event.composedPath();
    if (
      field &&
      input instanceof HTMLInputElement &&
      input.value &&
      input.value === typedDate.left
    ) {
      field.value = input.value.slice(0, DATE_LENGTH);
    }
  };

  const finishWord = () => typedDate.finishWord();

  const listeners = new AbortController();
  const { signal } = listeners;
  document.addEventListener("focusin", enterField, { signal });
  document.addEventListener("pointerdown", startPart, { signal });
  document.addEventListener("keydown", followKey, { signal });
  document.addEventListener("compositionend", finishWord, { signal });
  document.addEventListener("input", follow, { capture: true, signal });
  document.addEventListener("blur", keepUnread, { capture: true, signal });
  return () => listeners.abort();
}
