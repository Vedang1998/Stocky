import { describe, expect, it } from "vitest";
import { bundlePartEvents } from "./bundle-parts";
import { Decimal } from "./money";
import type { UnitEvent, UnitEventKind } from "./net-units";

const BUNDLE = "gid://shopify/ProductVariant/1";
const PART = "gid://shopify/ProductVariant/2";
const OTHER = "gid://shopify/ProductVariant/3";

const event = (
  localDate: string,
  units: number,
  kind: UnitEventKind = "ORDERED",
  variantGid = BUNDLE,
): UnitEvent => ({
  variantGid,
  productGid: "gid://shopify/Product/1",
  orderGid: `order-${localDate}`,
  lineGid: "line",
  saleGid: `sale-${localDate}-${kind}`,
  localDate,
  kind,
  units,
  revenue: new Decimal(units * 10),
});
const part = (partVariantGid: string, quantity: number, bundleVariantGid = BUNDLE) => ({
  bundleVariantGid,
  partVariantGid,
  quantity: new Decimal(quantity),
});

describe("units sold in bundles", () => {
  it("turns each sale of a bundle into units of every part, without revenue", () => {
    const { events, unitsByPart } = bundlePartEvents(
      [event("2026-12-01", 5), event("2026-12-02", 3, "ORDERED", OTHER)],
      [part(PART, 2), part(OTHER, 1)],
    );
    expect(events.map((e) => [e.variantGid, e.localDate, e.units, String(e.revenue)])).toEqual([
      [PART, "2026-12-01", 10, "0"],
      [OTHER, "2026-12-01", 5, "0"],
    ]);
    expect([...unitsByPart]).toEqual([[PART, 10], [OTHER, 5]]);
  });

  it("takes the parts of a refunded bundle back", () => {
    const { events, unitsByPart } = bundlePartEvents(
      [event("2026-12-01", 5), event("2026-12-01", -5, "REFUNDED")],
      [part(PART, 2)],
    );
    expect(events.map((e) => [e.kind, e.units])).toEqual([["ORDERED", 10], ["REFUNDED", -10]]);
    expect(unitsByPart.get(PART)).toBe(0);
  });

  it("keeps whole units for a decimal quantity and never counts too few", () => {
    const { events, unitsByPart } = bundlePartEvents(
      ["2026-12-01", "2026-12-02", "2026-12-03"].map((date) => event(date, 1)),
      [part(PART, 0.5)],
    );
    expect(events.map((e) => e.units)).toEqual([1, 0, 1]);
    expect(unitsByPart.get(PART)).toBe(2);
  });

  it("leaves a return of an earlier sale at minus the whole units, not minus zero", () => {
    const { events, unitsByPart } = bundlePartEvents(
      [event("2026-12-01", -1, "REFUNDED")],
      [part(PART, 0.5)],
    );
    expect(events[0].units).toBe(0);
    expect(unitsByPart.get(PART)).toBe(0);
  });

  it("adds a part of two bundles up, and does not open a bundle inside a bundle", () => {
    const { events, unitsByPart } = bundlePartEvents(
      [event("2026-12-01", 1), event("2026-12-02", 1, "ORDERED", OTHER)],
      [part(PART, 2), part(PART, 3, OTHER), part(OTHER, 1)],
    );
    expect(unitsByPart).toEqual(new Map([[PART, 5], [OTHER, 1]]));
    expect(events).toHaveLength(3);
  });

  it("counts a sale once when the parts are on the order themselves", () => {
    expect(bundlePartEvents([event("2026-12-01", 2, "ORDERED", PART)], [part(PART, 2)]).events).toEqual([]);
  });
});
