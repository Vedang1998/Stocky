import { describe, expect, it } from "vitest";
import {
  columnIndexes,
  parseCsvRecords,
  PRODUCT_COLUMN_NAMES,
  readCsvRecords,
  readProductRef,
  readProductRows,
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

  it("reads a file separated by semicolons or tabs, as spreadsheets in some countries save it", () => {
    expect(readCsvRecords('SKU;"Name, long";Cost\n"A;1";Tee, blue;12,50\n')).toEqual([
      ["SKU", "Name, long", "Cost"],
      ["A;1", "Tee, blue", "12,50"],
    ]);
    expect(readCsvRecords("SKU\tCost\nA\t2\n")).toEqual([["SKU", "Cost"], ["A", "2"]]);
    // A comma in the header decides it, whatever later rows hold.
    expect(readCsvRecords("SKU,Notes\nA,x;y;z\n")).toEqual([["SKU", "Notes"], ["A", "x;y;z"]]);
    expect(readCsvRecords("SKU\nA;1\n")).toEqual([["SKU"], ["A;1"]]);
  });

  it("refuses a file saved in an older encoding instead of importing broken letters", () => {
    // "Café" as Windows-1252 writes it.
    const bytes = new Uint8Array([...new TextEncoder().encode("SKU,Notes\nA,Caf"), 0xe9]);
    expect(() => readCsvRecords(new TextDecoder().decode(bytes))).toThrow(
      "Some letters in the file can't be read. Save it as CSV UTF-8 and try again.",
    );
    expect(readCsvRecords("SKU,Notes\nA,Café")).toEqual([["SKU", "Notes"], ["A", "Café"]]);
  });

  it("does not take a Variant column of sizes for the product when there is a SKU", () => {
    const read = (csv: string) =>
      readProductRows(readCsvRecords(csv), PRODUCT_COLUMN_NAMES, () => ({}));
    expect(read("SKU,Variant\nW-1,10\nW-2,Blue\n")).toMatchObject({
      rows: [
        { line: 2, variantGid: null, sku: "W-1" },
        { line: 3, variantGid: null, sku: "W-2" },
      ],
      problems: [],
    });
    const gid = "gid://shopify/ProductVariant/201";
    expect(read("SKU,Variant ID\nW-1,201\n").rows).toMatchObject([{ variantGid: gid }]);
    expect(read("SKU,Variant,Variant ID\nW-1,Blue,201\n").rows).toMatchObject([
      { variantGid: gid },
    ]);
    expect(read("Variant\n201\n").rows).toMatchObject([{ variantGid: gid }]);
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
