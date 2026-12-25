/**
 * Stocky exports the way merchants really send them: unpacked and zipped
 * again, opened in a spreadsheet and saved with its own separators, capitals,
 * prices and dates, or edited by hand. Each either reads like the original or
 * says in plain words what is wrong. All values are made up.
 */
import { describe, expect, it } from "vitest";
import {
  LOCATION_LEVEL_COLUMNS,
  PURCHASE_ORDER_ITEM_COLUMNS,
  STOCKY_MANIFEST,
  stockyCsv,
  stockyZip,
  SUPPLIER_COLUMNS,
  SUPPLIER_PRODUCT_COLUMNS,
  VARIANT_COLUMNS,
} from "../../test-utils/stocky-export";
import { readStockyExport } from "./stocky-export.server";

type Files = Record<string, string | Buffer>;

const VARIANT = "45678901234567";
const supplier = { "Supplier ID": "11", Name: "Café Zoë", Hidden: "true", Country: "Canada" };
const supplierProduct = {
  "Supplier ID": "11",
  "Variant Shopify ID": VARIANT,
  "Base cost price": "4.5",
  "Minimum order": "12",
};
const order = {
  "Purchase order ID": "1",
  "Purchase order number": "1001",
  "Purchase order archived": "false",
  "Supplier ID": "11",
  "Purchase order date": "2026-05-01",
  "Ordered at": "2026-05-01T09:00:00Z",
  "Variant Shopify ID": VARIANT,
  "Quantity ordered": "10",
  "Expected quantity": "10",
  Status: "not delivered",
  "Cost price locked": "4.5",
};
const orders = (...rows: Array<Record<string, string>>) => ({
  "purchase_order_items.csv": stockyCsv(PURCHASE_ORDER_ITEM_COLUMNS, rows),
});
const products = (...rows: Array<Record<string, string>>) => ({
  "supplier_variant_costs.csv": stockyCsv(SUPPLIER_PRODUCT_COLUMNS, rows),
});
const suppliers = (...rows: Array<Record<string, string>>) => ({
  "suppliers.csv": stockyCsv(SUPPLIER_COLUMNS, rows),
});

const CSVS: Record<string, string> = {
  ...suppliers(supplier),
  ...products(supplierProduct),
  "product_variants.csv": stockyCsv(VARIANT_COLUMNS, [
    { "Variant Shopify ID": VARIANT, "Minimum stock": "5", "Average cost": "9.33" },
  ]),
  "min_max_available.csv": stockyCsv(LOCATION_LEVEL_COLUMNS, [
    { "Location Shopify ID": "501", "Variant Shopify ID": VARIANT, "Maximum stock": "10" },
  ]),
  ...orders(order),
};
const files = (changed: Files = {}): Files => ({ "manifest.json": STOCKY_MANIFEST, ...CSVS, ...changed });
const read = (changed: Files = {}) => readStockyExport(stockyZip(files(changed)));
const everyCsv = (change: (csv: string) => string | Buffer): Files =>
  Object.fromEntries(Object.entries(CSVS).map(([name, csv]) => [name, change(csv)]));
const inFolder = (folder: string, content = files()): Files =>
  Object.fromEntries(Object.entries(content).map(([name, file]) => [`${folder}${name}`, file]));
const messages = (changed: Files) => read(changed).problems.map(({ line, message }) => `${line}: ${message}`);

const original = read();

describe("a Stocky export zipped again", () => {
  it.each([
    ["on a Mac, in a folder with hidden copies", { ...inFolder("My export/"), ...inFolder("__MACOSX/My export/._") }],
    ["on Windows, with backslashes", inFolder("My export\\")],
  ])("reads the same %s", (_, content) => {
    expect(readStockyExport(stockyZip(content))).toEqual(original);
  });

  it("refuses two exports in one file rather than mixing them", () => {
    expect(() => readStockyExport(stockyZip({ ...inFolder("May/"), ...inFolder("June/") }))).toThrow(
      "The archive holds more than one export. Upload one at a time.",
    );
  });

  it("says that a download cut short can be the reason", () => {
    expect(() => readStockyExport(stockyZip(files()).subarray(0, 900))).toThrow(
      "The file is not a ZIP archive this app can read. If its download was cut short, download it again.",
    );
  });
});

