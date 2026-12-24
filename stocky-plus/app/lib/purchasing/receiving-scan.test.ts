import { describe, expect, it } from "vitest";
import { fillExpected } from "./receiving-scan";

const line = (lineItemId: string, openQty: number) => ({
  lineItemId,
  name: lineItemId,
  sku: null,
  barcode: null,
  openQty,
});

describe("fillExpected", () => {
  it("fills what is still expected and keeps a count that was typed or scanned", () => {
    const counts = { counted: "3", zero: "0", cleared: "" };
    const lines = [
      line("counted", 10),
      line("zero", 5),
      line("cleared", 4),
      line("untouched", 7),
      line("complete", 0),
    ];

    expect(fillExpected(counts, lines)).toEqual({
      counted: "3",
      zero: "0",
      cleared: "4",
      untouched: "7",
    });
  });
});
