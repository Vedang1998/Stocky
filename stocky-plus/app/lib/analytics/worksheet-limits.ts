import type { WorksheetSelection } from "../replenishment/worksheet/settings";

/** What a stored worksheet covers, as the screens that count from it need it. */
export type WorksheetCoverage = {
  allLocations: boolean;
  locationName: string | null;
  /** Null when the stored settings could not be read. */
  selection: WorksheetSelection | null;
};

/**
 * What a worksheet leaves out, in words, for a screen that counts from it: a
 * single location, or a vendor, product type or supplier limit. Empty when it
 * covers the whole catalogue.
 */
export function describeWorksheetLimits(
  worksheet: WorksheetCoverage,
): string[] {
  const limits: string[] = [];
  if (!worksheet.allLocations) {
    limits.push(`${worksheet.locationName ?? "one location"} only`);
  }
  const { selection } = worksheet;
  if (!selection) {
    limits.push(
      "settings could not be read, so it may cover only some products",
    );
    return limits;
  }
  if (selection.vendor) limits.push(`vendor ${selection.vendor}`);
  if (selection.productType)
    limits.push(`product type ${selection.productType}`);
  if (selection.supplierId) limits.push("one supplier");
  return limits;
}