describe("a Stocky export saved from a spreadsheet", () => {
  it.each<[string, (csv: string) => string]>([
    ["semicolons between the columns", (csv) => csv.replace(/,/g, ";")],
    ["tabs between the columns", (csv) => csv.replace(/,/g, "\t")],
    ["a byte-order mark and Windows line ends", (csv) => `\uFEFF${csv.replace(/\n/g, "\r\n")}`],
    ["column names in another case", (csv) => csv.replace(/^[^\n]*/, (header) => header.toUpperCase())],
    ["true and false in capitals", (csv) => csv.replace("true", "TRUE").replace("false", "FALSE")],
    [
      "the columns in another order and one added",
      (csv) =>
        csv
          .trim()
          .split("\n")
          .map((line, i) => [i === 0 ? "My notes" : "check", ...line.split(",").reverse()].join(","))
          .join("\n"),
    ],
    [
      "blank rows",
      (csv) => `${csv}\n${",".repeat(csv.split("\n")[0]!.split(",").length - 1)}\n\n`,
    ],
  ])("reads the same with %s", (_, change) => {
    expect(read(everyCsv(change))).toEqual(original);
  });

  it.each<[string, (csv: string) => Buffer]>([
    ["Windows-1252", (csv) => Buffer.from(csv, "latin1")],
    ["UTF-16", (csv) => Buffer.from(`\uFEFF${csv}`, "utf16le")],
  ])("refuses names it would garble, in %s", (_, change) => {
    expect(() => read(everyCsv(change))).toThrow(
      "Some letters in suppliers.csv can't be read. Upload the export as Stocky sent it, or save the file as CSV UTF-8.",
    );
  });

  it("refuses a file whose Shopify IDs were shortened, instead of leaving its rows out", () => {
    const short = (name: string) => ({ [name]: CSVS[name]!.replace(VARIANT, "4.56789E+13") });
    expect(() => read(short("product_variants.csv"))).toThrow(
      "product_variants.csv was saved from a spreadsheet that shortened its Shopify IDs (line 2 says 4.56789E+13), so ProPo can't tell what they stand for. Upload the export as Stocky sent it.",
    );
    // Purchase orders are history: the rest is still read, and this is listed.
    const data = read(short("purchase_order_items.csv"));
    expect(data.suppliers).toHaveLength(1);
    expect(data.purchaseOrders).toEqual([]);
    expect(data.problems.map((problem) => problem.message)).toEqual([
      expect.stringMatching(/^No purchase orders were read\. purchase_order_items\.csv was saved from a spreadsheet/),
    ]);
  });

  it.each([
    ["$4.50", ",", "4.5"],
    ["4,50 €", ",", "4.5"],
    ["1,234.50", ",", "1234.5"],
    ["1.234,50", ";", "1234.5"],
    ["4,5", ";", "4.5"],
    ["4.125", ",", "4.125"],
    // Read two ways, so left empty and listed.
    ["1,234", ",", null],
    ["1.234", ";", null],
    ["4.50 USD", ",", null],
    ["(4.50)", ",", null],
    ["4.125", "\t", "4.125"],
  ])("reads the price %s in a file with '%s' between its columns", (price, separator, cost) => {
    const csv = stockyCsv(SUPPLIER_PRODUCT_COLUMNS, [{ ...supplierProduct, "Base cost price": "PRICE" }])
      .replace(/,/g, separator)
      .replace("PRICE", `"${price}"`);
    const data = read({ "supplier_variant_costs.csv": csv });
    expect(data.supplierProducts[0]!.cost?.toFixed() ?? null).toBe(cost);
    expect(data.problems.map((problem) => problem.message)).toEqual(
      cost === null ? [`Base cost price "${price}" is not a cost this app can store.`] : [],
    );
  });

  it.each([
    ["1,000", ",", 1000],
    ["1.000", ";", 1000],
    ["12.0", ",", 12],
    ["12,0", ";", 12],
    ["1,5", ";", null],
    ["1,000", "\t", 1000],
    // Nothing else in the file says what the point stands for.
    ["1.000", "\t", null],
  ])("reads the quantity %s in a file with '%s' between its columns", (quantity, separator, moq) => {
    const csv = stockyCsv(SUPPLIER_PRODUCT_COLUMNS, [{ ...supplierProduct, "Minimum order": "MOQ" }])
      .replace(/,/g, separator)
      .replace("MOQ", `"${quantity}"`);
    const data = read({ "supplier_variant_costs.csv": csv });
    expect(data.supplierProducts[0]!.moq).toBe(moq);
    expect(data.problems).toHaveLength(moq === null ? 1 : 0);
  });

  it("reads points as thousands in a file with tabs whose prices use commas", () => {
    const csv = products({ ...supplierProduct, "Base cost price": "COST", "Minimum order": "1.000" })[
      "supplier_variant_costs.csv"
    ].replace(/,/g, "\t");
    const [product] = read({ "supplier_variant_costs.csv": csv.replace("COST", "4,50") }).supplierProducts;
    expect([product!.moq, product!.cost!.toFixed()]).toEqual([1000, "4.5"]);
  });

  it("knows TRUE and FALSE in the spreadsheet's language, so an archived order does not come in as open", () => {
    for (const word of ["TRUE", "WAHR", "VRAI", "VERDADERO"]) {
      const data = read(orders({ ...order, "Purchase order archived": word }));
      expect(data.purchaseOrders[0]!.archived).toBe(true);
      expect(data.problems).toEqual([]);
    }
    const changed = orders({ ...order, "Purchase order archived": "FALSCH" });
    expect(read(changed).purchaseOrders[0]!.archived).toBe(false);
    expect(messages(changed)).toEqual([]);
  });

  it("leaves out and lists product codes a spreadsheet shortened", () => {
    const changed = {
      ...products({ ...supplierProduct, "Supplier code": "1.23E+11" }),
      ...orders({ ...order, "Variant supplier code": "1.23E+11", "Variant SKU": "1E10" }),
    };
    expect(read(changed).supplierProducts[0]!.supplierCode).toBeNull();
    expect(read(changed).purchaseOrders[0]!.lines[0]).toMatchObject({ supplierCode: null, sku: "1E10" });
    expect(messages(changed)).toEqual([
      '2: Supplier code "1.23E+11" was shortened by a spreadsheet, so it was left empty.',
      '2: Variant supplier code "1.23E+11" was shortened by a spreadsheet, so it was left empty.',
    ]);
  });

  it("leaves out a date that can be read two ways, and says what that does to the order", () => {
    const changed = orders({ ...order, "Purchase order date": "5/1/2026", "Ordered at": "5/1/2026 9:00" });
    expect(read(changed).purchaseOrders).toMatchObject([{ number: "1001", orderedAt: null, issuedOn: null }]);
    expect(messages(changed)).toEqual([
      '2: Ordered at "5/1/2026 9:00" is not a date and time as Stocky writes them, so it was left empty.',
      "2: Purchase order 1001 lost its order date. If none of it has arrived it is added as a draft, which does not count as incoming stock.",
      '2: Purchase order date "5/1/2026" is not a date written like 2026-05-31, so it was left empty.',
    ]);
  });
});

