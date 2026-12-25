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
import { readStockyExport, StockyExportError } from "./stocky-export.server";

const suppliers = stockyCsv(SUPPLIER_COLUMNS, [
  {
    "Supplier ID": "11",
    Name: "Acme Wholesale",
    Hidden: "false",
    Currency: "base",
    "Contact email": "orders@acme.example",
    Country: "CA",
    "Order for days": "30",
  },
  { "Supplier ID": "12", Name: "Euro Goods, Ltd", Hidden: "true", Currency: "eur" },
  { "Supplier ID": "13", Name: "", Hidden: "false" },
]);
const supplierProducts = stockyCsv(SUPPLIER_PRODUCT_COLUMNS, [
  {
    "Supplier ID": "11",
    "Variant Shopify ID": "1001",
    "Supplier code": "AC-1",
    "Base cost price": "4.5",
    "Minimum order": "12.0",
    "Pack size": "6",
  },
  { "Supplier ID": "12", "Variant Shopify ID": "1002", "Base cost price": "9", "Local cost price": "8.25" },
  { "Supplier ID": "11", "Variant Shopify ID": "abc" },
  { "Supplier ID": "99", "Variant Shopify ID": "1003" },
  { "Supplier ID": "11", "Variant Shopify ID": "1004", "Base cost price": "-1", "Pack size": "0" },
]);
const variants = stockyCsv(VARIANT_COLUMNS, [
  {
    "Variant Shopify ID": "1001",
    "Minimum stock": "5",
    "Shelf limit": "40",
    "Lead time": "7.0",
    "Average cost": "9.3333",
  },
  { "Variant Shopify ID": "1002", "Average cost": "0" },
  { "Variant Shopify ID": "1003", "Manual reorder point": "2.5" },
  { "Variant Shopify ID": "1004", "Average cost": "12.5" },
  { "Variant Shopify ID": "1005", "Average cost": "-2" },
]);
const locationLevels = stockyCsv(LOCATION_LEVEL_COLUMNS, [
  { "Location Shopify ID": "501", "Variant Shopify ID": "1001", "Minimum stock": "2", "Maximum stock": "10" },
]);

const order101 = {
  "Purchase order ID": "101",
  "Purchase order number": "1001",
  "Supplier ID": "11",
  "Supplier name": "Acme Wholesale",
  "Purchase order date": "2026-04-30",
  "Ordered at": "2026-05-01T09:00:00-04:00",
  "Expected on": "2026-05-10",
  Shipping: "12.5",
  Adjustments: "-2",
  "Receive location Shopify ID": "501",
  "Purchase order comment": "Spring restock",
};
const purchaseOrders = stockyCsv(PURCHASE_ORDER_ITEM_COLUMNS, [
  {
    ...order101,
    "Variant Shopify ID": "1001",
    "Product title": "Canvas Tote",
    "Variant SKU": "TOTE-1",
    "Variant supplier code": "AC-1",
    "Quantity ordered": "10",
    "Expected quantity": "10",
    Status: "delivered",
    "Received at": "2026-05-08T10:00:00-04:00",
    "Cost price locked": "4.5",
  },
  {
    ...order101,
    "Variant Shopify ID": "1002",
    "Quantity ordered": "5.0",
    "Expected quantity": "3",
    Status: "delivered",
    "Received at": "2026-05-09T10:00:00-04:00",
    "Cost price locked": "9",
  },
  {
    "Purchase order ID": "102",
    "Purchase order number": "1002",
    "Purchase order override number": "SPRING 2",
    "Vendor name": "Shoreline Goods",
    "Ordered at": "2026-06-01T09:00:00Z",
    "Variant Shopify ID": "1001",
    "Quantity ordered": "4",
    Status: "not delivered",
  },
  {
    "Purchase order ID": "103",
    "Purchase order number": "1003",
    "Purchase order deleted at": "2026-06-02T09:00:00Z",
    "Vendor name": "Shoreline Goods",
    "Variant Shopify ID": "1001",
    "Quantity ordered": "4",
    Status: "not delivered",
  },
  {
    "Purchase order ID": "104",
    "Purchase order number": "1004",
    "Vendor name": "Shoreline Goods",
    "Variant Shopify ID": "1003",
    "Quantity ordered": "0",
    Status: "not delivered",
  },
  {
    "Purchase order ID": "105",
    "Purchase order number": "1005",
    "Supplier ID": "12",
    "Ordered at": "2026-06-03T09:00:00Z",
    "Shipping local": "3",
    "Variant Shopify ID": "1002",
    "Quantity ordered": "6",
    Status: "rejected",
    "Cost price locked": "8.25",
  },
]);

