/**
 * Synthetic Stocky data exports for tests. The column headers are Stocky's
 * own (export schema version 1); every value is made up.
 */
import { deflateRawSync } from "node:zlib";

export const SUPPLIER_COLUMNS = [
  "Stocky account ID",
  "Shopify shop ID",
  "Supplier ID",
  "Name",
  "Hidden",
  "Assign products by",
  "Price list",
  "Order for days",
  "Product tags",
  "Address 1",
  "Address 2",
  "City",
  "Province",
  "Zip",
  "Country",
  "Phone",
  "Toll-free phone",
  "Fax number",
  "Contact name",
  "Contact email",
  "Website",
  "Online order form",
  "Payment terms",
  "Payment method",
  "Currency",
  "Account number",
  "Default tax type ID",
  "Default tax type name",
  "Default tax type code",
  "Default tax rate",
  "Notes",
  "Notes template",
  "Created at",
  "Updated at",
] as const;

export const SUPPLIER_PRODUCT_COLUMNS = [
  "Stocky account ID",
  "Shopify shop ID",
  "Supplier variant ID",
  "Supplier ID",
  "Supplier name",
  "Supplier currency",
  "Variant ID",
  "Variant Shopify ID",
  "Product ID",
  "Product Shopify ID",
  "Product title",
  "Variant title",
  "Variant SKU",
  "Variant barcode",
  "Supplier code",
  "Base cost price",
  "Local cost price",
  "Minimum order",
  "Pack size",
  "Tax type ID",
  "Tax type name",
  "Tax type code",
  "Tax rate",
  "Accounting tax type",
  "Tax purpose",
  "Created at",
  "Updated at",
] as const;

export const VARIANT_COLUMNS = [
  "Stocky account ID",
  "Shopify shop ID",
  "Product ID",
  "Product Shopify ID",
  "Product title",
  "Product handle",
  "Product vendor ID",
  "Product vendor name",
  "Product type",
  "Product tags",
  "Product published at",
  "Product published scope",
  "Product ignored in Stocky",
  "Product bundle controlled by Stocky",
  "Product options",
  "Product main image path",
  "Product Shopify created at",
  "Product Shopify updated at",
  "Product created at",
  "Product updated at",
  "Variant ID",
  "Variant Shopify ID",
  "Inventory item ID",
  "Variant title",
  "Variant SKU",
  "Variant barcode",
  "Variant ASIN",
  "Variant HS code",
  "Variant position",
  "Price",
  "Compare at price",
  "Wholesale price",
  "Supplier cost",
  "Average cost",
  "Inventory quantity",
  "Inventory management",
  "Inventory policy",
  "Weight",
  "Weight unit",
  "Grams",
  "Hidden",
  "Excluded from Stocky",
  "Flagged",
  "Sale",
  "ABC grade",
  "Shelf limit",
  "Minimum order",
  "Manual reorder point",
  "Minimum stock",
  "Lead time",
  "Cached sales per day",
  "Cached lost per day",
  "Out of stock since",
  "Last stock take at",
  "First received at",
  "Supplier code",
  "Custom text field 1",
  "Custom text field 2",
  "Custom text field 3",
  "Custom date field 1",
  "Sales tax type ID",
  "Sales tax type name",
  "Sales tax type code",
  "Sales tax rate",
  "Sales tax accounting type",
  "Sales tax purpose",
  "Variant Shopify created at",
  "Variant created at",
  "Variant updated at",
] as const;

export const LOCATION_LEVEL_COLUMNS = [
  "Stocky account ID",
  "Shopify shop ID",
  "Min max available ID",
  "Location ID",
  "Location Shopify ID",
  "Location name",
  "Variant ID",
  "Variant Shopify ID",
  "Inventory item ID",
  "Variant title",
  "Variant SKU",
  "Variant barcode",
  "Minimum stock",
  "Maximum stock",
  "Available",
  "Bin location",
  "Cached sales per day",
  "Cached lost per day",
  "Shopify updated at",
  "Created at",
  "Updated at",
] as const;

