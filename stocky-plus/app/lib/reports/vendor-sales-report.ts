/**
 * Sales by vendor: net units and net revenue for each vendor, across every
 * product and variant of theirs that sold or was returned in the range.
 *
 * The vendor is the one on the catalogue variant today, or the one recorded on
 * the order line when the variant has left the catalogue. A sale with no
 * vendor is grouped under "No vendor".
 */
import { Decimal, ZERO } from "../analytics/money";
import { formatCell } from "./present";
import {
  NET_REVENUE_DEFINITION,
  NET_UNITS_DEFINITION,
  SALES_METHOD_NOTES,
  salesNotices,
  type SalesReportInput,
} from "./sales-reports";
import type { ReportData } from "./types";

export const NO_VENDOR = "No vendor";

export type VendorSalesRow = {
  /** Unique per row: vendors match ignoring case, the empty bucket is apart. */
  key: string;
  vendor: string;
  productsSold: number;
  variantsSold: number;
  netUnits: number;
  revenue: Decimal;
  /** Revenue ÷ revenue of all vendors with positive revenue; null otherwise. */
  revenueShare: Decimal | null;
  /** Orders in which the vendor's net units are above zero. */
  orders: number;
};

type Bucket = {
  key: string;
  vendor: string;
  products: Set<string>;
  variants: Set<string>;
  netUnits: number;
  revenue: Decimal;
  orderUnits: Map<string, number>;
};

export function buildVendorSalesReport(
  input: SalesReportInput,
): ReportData<VendorSalesRow> {
  const { history, catalog, directory, currencyCode } = input;
  const buckets = new Map<string, Bucket>();
  for (const event of history.events) {
    const info = directory(event.variantGid);
    const named = info.vendor?.trim() ?? "";
    // Vendors are matched ignoring case ("Acme" and "ACME" are one vendor).
    // The empty bucket has its own key so a vendor literally named
    // "No vendor" stays a separate row.
    const key = named ? `v:${named.toLowerCase()}` : "none";
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        key,
        vendor: named || NO_VENDOR,
        products: new Set(),
        variants: new Set(),
        netUnits: 0,
        revenue: ZERO,
        orderUnits: new Map(),
      };
      buckets.set(key, bucket);
    }
    bucket.products.add(
      catalog.get(event.variantGid)?.productGid ??
        event.productGid ??
        event.variantGid,
    );
    bucket.variants.add(event.variantGid);
    bucket.netUnits += event.units;
    if (event.revenue) bucket.revenue = bucket.revenue.plus(event.revenue);
    bucket.orderUnits.set(
      event.orderGid,
      (bucket.orderUnits.get(event.orderGid) ?? 0) + event.units,
    );
  }

  const totalRevenue = [...buckets.values()]
    .filter((b) => b.revenue.greaterThan(0))
    .reduce((sum, b) => sum.plus(b.revenue), ZERO);
  const rows: VendorSalesRow[] = [...buckets.values()].map((bucket) => ({
    key: bucket.key,
    vendor: bucket.vendor,
    productsSold: bucket.products.size,
    variantsSold: bucket.variants.size,
    netUnits: bucket.netUnits,
    revenue: bucket.revenue,
    revenueShare:
      totalRevenue.greaterThan(0) && bucket.revenue.greaterThan(0)
        ? bucket.revenue.dividedBy(totalRevenue)
        : null,
    orders: [...bucket.orderUnits.values()].filter((units) => units > 0).length,
  }));

  return {
    columns: [
      { key: "vendor", label: "Vendor", kind: "text", value: (r) => r.vendor },
      {
        key: "productsSold",
        label: "Products sold",
        kind: "integer",
        definition:
          "Products of the vendor with at least one sale or return in the range.",
        value: (r) => r.productsSold,
      },
      {
        key: "variantsSold",
        label: "Variants sold",
        kind: "integer",
        definition:
          "Variants of the vendor with at least one sale or return in the range.",
        value: (r) => r.variantsSold,
      },
      {
        key: "netUnits",
        label: "Net units",
        kind: "integer",
        definition: NET_UNITS_DEFINITION,
        value: (r) => r.netUnits,
      },
      {
        key: "revenue",
        label: "Net revenue",
        kind: "money",
        definition: NET_REVENUE_DEFINITION,
        value: (r) => r.revenue,
      },
      {
        key: "revenueShare",
        label: "Share of revenue",
        kind: "percent",
        definition:
          "The vendor's net revenue ÷ the net revenue of all vendors with positive revenue in the range.",
        value: (r) => r.revenueShare,
      },
      {
        key: "orders",
        label: "Orders",
        kind: "integer",
        definition:
          "Orders in which the vendor's net units are above zero. An order with items from two vendors counts once for each. Test and cancelled orders are never counted.",
        value: (r) => r.orders,
      },
    ],
    rows,
    rowKey: (row) => row.key,
    defaultSort: { key: "revenue", direction: "desc" },
    facets: [],
    searchKeys: ["vendor"],
    summarize: (shown) => [
      {
        label: "Net revenue",
        value: formatCell(
          "money",
          shown.reduce((sum, r) => sum.plus(r.revenue), ZERO),
          currencyCode,
        ),
      },
      {
        label: "Net units",
        value: formatCell(
          "integer",
          shown.reduce((n, r) => n + r.netUnits, 0),
          "",
        ),
      },
      { label: "Vendors", value: formatCell("integer", shown.length, "") },
    ],
    notices: salesNotices(history),
    dataAsOf: history.coverage.latestOrderChangeAt,
    methodNotes: [
      "The vendor is the one on the product in Shopify today. A product whose vendor was changed is counted under its current vendor for the whole range. A product that is no longer in the catalogue keeps the vendor recorded on its order line. Vendor names that differ only in capital letters or spaces at the ends are one vendor. Sales with no vendor are grouped under No vendor.",
      ...SALES_METHOD_NOTES,
    ],
  };
}