function exportZip(overrides: Record<string, string | null> = {}): Buffer {
  const files: Record<string, string> = {
    "manifest.json": STOCKY_MANIFEST,
    "suppliers.csv": suppliers,
    "supplier_variant_costs.csv": supplierProducts,
    "product_variants.csv": variants,
    "min_max_available.csv": locationLevels,
    "purchase_order_items.csv": purchaseOrders,
  };
  for (const [name, content] of Object.entries(overrides)) {
    if (content === null) delete files[name];
    else files[name] = content;
  }
  return stockyZip(files);
}

describe("readStockyExport", () => {
  it("reads suppliers, supplier products, levels and average costs", () => {
    const data = readStockyExport(exportZip());

    expect(data.generatedAt).toBe("2026-09-01T10:00:00-04:00");
    expect(data.suppliers.map((s) => [s.stockyId, s.name, s.hidden, s.currency])).toEqual([
      ["11", "Acme Wholesale", false, null],
      ["12", "Euro Goods, Ltd", true, "EUR"],
    ]);
    expect(data.suppliers[0]).toMatchObject({
      contactEmail: "orders@acme.example",
      country: "CA",
      orderForDays: 30,
    });
    expect(
      data.supplierProducts.map((p) => [p.supplierStockyId, p.variantGid, p.supplierCode, p.cost?.toFixed(), p.moq, p.packSize]),
    ).toEqual([
      ["11", "gid://shopify/ProductVariant/1001", "AC-1", "4.5", 12, 6],
      // A supplier in its own currency is priced in that currency.
      ["12", "gid://shopify/ProductVariant/1002", null, "8.25", null, null],
      ["11", "gid://shopify/ProductVariant/1004", null, undefined, null, null],
    ]);
    expect(data.variantLevels).toEqual([
      {
        variantGid: "gid://shopify/ProductVariant/1001",
        changes: { minimumQuantity: 5, shelfLimitQuantity: 40, leadTimeDays: 7 },
      },
    ]);
    expect(data.locationLevels).toEqual([
      {
        locationGid: "gid://shopify/Location/501",
        variantGid: "gid://shopify/ProductVariant/1001",
        changes: { minimumQuantity: 2, shelfLimitQuantity: 10 },
      },
    ]);
    // A blank or zero average means Stocky has no cost for the variant.
    expect(data.averageCosts.map((a) => [a.variantGid, a.cost.toFixed()])).toEqual([
      ["gid://shopify/ProductVariant/1001", "9.3333"],
      ["gid://shopify/ProductVariant/1004", "12.5"],
    ]);
  });

  it("rounds an average with many decimals to the six ProPo keeps (R260-2)", () => {
    const read = (average: string) =>
      readStockyExport(
        exportZip({
          "product_variants.csv": stockyCsv(VARIANT_COLUMNS, [
            { "Variant Shopify ID": "1001", "Average cost": average },
          ]),
        }),
      );

    expect(read("9.333333333333").averageCosts[0]!.cost.toFixed()).toBe("9.333333");
    expect(read("12.4567895").averageCosts[0]!.cost.toFixed()).toBe("12.45679");
    expect(read("0.00000001").averageCosts).toEqual([]);
    const tooHigh = read("1000000.123456");
    expect(tooHigh.averageCosts).toEqual([]);
    expect(tooHigh.problems.filter((p) => p.file === "product_variants.csv").at(-1)!.message).toMatch(/^Average cost "1000000\.1234\d*" is not a cost/);
  });

  it("reads the rest of an export that has no average cost column (R260-4)", () => {
    const data = readStockyExport(
      exportZip({
        "product_variants.csv": stockyCsv(
          VARIANT_COLUMNS.filter((column) => column !== "Average cost"),
          [{ "Variant Shopify ID": "1001", "Minimum stock": "5" }],
        ),
      }),
    );
    expect(data.averageCosts).toEqual([]);
    expect(data.variantLevels).toHaveLength(1);
  });

  it("lists every value it cannot read, with its file and line, and leaves it out", () => {
    const { problems } = readStockyExport(exportZip());

    expect(problems).toEqual([
      { file: "suppliers.csv", line: 4, message: "The supplier has no ID or no name." },
      { file: "supplier_variant_costs.csv", line: 4, message: 'Variant Shopify ID "abc" is not a Shopify ID.' },
      { file: "supplier_variant_costs.csv", line: 5, message: "Supplier 99 is not in suppliers.csv." },
      {
        file: "supplier_variant_costs.csv",
        line: 6,
        message: 'Base cost price "-1" is not a cost this app can store.',
      },
      {
        file: "supplier_variant_costs.csv",
        line: 6,
        message: 'Pack size "0" is not a whole number from 1 to 1000000.',
      },
      {
        file: "product_variants.csv",
        line: 4,
        message: 'Manual reorder point "2.5" is not a whole number from 0 to 1000000.',
      },
      { file: "product_variants.csv", line: 6, message: 'Average cost "-2" is not a cost this app can store.' },
      {
        file: "purchase_order_items.csv",
        line: 6,
        message: "Purchase order 1004 was left out because it has no line with units ordered that this app can read.",
      },
    ]);
  });

  it("reads purchase orders, one per Stocky order, leaving out deleted and empty ones", () => {
    const data = readStockyExport(exportZip());

    expect(data.deletedPurchaseOrders).toBe(1);
    expect(data.purchaseOrders.map((o) => [o.stockyId, o.number, o.supplierStockyId, o.vendorName])).toEqual([
      ["101", "1001", "11", null],
      // The number the merchant typed over Stocky's wins.
      ["102", "SPRING 2", null, "Shoreline Goods"],
      ["105", "1005", "12", null],
    ]);
    const [first, second, third] = data.purchaseOrders;
    expect(first).toMatchObject({
      orderedAt: new Date("2026-05-01T13:00:00Z"),
      issuedOn: "2026-04-30",
      expectedOn: "2026-05-10",
      notes: "Spring restock",
      receiveLocationGid: "gid://shopify/Location/501",
    });
    expect([first!.shipping?.toFixed(), first!.adjustments?.toFixed()]).toEqual(["12.5", "-2"]);
    expect(
      first!.lines.map((l) => [l.variantGid, l.orderedQty, l.receivedQty, l.cancelledQty, l.unitCost?.toFixed(), l.sku, l.supplierCode]),
    ).toEqual([
      ["gid://shopify/ProductVariant/1001", 10, 10, 0, "4.5", "TOTE-1", "AC-1"],
      // Delivered short: the units not expected any more are cancelled.
      ["gid://shopify/ProductVariant/1002", 5, 3, 2, "9", null, null],
    ]);
    expect(second!.lines.map((l) => [l.receivedQty, l.cancelledQty, l.unitCost])).toEqual([[0, 0, null]]);
    // A supplier in its own currency carries its local amounts.
    expect(third!.shipping?.toFixed()).toBe("3");
    expect(third!.lines.map((l) => [l.status, l.receivedQty, l.cancelledQty])).toEqual([["rejected", 0, 6]]);
  });

  it("leaves out purchase order rows it cannot read, and says why", () => {
    const { purchaseOrders, problems } = readStockyExport(
      exportZip({
        "purchase_order_items.csv": stockyCsv(PURCHASE_ORDER_ITEM_COLUMNS, [
          { "Purchase order ID": "201", "Purchase order number": "2001", "Supplier ID": "99", Status: "delivered" },
          {
            "Purchase order ID": "202",
            "Purchase order number": "2002",
            "Vendor name": "Shoreline Goods",
            "Variant Shopify ID": "1001",
            "Quantity ordered": "1",
            Status: "lost",
          },
          { "Purchase order ID": "", "Purchase order number": "2003" },
        ]),
      }),
    );

    expect(purchaseOrders).toEqual([]);
    expect(problems.filter((p) => p.file === "purchase_order_items.csv")).toEqual([
      { file: "purchase_order_items.csv", line: 2, message: "Supplier 99 is not in suppliers.csv." },
      {
        file: "purchase_order_items.csv",
        line: 3,
        message: 'Purchase order 2002: a line was left out because this app does not know its status "lost".',
      },
      { file: "purchase_order_items.csv", line: 4, message: 'Purchase order ID "" is not one this app can read.' },
      {
        file: "purchase_order_items.csv",
        line: 3,
        message: "Purchase order 2002 was left out because it has no line with units ordered that this app can read.",
      },
    ]);
  });

  it("reads an export without the purchase orders file", () => {
    const data = readStockyExport(exportZip({ "purchase_order_items.csv": null }));
    expect([data.purchaseOrders, data.deletedPurchaseOrders]).toEqual([[], 0]);
  });

  it("reads an export without the location levels file", () => {
    expect(readStockyExport(exportZip({ "min_max_available.csv": null })).locationLevels).toEqual([]);
  });

  it("refuses files that are not a usable Stocky export", () => {
    const refused = (zip: Buffer) => () => readStockyExport(zip);

    expect(refused(Buffer.from("Name\nAcme\n"))).toThrow(StockyExportError);
    expect(refused(exportZip({ "manifest.json": null }))).toThrow(/no manifest.json/);
    expect(refused(exportZip({ "manifest.json": "{" }))).toThrow(/no manifest.json/);
    expect(
      refused(exportZip({ "manifest.json": JSON.stringify({ export_schema_version: 2 }) })),
    ).toThrow(/format this app does not know/);
    expect(refused(exportZip({ "product_variants.csv": null }))).toThrow(/no product_variants.csv/);
    expect(refused(exportZip({ "suppliers.csv": "Supplier ID,Name\n1,Acme\n" }))).toThrow(
      /suppliers.csv has no "Hidden", "Currency", "Contact name" and 13 more columns/,
    );
    expect(refused(exportZip({ "suppliers.csv": `${SUPPLIER_COLUMNS.join(",")}\n"1,Acme\n` }))).toThrow(
      /suppliers.csv: The file has a quoted value that never ends/,
    );
  });
});