describe("a Stocky export edited by hand", () => {
  it("names every column that is missing", () => {
    const without = SUPPLIER_COLUMNS.filter((column) => column !== "Phone" && column !== "Website");
    expect(() => read({ "suppliers.csv": stockyCsv(without, [supplier]) })).toThrow(
      'suppliers.csv has no "Phone", "Website" columns. Upload the export as Stocky sent it.',
    );
  });

  it("leaves out a line whose values slipped under other columns", () => {
    const slipped = suppliers(supplier, { ...supplier, "Supplier ID": "12", Name: "NAME", "Updated at": "2026-05-01" });
    const changed = { "suppliers.csv": slipped["suppliers.csv"].replace("NAME", "Euro Goods, Ltd") };
    expect(read(changed).suppliers.map(({ name }) => name)).toEqual(["Café Zoë"]);
    expect(messages(changed)).toEqual([
      "3: This line has more values than the file has columns, so it was left out.",
    ]);
  });

  it("says when a stray quote mark ran several suppliers together", () => {
    const three = suppliers(
      { "Supplier ID": "12", Name: "First" },
      { "Supplier ID": "13", Name: "Second" },
      { "Supplier ID": "14", Name: "Third" },
    )["suppliers.csv"];
    const changed = {
      ...products(),
      ...orders(),
      "suppliers.csv": three.replace("First", '"First').replace("Second", 'Second"'),
    };
    expect(read(changed).suppliers.map(({ name }) => name)).toEqual(["Third"]);
    expect(messages(changed)).toEqual([expect.stringMatching(/^2: The supplier's name runs over several lines/)]);
  });

  it("lists a supplier ID or a supplier's product that comes twice", () => {
    const changed = {
      ...suppliers(supplier, { "Supplier ID": "11", Name: "Copy" }),
      ...products(supplierProduct, { ...supplierProduct, "Minimum order": "6" }),
    };
    expect(read(changed).suppliers.map(({ name }) => name)).toEqual(["Café Zoë"]);
    expect(messages(changed)).toEqual([
      "3: Copy: supplier ID 11 is already on a line above, so this line was left out.",
      "3: Supplier 11 has this product on a line above too. This line's terms are used.",
    ]);
  });

  it("says when it cannot tell whether a supplier is hidden", () => {
    expect(messages(suppliers({ ...supplier, Hidden: "maybe" }))).toEqual([
      '2: Hidden "maybe" is neither true nor false. It was read as false.',
    ]);
  });
});

describe("purchase orders in a Stocky export", () => {
  it("lists an order that leaves nothing to bring over", () => {
    const changed = orders({ ...order, "Quantity ordered": "0" });
    expect(read(changed).purchaseOrders).toEqual([]);
    expect(messages(changed)).toEqual([
      "2: Purchase order 1001 was left out because it has no line with units ordered that this app can read.",
    ]);
  });

  it("reads delivered units written with a thousands sign", () => {
    const changed = orders({ ...order, "Quantity ordered": "2000", "Expected quantity": "2000", "Quantity delivered": "1,000" });
    expect(messages(changed)).toEqual([expect.stringContaining("Stocky says 1000 of 2000 units arrived")]);
  });

  it("points out a line Stocky calls not delivered although units arrived", () => {
    const changed = orders({ ...order, "Quantity delivered": "4" }, { ...order, "Quantity delivered": "0" });
    expect(read(changed).purchaseOrders[0]!.lines.map((line) => line.receivedQty)).toEqual([0, 0]);
    expect(messages(changed)).toEqual([
      "2: Purchase order 1001: Stocky says 4 of 10 units arrived on a line it calls not delivered. All 10 came in as still to come, so check this order.",
    ]);
  });
});
