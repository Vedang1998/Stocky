import { describe, expect, it } from "vitest";
import {
  columnIndexes,
  parseCsvRecords,
  PRODUCT_COLUMN_NAMES,
  readCsvRecords,
  readProductRef,
} from "./purchasing/csv-import.server";

describe("purchasing CSV imports", () => {
  it("reads quoted fields, doubled quotes, CRLF and a byte-order mark", () => {
    expect(parseCsvRecords('\uFEFFSKU,Name\r\n"A,1","say ""hi"""\r\nB,\n')).toEqual([
      ["SKU", "Name"],
      ["A,1", 'say "hi"'],
      ["B", ""],
    ]);
  });

  it("refuses an unclosed quote and a file that is not text CSV", () => {
    expect(() => parseCsvRecords('SKU\n"A')).toThrow("quoted value that never ends");
    expect(() => readCsvRecords("S\u0000K\u0000U")).toThrow("not plain-text CSV");
  });

  it("finds columns by any accepted header name, ignoring case and spacing", () => {
    const names = { ...PRODUCT_COLUMN_NAMES, cost: ["unit cost", "cost"] } as const;
    expect(columnIndexes([" Unit  Cost ", "UPC", "Notes"], names)).toEqual({
      cost: 0,
      barcode: 1,
    });
  });

  it("reads the product a row names, or says what is wrong", () => {
    expect(readProductRef(2, { variant: "201", barcode: null, sku: null })).toEqual({
      line: 2,
      variantGid: "gid://shopify/ProductVariant/201",
      barcode: null,
      sku: null,
    });
    expect(readProductRef(3, { variant: null, barcode: null, sku: "W-1" })).toMatchObject({
      variantGid: null,
      sku: "W-1",
    });
    expect(readProductRef(4, { variant: "blue", barcode: null, sku: null })).toBe(
      'Row 4: "blue" is not a Shopify variant ID.',
    );
    expect(readProductRef(5, { variant: null, barcode: null, sku: null })).toBe(
      "Row 5: give a SKU, barcode or variant ID.",
    );
    expect(readProductRef(6, { variant: null, barcode: null, sku: "x".repeat(256) })).toBe(
      "Row 6: the SKU or barcode is too long.",
    );
  });
});