describe("readStockyExport limits (R251-3, R251-5)", () => {
  it("refuses a small ZIP that unpacks to millions of empty lines, quickly", () => {
    const lines = `${VARIANT_COLUMNS.join(",")}\n${"\n".repeat(3_000_000)}`;
    const zip = exportZip({ "product_variants.csv": lines });
    expect(zip.length).toBeLessThan(20_000);

    const started = Date.now();
    expect(() => readStockyExport(zip)).toThrow(
      "product_variants.csv: The file has more than 250,000 rows.",
    );
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it.each([
    ["has too many rows", "\n".repeat(60_001), "purchase_order_items.csv: The file has more than 60,000 rows."],
    ["is too large", " ".repeat(60_000_001), "purchase_order_items.csv is larger than this app accepts."],
  ])("still reads the rest of an export whose purchase orders file %s (R264-6)", (_, filler, reason) => {
    const data = readStockyExport(
      exportZip({ "purchase_order_items.csv": `${PURCHASE_ORDER_ITEM_COLUMNS.join(",")}\n${filler}` }),
    );
    expect(data.suppliers).toHaveLength(2);
    expect(data.purchaseOrders).toEqual([]);
    expect(data.problems).toContainEqual({
      file: "purchase_order_items.csv",
      line: 0,
      message: `No purchase orders were read. ${reason}`,
    });
  });

  it("reads a purchase orders file larger than the other files may be (R264-6)", () => {
    const comment = "x".repeat(700);
    const rows = Array.from({ length: 45_000 }, (_, i) => ({
      "Purchase order ID": String(i % 1_000),
      "Purchase order number": String(i % 1_000),
      "Vendor name": "Shoreline Goods",
      "Purchase order comment": comment,
      "Variant Shopify ID": String(i),
      "Quantity ordered": "1",
      Status: "delivered",
    }));
    const csv = stockyCsv(PURCHASE_ORDER_ITEM_COLUMNS, rows);
    expect(csv.length).toBeGreaterThan(30_000_000);
    expect(readStockyExport(exportZip({ "purchase_order_items.csv": csv })).purchaseOrders).toHaveLength(1_000);
    // Reads 30 MB: about 3 s on a free machine, and over 5 s on a busy CI runner.
  }, 30_000);

  function readOrders(rows: Array<Record<string, string>>) {
    return readStockyExport(
      exportZip({
        "purchase_order_items.csv": stockyCsv(
          PURCHASE_ORDER_ITEM_COLUMNS,
          rows.map((row) => ({
            "Purchase order ID": "601",
            "Purchase order number": "6001",
            "Vendor name": "Shoreline Goods",
            "Variant Shopify ID": "1001",
            "Quantity ordered": "1",
            Status: "not delivered",
            ...row,
          })),
        ),
      }),
    );
  }

  it("lists what is wrong with a file whose every line has several problems", () => {
    const bad = { "Quantity ordered": "1", "Item tax rate": "x", "Cost price locked": "x", "Received at": "x" };
    const { problems } = readOrders(
      Array.from({ length: 59_000 }, (_, i) => ({ ...bad, "Purchase order ID": String(i >> 3) })),
    );
    expect(problems.length).toBeGreaterThan(150_000);
  });

  it("leaves out an order with more than 1,000 lines and says so (R264-7)", () => {
    const lines = (id: string, count: number) =>
      Array.from({ length: count }, () => ({ "Purchase order ID": id, "Purchase order number": id }));
    const { purchaseOrders, problems } = readOrders([...lines("7001", 1_001), ...lines("7002", 1_000)]);
    expect(purchaseOrders.map((o) => [o.stockyId, o.lines.length])).toEqual([["7002", 1_000]]);
    expect(problems).toContainEqual({
      file: "purchase_order_items.csv",
      line: 2,
      message: "Purchase order 7001 was left out because it has more than 1,000 lines.",
    });
  });

  it("dates an order by when it was made, else ordered, else issued (R264-2)", () => {
    const created = (row: Record<string, string>) => readOrders([row]).purchaseOrders[0]!.createdAt;
    const all = {
      "Purchase order created at": "2025-02-01T10:00:00-05:00",
      "Ordered at": "2025-02-03T10:00:00-05:00",
      "Purchase order date": "2025-02-02",
    };
    expect(created(all)).toEqual(new Date("2025-02-01T15:00:00Z"));
    expect(created({ ...all, "Purchase order created at": "" })).toEqual(new Date("2025-02-03T15:00:00Z"));
    expect(created({ "Purchase order date": "2025-02-02" })).toEqual(new Date("2025-02-02T00:00:00Z"));
    expect(created({})).toBeNull();
  });

  it("reads which orders are archived (R264-3)", () => {
    expect(readOrders([{ "Purchase order archived": "true" }]).purchaseOrders[0]!.archived).toBe(true);
    expect(readOrders([{ "Purchase order archived": "false" }]).purchaseOrders[0]!.archived).toBe(false);
  });

  it("tells a missing or zero cost from a real one, and refuses one too large to store (R264-5, R264-9)", () => {
    const { purchaseOrders, problems } = readOrders([
      { "Cost price locked": "" },
      { "Cost price locked": "0.0" },
      { "Cost price locked": "999999.9999" },
      { "Cost price locked": "1000000" },
    ]);
    expect(purchaseOrders[0]!.lines.map((l) => l.unitCost?.toFixed() ?? null)).toEqual([
      null,
      null,
      "999999.9999",
      null,
    ]);
    expect(problems).toContainEqual({
      file: "purchase_order_items.csv",
      line: 5,
      message: 'Cost price locked "1000000" is not a cost this app can store.',
    });
  });

  it("says which order is short of a line that has no Shopify product (R264-11)", () => {
    const { purchaseOrders, problems } = readOrders([{}, { "Variant Shopify ID": "" }]);
    expect(purchaseOrders[0]!.lines).toHaveLength(1);
    expect(problems).toContainEqual({
      file: "purchase_order_items.csv",
      line: 3,
      message:
        "Purchase order 6001: a line with no Shopify product was left out, so the order's total is lower than in Stocky.",
    });
  });

  it("leaves out purchase orders in a currency that is not a 3-letter code", () => {
    const { purchaseOrders, problems } = readStockyExport(
      exportZip({
        "suppliers.csv": stockyCsv(SUPPLIER_COLUMNS, [
          { "Supplier ID": "31", Name: "Odd Money Co", Hidden: "false", Currency: "euro" },
        ]),
        "supplier_variant_costs.csv": stockyCsv(SUPPLIER_PRODUCT_COLUMNS, []),
        "purchase_order_items.csv": stockyCsv(PURCHASE_ORDER_ITEM_COLUMNS, [
          {
            "Purchase order ID": "401",
            "Purchase order number": "4001",
            "Supplier ID": "31",
            "Variant Shopify ID": "1001",
            "Quantity ordered": "2",
            Status: "not delivered",
          },
        ]),
      }),
    );
    expect(purchaseOrders).toEqual([]);
    expect(problems).toContainEqual({
      file: "purchase_order_items.csv",
      line: 2,
      message: 'Purchase order 4001 was left out because its currency "EURO" is not a 3-letter code.',
    });
  });

  it("leaves a cost empty for a supplier in another currency that has only the store-currency price", () => {
    const { supplierProducts: products, problems } = readStockyExport(
      exportZip({
        "supplier_variant_costs.csv": stockyCsv(SUPPLIER_PRODUCT_COLUMNS, [
          { "Supplier ID": "12", "Variant Shopify ID": "1002", "Base cost price": "9" },
        ]),
      }),
    );
    expect(products).toEqual([expect.objectContaining({ variantGid: "gid://shopify/ProductVariant/1002", cost: null })]);
    expect(problems).toContainEqual({
      file: "supplier_variant_costs.csv",
      line: 2,
      message: "No Local cost price in EUR, so the cost was left empty.",
    });
  });
});
