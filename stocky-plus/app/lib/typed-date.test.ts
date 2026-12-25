import { describe, expect, it } from "vitest";
import { TypedDate } from "./typed-date";

/** The field's text and the part of it that is selected. */
class Field {
  private typedDate = new TypedDate();

  constructor(
    public text: string,
    public selected: [start: number, end: number],
  ) {}

  type(keys: string) {
    for (const key of keys) this.edit(this.selected[0], key, "insertText");
    return this;
  }

  paste(text: string) {
    return this.edit(this.selected[0], text, "insertFromPaste");
  }

  /** As a phone's keyboard does: the whole word again with every key. */
  compose(word: string) {
    const start = this.selected[0];
    for (let end = 1; end <= word.length; end++) {
      this.edit(start, word.slice(0, end), "insertCompositionText");
      // The browser ends the word when the text is changed under it.
      if (this.text === word.slice(0, end)) {
        this.typedDate.finishWord();
        return this.type(word.slice(end));
      }
    }
    this.typedDate.finishWord();
    return this;
  }

  backspace() {
    return this.edit(this.selected[0] - 1, null, "deleteContentBackward");
  }

  /** As the field does by itself once a part of the date is complete. */
  select(start: number, end: number) {
    this.selected = [start, end];
    return this;
  }

  private edit(start: number, data: string | null, inputType: string) {
    const typed = this.text.slice(0, start) + (data ?? "");
    const shown = typed + this.text.slice(this.selected[1]);
    this.text = this.typedDate.change(shown, typed.length, { data, inputType });
    const cursor = this.text === shown ? typed.length : this.text.length;
    return this.select(cursor, cursor);
  }
}

const DAY: [number, number] = [8, 10];
const MONTH: [number, number] = [5, 7];

describe("TypedDate", () => {
  it("takes a whole date typed while only the day is selected", () => {
    const field = new Field("2027-01-15", DAY).type("2027-02-20");
    expect(field.text).toBe("2027-02-20");
  });

  it("takes it where the field selects the day again after two digits", () => {
    const field = new Field("2027-01-15", DAY).type("20").select(...DAY);
    expect(field.type("27-02-20").text).toBe("2027-02-20");
  });

  it("does not make a date out of the last digits of another way to write it", () => {
    const field = new Field("2027-01-15", DAY).type("02").select(...DAY);
    expect(field.type("202027").text).toBe("02202027");
  });

  it("lets one part of the date be typed", () => {
    expect(new Field("2027-01-15", DAY).type("20").text).toBe("2027-01-20");
    expect(new Field("2027-01-15", MONTH).type("03").text).toBe("2027-03-15");
  });

  it("lets the parts be typed one after the other", () => {
    const field = new Field("2027-01-15", MONTH).type("03").select(...DAY);
    expect(field.type("09").text).toBe("2027-03-09");
  });

  it("lets the day be typed again after a whole date", () => {
    const field = new Field("", [0, 0]).type("2027-02-20").select(...DAY);
    expect(field.type("21").text).toBe("2027-02-21");
  });

  it("follows a phone's keyboard that sends the word again with every key", () => {
    expect(new Field("2027-01-15", DAY).compose("20").text).toBe("2027-01-20");
    expect(new Field("2027-01-15", DAY).compose("2027-02-20").text).toBe(
      "2027-02-20",
    );
  });

  it("takes a pasted date without the spaces around it", () => {
    const field = new Field("2027-01-15", DAY).paste(" 2027-02-20 ");
    expect(field.text).toBe("2027-02-20");
  });

  it("leaves a date alone that is deleted and typed again", () => {
    const field = new Field("2027-01-15", DAY).type("20").backspace();
    expect(field.text).toBe("2027-01-2");
    expect(field.type("1").text).toBe("2027-01-21");
  });
});
