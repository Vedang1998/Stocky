import { describe, expect, it } from "vitest";
import { describeWorksheetLimits } from "./worksheet-limits";

const NO_LIMITS = { vendor: null, productType: null, supplierId: null };

describe("describeWorksheetLimits", () => {
  it("is empty for a worksheet that covers the whole catalogue", () => {
    expect(
      describeWorksheetLimits({
        allLocations: true,
        locationName: null,
        selection: NO_LIMITS,
      }),
    ).toEqual([]);
  });

  it("names a single location and each product limit", () => {
    expect(
      describeWorksheetLimits({
        allLocations: false,
        locationName: "Main street",
        selection: { vendor: "Acme", productType: "Tea", supplierId: "s1" },
      }),
    ).toEqual([
      "Main street only",
      "vendor Acme",
      "product type Tea",
      "one supplier",
    ]);
  });

  it("says so when the stored settings cannot be read", () => {
    const limits = describeWorksheetLimits({
      allLocations: true,
      locationName: null,
      selection: null,
    });
    expect(limits).toHaveLength(1);
    expect(limits[0]).toContain("could not be read");
  });
});
