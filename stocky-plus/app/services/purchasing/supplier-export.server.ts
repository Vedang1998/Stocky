/**
 * What a merchant typed about their suppliers, as two CSV files: the
 * suppliers, and the products they supply with their costs and terms. The
 * products file has the columns the catalog import reads.
 */
import { Prisma } from "@prisma/client";
import { loadCatalogVariants } from "../../lib/analytics/catalog.server";
import { toCsv, type CsvCell } from "../../lib/csv.server";
import type { TenantDb } from "../../tenant/tenant-db.server";
import { SUPPLIER_CONTACT_METHOD_LABELS, type SupplierContactMethod } from "./suppliers.server";
import { normaliseVariantTitle, variantDisplayName } from "./variants.server";

/** Rows one file holds; a longer list is cut and `truncated` says so. */
export const SUPPLIER_EXPORT_ROW_LIMIT = 50_000;
const BATCH = 1_000;

export type SupplierExport = { csv: string; truncated: boolean };

const SUPPLIER_COLUMNS = [
  "Supplier",
  "Status",
  "Account number",
  "Contact name",
  "Email",
  "Phone",
  "Preferred contact method",
  "Website",
  "Address line 1",
  "Address line 2",
  "City",
  "State or region",
  "Postal code",
  "Country code",
  "Currency",
  "Payment terms",
  "Shipping terms",
  "Default tax rate (%)",
  "Default lead time (days)",
  "Measured lead time (days)",
  "Default restock period (days)",
  "Minimum order value",
  "Notes",
] as const;

const PRODUCT_COLUMNS = [
  "Supplier",
  "Product",
  "Variant ID",
  "SKU",
  "Barcode",
  "Supplier SKU",
  "Cost",
  "Currency",
  "Pack size",
  "Minimum order",
  "Order unit",
  "Lead time (days)",
  "Preferred",
] as const;

type SupplierRow = {
  id: string;
  name: string;
  status: string;
  accountNumber: string | null;
  contactName: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  preferredContactMethod: SupplierContactMethod | null;
  website: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  region: string | null;
  postalCode: string | null;
  countryCode: string | null;
  currency: string;
  paymentTerms: string | null;
  shippingTerms: string | null;
  defaultTaxRatePercent: Prisma.Decimal | null;
  defaultLeadTimeDays: number | null;
  leadTimeDays: number | null;
  defaultRestockDays: number | null;
  minimumOrderValue: Prisma.Decimal | null;
  vendorNotes: string | null;
};

type ProductRow = {
  id: string;
  supplierId: string;
  shopifyVariantId: string;
  vendorSku: string | null;
  supplierCost: Prisma.Decimal | null;
  packSize: number;
  moq: number;
  orderUnit: string | null;
  leadTimeDaysOverride: number | null;
  isPreferred: boolean;
};

/**
 * One file's rows, by their first two cells. They are read `BATCH` at a time
 * in the order of their ids, which the database can go on from without
 * sorting the whole list again for every batch.
 */
async function collect<Row extends { id: string }>(
  read: (after: { gt: string }) => Promise<Row[]>,
  toCells: (rows: Row[]) => Promise<CsvCell[][]> | CsvCell[][],
  limit: number,
): Promise<{ rows: CsvCell[][]; truncated: boolean }> {
  const rows: CsvCell[][] = [];
  let last = "";
  for (;;) {
    const page = await read({ gt: last });
    rows.push(...(await toCells(page)));
    if (rows.length > limit || page.length < BATCH) break;
    last = page[page.length - 1]!.id;
  }
  const compare = new Intl.Collator("en").compare;
  const text = (row: CsvCell[], cell: number) => String(row[cell] ?? "");
  return {
    rows: rows
      .slice(0, limit)
      .sort((a, b) => compare(text(a, 0), text(b, 0)) || compare(text(a, 1), text(b, 1))),
    truncated: rows.length > limit,
  };
}

/** Every supplier, active and archived, by name. */
export async function exportSuppliers(
  db: TenantDb,
  limit = SUPPLIER_EXPORT_ROW_LIMIT,
): Promise<SupplierExport> {
  const { rows, truncated } = await collect<SupplierRow>(
    (id) => db.supplier.findMany({ where: { id }, orderBy: { id: "asc" }, take: BATCH }),
    (suppliers) =>
      suppliers.map((supplier) => [
        supplier.name,
        supplier.status === "ACTIVE" ? "Active" : "Archived",
        supplier.accountNumber,
        supplier.contactName,
        supplier.contactEmail,
        supplier.contactPhone,
        supplier.preferredContactMethod &&
          SUPPLIER_CONTACT_METHOD_LABELS[supplier.preferredContactMethod],
        supplier.website,
        supplier.addressLine1,
        supplier.addressLine2,
        supplier.city,
        supplier.region,
        supplier.postalCode,
        supplier.countryCode,
        supplier.currency,
        supplier.paymentTerms,
        supplier.shippingTerms,
        supplier.defaultTaxRatePercent,
        supplier.defaultLeadTimeDays,
        supplier.leadTimeDays?.toFixed(1),
        supplier.defaultRestockDays,
        supplier.minimumOrderValue,
        supplier.vendorNotes,
      ]),
    limit,
  );
  return { csv: toCsv(SUPPLIER_COLUMNS, rows), truncated };
}

/**
 * The products of one supplier, or of every supplier. Suppliers and catalog
 * products are read beside the rows, not through relations, which take the
 * database a second per thousand rows.
 */
export async function exportSupplierProducts(
  db: TenantDb,
  supplierId: string | null,
  limit = SUPPLIER_EXPORT_ROW_LIMIT,
): Promise<SupplierExport> {
  const suppliers = new Map<string, { name: string; currency: string }>();
  const { rows, truncated } = await collect<ProductRow>(
    (id) =>
      db.supplierSkuMapping.findMany({
        where: { id, ...(supplierId ? { supplierId } : {}) },
        orderBy: { id: "asc" },
        take: BATCH,
      }),
    async (products) => {
      const variants = new Map(
        (
          await loadCatalogVariants(db, {
            timeZone: "UTC",
            variantGids: products.map((product) => product.shopifyVariantId),
          })
        ).map((variant) => [variant.variantGid, variant]),
      );
      const unread = new Set(products.map((product) => product.supplierId));
      for (const id of suppliers.keys()) unread.delete(id);
      if (unread.size > 0) {
        const found: Array<{ id: string; name: string; currency: string }> =
          await db.supplier.findMany({
            where: { id: { in: [...unread] } },
            select: { id: true, name: true, currency: true },
          });
        for (const supplier of found) suppliers.set(supplier.id, supplier);
      }
      return products.map((product) => {
        const supplier = suppliers.get(product.supplierId);
        const variant = variants.get(product.shopifyVariantId);
        return [
          supplier?.name,
          variant
            ? variantDisplayName({
                productTitle: variant.productTitle,
                variantTitle: normaliseVariantTitle(variant.variantTitle),
              })
            : "Product no longer in Shopify",
          product.shopifyVariantId,
          variant?.sku,
          variant?.barcode,
          product.vendorSku,
          product.supplierCost,
          supplier?.currency,
          product.packSize,
          product.moq,
          product.orderUnit,
          product.leadTimeDaysOverride,
          product.isPreferred ? "Yes" : "No",
        ];
      });
    },
    limit,
  );
  return { csv: toCsv(PRODUCT_COLUMNS, rows), truncated };
}