export const PURCHASE_ORDER_ITEM_COLUMNS = [
  "Stocky account ID",
  "Shopify shop ID",
  "Purchase order ID",
  "Purchase order number",
  "Purchase order sequential ID",
  "Purchase order override number",
  "Purchase order archived",
  "Purchase order deleted at",
  "Purchase order type",
  "Supplier ID",
  "Supplier name",
  "Vendor ID",
  "Vendor name",
  "Supplier order number",
  "Invoice number",
  "Invoice date",
  "Purchase order date",
  "Ordered at",
  "Delivered at",
  "Expected on",
  "Ship on",
  "Cancel on",
  "Payment due on",
  "Paid",
  "Paid on",
  "Amount paid",
  "Shipping",
  "Shipping local",
  "Adjustments",
  "Adjustments local",
  "Exchange rate",
  "Exchange rate updated at",
  "Shipping tax type ID",
  "Shipping tax type name",
  "Shipping tax type code",
  "Shipping tax rate",
  "Shipping tax accounting type",
  "Shipping tax purpose",
  "Shipping location ID",
  "Shipping location Shopify ID",
  "Shipping location name",
  "Receive location ID",
  "Receive location Shopify ID",
  "Receive location name",
  "Forecast type",
  "Forecast sample days",
  "Forecast starts on",
  "Forecast ends on",
  "Forecast target quantity",
  "Forecast location",
  "Stock location",
  "Restock for",
  "Generated at",
  "Generating",
  "Generation error",
  "Source Stocky order ID",
  "Source Shopify order ID",
  "Purchase order comment",
  "Purchase order filters",
  "Purchase order created at",
  "Purchase order updated at",
  "Product ID",
  "Product Shopify ID",
  "Product title",
  "Product vendor ID",
  "Product vendor name",
  "Product type",
  "Product tags",
  "Variant ID",
  "Variant Shopify ID",
  "Inventory item ID",
  "Variant title",
  "Variant SKU",
  "Variant barcode",
  "Variant ASIN",
  "Variant HS code",
  "Variant supplier code",
  "Variant price",
  "Variant wholesale price",
  "Variant supplier cost",
  "Variant average cost",
  "Purchase item ID",
  "Item type",
  "Item type name",
  "Description",
  "Quantity ordered",
  "Expected quantity",
  "Quantity delivered",
  "Quantity rejected",
  "Quantity scanned",
  "Status",
  "Receive type",
  "Received at",
  "Backorder",
  "Printed",
  "Staff created",
  "Cost price locked",
  "Supplier cost locked",
  "Landed cost locked",
  "Variance",
  "Total cost price locked",
  "Total supplier cost locked",
  "Item tax type ID",
  "Item tax type name",
  "Item tax type code",
  "Item tax rate",
  "Item tax accounting type",
  "Item tax purpose",
  "Notes",
  "Notes for supplier",
  "Notes for supplier 2",
  "Syncing at",
  "Failed at",
  "Failure reason",
  "Failure details",
  "Purchase item created at",
  "Purchase item updated at",
] as const;

type Values = Record<string, string>;

function cell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** A CSV with Stocky's header and one row per entry; unnamed columns are empty. */
export function stockyCsv(columns: readonly string[], rows: readonly Values[]): string {
  const lines = [columns.map(cell).join(",")];
  for (const row of rows) lines.push(columns.map((column) => cell(row[column] ?? "")).join(","));
  return lines.join("\n") + "\n";
}

export const STOCKY_MANIFEST = JSON.stringify({
  export_schema_version: 1,
  stocky_account_id: 1,
  shopify_shop_id: 1,
  generated_at: "2026-09-01T10:00:00-04:00",
  files: [
    "suppliers.csv",
    "supplier_variant_costs.csv",
    "product_variants.csv",
    "min_max_available.csv",
    "purchase_order_items.csv",
  ],
});

/**
 * A ZIP of the given files, deflated, with ZIP64 size fields on every entry
 * as Stocky writes them. `stored` keeps the data uncompressed instead.
 */
export function stockyZip(
  files: Record<string, string | Buffer>,
  options: { stored?: boolean; zip64?: boolean } = {},
): Buffer {
  const zip64 = options.zip64 ?? true;
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const packed = options.stored ? raw : deflateRawSync(raw);
    const nameBytes = Buffer.from(name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(options.stored ? 0 : 8, 8);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, packed);

    const extra = Buffer.alloc(zip64 ? 28 : 0);
    if (zip64) {
      extra.writeUInt16LE(0x0001, 0);
      extra.writeUInt16LE(24, 2);
      extra.writeBigUInt64LE(BigInt(raw.length), 4);
      extra.writeBigUInt64LE(BigInt(packed.length), 12);
      extra.writeBigUInt64LE(BigInt(offset), 20);
    }
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(45, 4);
    header.writeUInt16LE(45, 6);
    header.writeUInt16LE(options.stored ? 0 : 8, 10);
    header.writeUInt32LE(zip64 ? 0xffffffff : packed.length, 20);
    header.writeUInt32LE(zip64 ? 0xffffffff : raw.length, 24);
    header.writeUInt16LE(nameBytes.length, 28);
    header.writeUInt16LE(extra.length, 30);
    header.writeUInt32LE(zip64 ? 0xffffffff : offset, 42);
    central.push(header, nameBytes, extra);
    offset += local.length + nameBytes.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
