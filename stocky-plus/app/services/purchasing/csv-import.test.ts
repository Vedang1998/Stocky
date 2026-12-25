import { describe, expect, it } from "vitest";
import { csvNumber, toCsv } from "../../lib/csv.server";
import { parseUnitCost, readCsvRecords } from "./csv-import.server";

describe("a file saved for Excel in a comma-decimal region", () => {
  const file = toCsv(
    ["Variant ID", "Quantity", "Unit cost"],
    [["gid://shopify/ProductVariant/1", 12, csvNumber("12.50")]],
    "excel",
  );

  it("is read column by column, with the cost still in its own cell", () => {
    expect(readCsvRecords(file)).toEqual([
      ["Variant ID", "Quantity", "Unit cost"],
      ["gid://shopify/ProductVariant/1", "12", "12,50"],
    ]);
  });

  it("refuses a decimal-comma cost instead of reading it as another number", () => {
    expect(parseUnitCost("12,50", 100_000)).toBeNull();
    expect(parseUnitCost("12.50", 100_000)?.toString()).toBe("12.5");
  });
});
