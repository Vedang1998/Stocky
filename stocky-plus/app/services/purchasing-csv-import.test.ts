import { describe, expect, it } from "vitest";
import {
  columnIndexes,
  costReader,
  CURRENCY_COLUMN,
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

  it("picks the separator that sets a product column apart, whatever another column is called (R335-2)", () => {
    const header = (csv: string) => readCsvRecords(csv)[0];
    expect(header("SKU;Quantity;Cost (1,5 kg)\nA;1;2\n")).toEqual(["SKU", "Quantity", "Cost (1,5 kg)"]);
    expect(header("Notes, internal\tVariant\nx\t1\n")).toEqual(["Notes, internal", "Variant"]);
    expect(header('"SKU";"Cost, net"\nA;1\n')).toEqual(["SKU", "Cost, net"]);
    expect(header("SKU,Notes;more\nA,x\n")).toEqual(["SKU", "Notes;more"]);
    expect(header("\uFEFFSKU;Size, EU\nA;1\n")).toEqual(["SKU", "Size, EU"]);
    // Without a product column in sight, the comma comes first.
    expect(header("Name,Notes;more\nA,x\n")).toEqual(["Name", "Notes;more"]);
  });

  /** Each cost in the file as it is read, or the problem with it. */
  function costsOf(separator: string, texts: string[]) {
    const csv = [["SKU", "Cost"], ...texts.map((text) => ["A", `"${text}"`])]
      .map((record) => record.join(separator))
      .join("\n");
    const read = costReader(csv, readCsvRecords(csv), ["cost"], 99_999, "not a cost.");
    return texts.map((text, index) => read(index + 2, text).toString());
  }

  it("reads costs with a decimal point or a decimal comma (R335-5, R407-3)", () => {
    const texts = ["12.50", "12,50", "12,5", "0,1234", "0,125", "1234,567", "7", "0.125"];
    expect(costsOf(",", texts)).toEqual(["12.5", "12.5", "12.5", "0.1234", "0.125", "1234.567", "7", "0.125"]);
    for (const text of ["1.234,50", "1,234.50", "1,2,3", ",50", "12,", "12,34567", "-1,50", "100000"]) {
      expect(costsOf(",", [text])).toEqual(["Row 2: not a cost."]);
    }
  });

  it("refuses a cost whose sign may separate thousands, and says how to write it (R407-1)", () => {
    const refusal = "Row 2: the cost 1.500 can be read as 1.500 or as 1500. Write 1.5000 or 1500.";
    expect(costsOf(",", ["1,500"])).toEqual([refusal.replace("cost 1.500", "cost 1,500")]);
    // A point is the decimal sign, unless the file writes decimals with a comma.
    expect(costsOf(",", ["1.500", "12.50"])).toEqual(["1.5", "12.5"]);
    expect(costsOf("\t", ["1.500", "12,50"])).toEqual([refusal, "12.5"]);
    expect(costsOf(";", ["1.500", "300"])).toEqual([refusal, "300"]);
    expect(costsOf(";", ["1.5000", "1500", "12.50"])).toEqual(["1.5", "1500", "12.5"]);
  });

  it("looks for decimal commas in every cost column", () => {
    const csv = 'SKU,Cost,Unit cost\nA,12.50,\nB,,"1,234"\nC,1.500,\n';
    const read = costReader(csv, readCsvRecords(csv), ["unit cost", "cost"], 99_999, "not a cost.");
    expect(read(3, "1,234")).toContain("can be read as 1.234 or as 1234");
    expect(read(4, "1.500")).toContain("can be read as 1.500 or as 1500");
    expect(read(2, "12.50").toString()).toBe("12.5");
  });

  it("refuses a cost that a comma without quote marks cut in two", () => {
    const read = (csv: string, text: string) =>
      costReader(csv, readCsvRecords(csv), ["cost"], 99_999, "not a cost.")(2, text).toString();
    const refusal =
      "Row 2: there are more values than headings. A value with a comma in it, such as 3,50, needs quote marks around it.";
    // The row's last column is blank, so nothing with a value is left over.
    expect(read("SKU,Cost,Notes\nA,3,50,\n", "3")).toBe(refusal);
    expect(read("SKU,Quantity,Cost,,\nA,2,3,50\n", "3")).toBe(refusal);
    expect(read("SKU,Cost,Quantity\nA,3,50\n", "3")).toBe("3");
    expect(read("SKU,Cost,Notes\nA,3.50,2,\n", "3.50")).toBe("3.5");
    expect(read("SKU,Cost\nA,3,,\n", "3")).toBe("3");
    expect(read("SKU;Cost;Quantity\nA;3;50;\n", "3")).toBe("3");
  });

  it("reads the currency column of ProPo's own worksheet download", () => {
    expect(columnIndexes(["SKU", "Price currency", "Supplier cost currency"], CURRENCY_COLUMN)).toEqual({ currency: 2 });
  });

  it("refuses codes a spreadsheet damaged, in whichever language it speaks", () => {
    const problems = (value: string) => {
      const csv = `SKU\tSupplier SKU\nA\t${value}\n`;
      const names = { ...PRODUCT_COLUMN_NAMES, code: ["supplier sku"] } as const;
      return readProductRows(readCsvRecords(csv), names, () => ({})).problems;
    };
    for (const value of ["1.23E+11", "1,23457E+11", "#REF!", "#ERROR!", "#WERT!", "#¿NOMBRE?", "#DIV/0!", "#N/A", "#N/D", "#NV"]) {
      expect(problems(value)).toEqual([expect.stringContaining(`Row 2: ${value} is a number or formula`)]);
    }
    for (const value of ["1E10", "#12", "#A-7", "NV", "#NV-3"]) expect(problems(value)).toEqual([]);
  });

  it("refuses a file saved in an older encoding instead of importing broken letters", () => {
    // "Café" as Windows-1252 writes it.
    const bytes = new Uint8Array([...new TextEncoder().encode("SKU,Notes\nA,Caf"), 0xe9]);
    expect(() => readCsvRecords(new TextDecoder().decode(bytes))).toThrow(
      "Some letters in the file can't be read. Save it as CSV UTF-8 and try again.",
    );
    expect(readCsvRecords("SKU,Notes\nA,Café")).toEqual([["SKU", "Notes"], ["A", "Café"]]);
  });

  it("keeps a quoted note of several lines, but not one that runs into the next row", () => {
    expect(readCsvRecords('SKU,Notes\nA,"one\ntwo"\nB,"three\nfour",\n')).toEqual([
      ["SKU", "Notes"],
      ["A", "one\ntwo"],
      ["B", "three\nfour", ""],
    ]);
    expect(readCsvRecords('SKU,Notes\nA,"24"" wide" shelf\n')[1]).toEqual(["A", '24" wide shelf']);
    expect(() => readCsvRecords('SKU,Name,Cost\nA,x,1\nB,"Mug,5\nC,"Cup,4\n')).toThrow(
      "Row 3: a stray quote mark",
    );
    // Two marks that pair up: row 3 would vanish into row 2.
    expect(() => readCsvRecords('SKU,Name,Cost\nA,"Mug,5\nB,Cup 2",4\n')).toThrow("Row 2: a stray quote mark");
    expect(() => readCsvRecords('SKU,Qty,Name\nA,1,"Mug\nB,2,Cup"\nC,3,Jar\n')).toThrow("Row 2: a stray quote mark");
    expect(readCsvRecords('SKU,Notes,Qty\nA,"one, two\nthree, four",4\nB,"5\n6",7\n')).toHaveLength(3);
    expect(readCsvRecords('SKU,Qty,Notes\nA,4,"call first\nbring keys, cash"\n')).toHaveLength(2);
  });

  it("takes the column that is filled when two have the same meaning", () => {
    const read = (csv: string) =>
      readProductRows(readCsvRecords(csv), PRODUCT_COLUMN_NAMES, () => ({}));
    expect(read("UPC,EAN\n1,\n,2\n3,3\n")).toMatchObject({
      rows: [{ barcode: "1" }, { barcode: "2" }, { barcode: "3" }],
      problems: [],
    });
    expect(read("UPC,EAN\n1,2\n").problems).toEqual([
      'Row 2: "UPC" says 1 and "EAN" says 2. Keep only the column to import.',
    ]);
    // Spreadsheets fill every row up to the widest one with empty cells.
    expect(read("UPC\n1,,\n").problems).toEqual([]);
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

  it("takes a Variant column of Shopify IDs for the product beside a SKU column (R335-3)", () => {
    const read = (csv: string) =>
      readProductRows(readCsvRecords(csv), PRODUCT_COLUMN_NAMES, () => ({})).rows;
    const id = "44556677889900";
    const gid = `gid://shopify/ProductVariant/${id}`;
    expect(read(`SKU,Variant\nW-1,${id}\n,${gid}\n`)).toMatchObject([
      { variantGid: gid },
      { variantGid: gid },
    ]);
    // One size among them, or none filled in: the SKU says which product.
    expect(read(`SKU,Variant\nW-1,${id}\nW-2,42\n`)).toMatchObject([
      { variantGid: null, sku: "W-1" },
      { variantGid: null, sku: "W-2" },
    ]);
    expect(read("SKU,Variant\nW-1,\n")).toMatchObject([{ variantGid: null, sku: "W-1" }]);
  });

  it("names the row with a mistyped ID in a Variant column of IDs (R407-2)", () => {
    const read = (csv: string) =>
      readProductRows(readCsvRecords(csv), PRODUCT_COLUMN_NAMES, () => ({}));
    const id = "44556677889900";
    const typed = "4455667788990O";
    // Blank cells do not count, however many there are.
    expect(
      read(`SKU,Variant\nW-1,${id}\n,${typed}\nW-3,${id}\nW-4,\nW-5,\nW-6,\n`),
    ).toMatchObject({
      rows: [{ line: 2 }, { line: 4 }, { line: 5 }, { line: 6 }, { line: 7 }],
      problems: [`Row 3: "${typed}" is not a Shopify variant ID.`],
    });
    // Mostly sizes: the SKU says which product, as before.
    expect(read(`SKU,Variant\nW-1,${id}\nW-2,Blue\nW-3,Red\n`)).toMatchObject({
      rows: [{ variantGid: null }, { variantGid: null }, { variantGid: null }],
      problems: [],
    });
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
