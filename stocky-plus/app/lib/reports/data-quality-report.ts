/**
 * Catalog data quality: the active variants that are missing something a
 * merchant relies on in Stocky, one row per variant with at least one problem.
 *
 * Checks: SKU (missing, or the same SKU on more than one variant), barcode,
 * vendor and Shopify unit cost (missing, or zero). A cost Shopify did not let
 * the app read is "Unknown" and is not counted as a problem, because the gap
 * is the app's, not the merchant's.
 */
import type { CatalogVariant } from "../analytics/catalog.server";
import { countOf, formatCell } from "./present";
import { IDENTITY_SEARCH_KEYS, identityColumns } from "./sales-reports";
import type { ReportData, ReportNotice } from "./types";
import type { VariantInfo } from "./variant-directory";

export type DataQualityInput = {
  catalog: readonly CatalogVariant[];
};

export type DataQualityRow = {
  info: VariantInfo;
  skuCheck: "OK" | "Missing" | "Duplicate";
  barcodeCheck: "OK" | "Missing";
  vendorCheck: "OK" | "Missing";
  costCheck: "OK" | "Missing" | "Zero" | "Unknown";
  problems: number;
};

const READABLE_COST = new Set(["PRESENT", "NULL"]);

function blank(value: string | null): boolean {
  return value === null || value.trim() === "";
}

function skuKey(sku: string): string {
  return sku.trim().toLowerCase();
}

function infoOf(variant: CatalogVariant): VariantInfo {
  const title = variant.variantTitle;
  return {
    variantGid: variant.variantGid,
    product: variant.productTitle,
    variant: !title || title === "Default Title" ? "" : title,
    sku: variant.sku,
    vendor: variant.vendor,
    productType: variant.productType,
    inCatalog: true,
  };
}

function costCheck(variant: CatalogVariant): DataQualityRow["costCheck"] {
  if (!variant.unitCostAccess || !READABLE_COST.has(variant.unitCostAccess)) {
    return "Unknown";
  }
  if (variant.unitCost === null) return "Missing";
  return variant.unitCost.isZero() ? "Zero" : "OK";
}

export function buildDataQualityReport(
  input: DataQualityInput,
): ReportData<DataQualityRow> {
  const active = input.catalog.filter((v) => v.productStatus === "ACTIVE");

  const skuUse = new Map<string, number>();
  for (const variant of active) {
    if (blank(variant.sku)) continue;
    const key = skuKey(variant.sku!);
    skuUse.set(key, (skuUse.get(key) ?? 0) + 1);
  }

  let unknownCosts = 0;
  const all = active.map((variant): DataQualityRow => {
    const skuCheck: DataQualityRow["skuCheck"] = blank(variant.sku)
      ? "Missing"
      : (skuUse.get(skuKey(variant.sku!)) ?? 0) > 1
        ? "Duplicate"
        : "OK";
    const barcodeCheck = blank(variant.barcode) ? "Missing" : "OK";
    const vendorCheck = blank(variant.vendor) ? "Missing" : "OK";
    const cost = costCheck(variant);
    if (cost === "Unknown") unknownCosts += 1;
    const problems =
      (skuCheck === "OK" ? 0 : 1) +
      (barcodeCheck === "OK" ? 0 : 1) +
      (vendorCheck === "OK" ? 0 : 1) +
      (cost === "Missing" || cost === "Zero" ? 1 : 0);
    return {
      info: infoOf(variant),
      skuCheck,
      barcodeCheck,
      vendorCheck,
      costCheck: cost,
      problems,
    };
  });
  const rows = all.filter((row) => row.problems > 0);

  const notices: ReportNotice[] =
    unknownCosts === 0
      ? []
      : [
          {
            tone: "info",
            heading: "Some costs could not be checked",
            body: `${countOf(unknownCosts, "variant has", "variants have")} no readable cost from Shopify, so the cost check says Unknown and is not counted as a problem.`,
          },
        ];

  const checkColumn = (
    key: keyof Pick<
      DataQualityRow,
      "skuCheck" | "barcodeCheck" | "vendorCheck" | "costCheck"
    >,
    label: string,
    definition: string,
  ) => ({
    key,
    label,
    kind: "text" as const,
    definition,
    value: (r: DataQualityRow) => r[key],
  });

  return {
    columns: [
      ...identityColumns<DataQualityRow>(),
      {
        key: "problems",
        label: "Problems",
        kind: "integer",
        definition:
          "How many of the four checks failed. An Unknown cost is not counted.",
        value: (r) => r.problems,
      },
      checkColumn(
        "skuCheck",
        "SKU check",
        "Missing when the variant has no SKU; Duplicate when another active variant has the same SKU (ignoring capitals and spaces around it).",
      ),
      checkColumn(
        "barcodeCheck",
        "Barcode check",
        "Missing when the variant has no barcode.",
      ),
      checkColumn(
        "vendorCheck",
        "Vendor check",
        "Missing when the product has no vendor.",
      ),
      checkColumn(
        "costCheck",
        "Cost check",
        "Missing when Shopify has no unit cost for the item; Zero when it is 0; Unknown when Shopify did not let the app read it.",
      ),
    ],
    rows,
    rowKey: (row) => row.info.variantGid,
    defaultSort: { key: "problems", direction: "desc" },
    facets: [
      { key: "sku", label: "SKU", value: (r) => r.skuCheck },
      { key: "barcode", label: "Barcode", value: (r) => r.barcodeCheck },
      {
        key: "vendorStatus",
        label: "Vendor check",
        value: (r) => r.vendorCheck,
      },
      { key: "cost", label: "Cost", value: (r) => r.costCheck },
    ],
    searchKeys: IDENTITY_SEARCH_KEYS,
    summarize: (shown) => [
      {
        label: "Variants checked",
        value: formatCell("integer", active.length, ""),
        detail: "Active products only",
      },
      {
        label: "With problems",
        value: formatCell("integer", shown.length, ""),
      },
      {
        label: "Missing cost",
        value: formatCell(
          "integer",
          shown.filter(
            (r) => r.costCheck === "Missing" || r.costCheck === "Zero",
          ).length,
          "",
        ),
      },
      {
        label: "Duplicate SKUs",
        value: formatCell(
          "integer",
          shown.filter((r) => r.skuCheck === "Duplicate").length,
          "",
        ),
      },
    ],
    notices,
    dataAsOf: latestChange(active),
    methodNotes: [
      "Gift card products are checked too, and usually have no cost in Shopify. You can leave those as they are.",
      "Only variants of active products are checked; draft and archived products are left out.",
      "This reads the catalog as last synced from Shopify. Fix the data in Shopify; this report updates after the next sync. The freshness date is the latest change to the products' details; costs sync separately, so a cost fixed more recently may already be counted.",
    ],
  };
}

function latestChange(catalog: readonly CatalogVariant[]): Date | null {
  let latest: Date | null = null;
  for (const variant of catalog) {
    const at = variant.shopifyUpdatedAt;
    if (at && (!latest || at > latest)) latest = at;
  }
  return latest;
}
