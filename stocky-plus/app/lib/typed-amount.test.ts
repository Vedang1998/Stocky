import { describe, expect, it } from "vitest";
import { TypedAmount, meantAmount } from "./typed-amount";

describe("meantAmount", () => {
  it.each([
    ["12,50", "12.50"],
    ["12,5", "12.5"],
    [",5", "0.5"],
    ["0,125", "0.125"],
    ["3,1250", "3.1250"],
    ["1.234,56", "1234.56"],
    ["1.234,5", "1234.5"],
    ["1 234,50", "1234.50"],
    ["1'234,50", "1234.50"],
    ["€ 12,50", "12.50"],
    ["12,50 kr", "12.50"],
    ["1,234.56", "1234.56"],
    ["1,234,567.8", "1234567.8"],
  ])("reads %s as %s", (typed, meant) => {
    expect(meantAmount(typed)).toBe(meant);
  });

  it.each([
    "",
    "12",
    "12.50",
    "1,234",
    "1.234",
    "1,234,567",
    "12,",
    "1,2,3",
    "12,34.5",
    "-1,5",
    "1e3",
  ])("leaves %s to the browser", (typed) => {
    expect(meantAmount(typed)).toBeNull();
  });
});

/** A number field that keeps the browser's own decimal sign and drops the other. */
function browserField(decimalSign: "." | ",") {
  let value = "";
  const field = () => ({ value, validity: { badInput: false } });
  const amount = new TypedAmount();
  const insert = (data: string, inputType: string) => {
    amount.change(field(), inputType, data);
    const kept = [...data].filter((c) => /\d/.test(c) || c === decimalSign);
    value += kept.join("").replace(",", ".");
  };
  return {
    type: (text: string) => [...text].forEach((c) => insert(c, "insertText")),
    paste: (text: string) => insert(text, "insertFromPaste"),
    backspace: () => {
      amount.change(field(), "deleteContentBackward", null);
      value = value.slice(0, -1);
    },
    clear: () => {
      amount.change(field(), "deleteContentBackward", null);
      value = "";
    },
    value: () => value,
    correction: () => amount.correction(field()),
  };
}

describe("TypedAmount", () => {
  it("corrects a decimal comma that a browser in English dropped", () => {
    const field = browserField(".");
    field.type("12,50");
    expect(field.value()).toBe("1250");
    expect(field.correction()).toBe("12.50");
  });

  it("corrects a pasted amount", () => {
    const field = browserField(".");
    field.paste("1.234,56");
    expect(field.correction()).toBe("1234.56");
  });

  it("leaves a browser that reads the comma itself alone", () => {
    const field = browserField(",");
    field.type("12,50");
    expect(field.value()).toBe("12.50");
    expect(field.correction()).toBeNull();
  });

  it("follows a backspace after the dropped comma", () => {
    const field = browserField(".");
    field.type("12,5");
    field.backspace();
    field.type("75");
    expect(field.correction()).toBe("12.75");
  });

  it("starts anew when a stored amount is typed over", () => {
    const amount = new TypedAmount();
    const at = (value: string) => ({ value, validity: { badInput: false } });
    amount.change(at("500"), "insertText", "9"); // all of it was selected
    amount.change(at("9"), "insertText", ",");
    amount.change(at("9"), "insertText", "5");
    expect(amount.correction(at("95"))).toBe("9.5");
  });

  it("does not bring back an amount that was cleared", () => {
    const field = browserField(".");
    field.type("12,50");
    field.clear();
    expect(field.value()).toBe("");
    expect(field.correction()).toBeNull();
  });

  it("reads an amount the browser shows but cannot read", () => {
    const amount = new TypedAmount();
    const unread = { value: "", validity: { badInput: true } };
    amount.change(
      { value: "", validity: { badInput: false } },
      "insertText",
      "7",
    );
    amount.change(
      { value: "7", validity: { badInput: false } },
      "insertText",
      ",",
    );
    amount.change(unread, "insertText", "5");
    expect(amount.correction(unread)).toBe("7.5");
  });

  it("keeps out of a value changed by something else", () => {
    const amount = new TypedAmount();
    amount.change(
      { value: "12", validity: { badInput: false } },
      "insertText",
      ",",
    );
    expect(
      amount.correction({ value: "40", validity: { badInput: false } }),
    ).toBeNull();
  });
});
