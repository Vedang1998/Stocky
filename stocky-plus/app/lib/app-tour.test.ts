import { describe, expect, it } from "vitest";
import { buildAppTour, type TourWrites } from "./app-tour";
import { APP_NAV_ITEMS } from "./navigation";

const ALL_ON: TourWrites = {
  receipts: true,
  stocktakes: true,
  transfers: true,
};
const ALL_OFF: TourWrites = {
  receipts: false,
  stocktakes: false,
  transfers: false,
};

describe("first-run app tour", () => {
  it("starts with a welcome and ends with what to do first", () => {
    const stops = buildAppTour(ALL_ON);
    expect(stops[0]).toMatchObject({ id: "welcome", link: null });
    expect(stops.at(-1)).toMatchObject({ id: "done", link: null });
    expect(new Set(stops.map((stop) => stop.id)).size).toBe(stops.length);
  });

  it("visits the main screens in the order a new store uses them", () => {
    expect(buildAppTour(ALL_ON).map((stop) => stop.id)).toEqual([
      "welcome",
      "suppliers",
      "replenishment",
      "purchase_orders",
      "receiving",
      "stocktakes",
      "transfers",
      "reports",
      "done",
    ]);
  });

  it("links only to screens in the app's navigation", () => {
    const nav = new Map(APP_NAV_ITEMS.map((item) => [item.href, item.label]));
    for (const stop of buildAppTour(ALL_ON)) {
      if (!stop.link) continue;
      expect(nav.has(stop.link.href)).toBe(true);
      expect(stop.link.label).toBe(`Open ${nav.get(stop.link.href)}`);
    }
  });

  it("says a workflow changes Shopify stock only when its switch is on", () => {
    const on = buildAppTour(ALL_ON);
    const off = buildAppTour(ALL_OFF);
    for (const id of ["receiving", "stocktakes", "transfers"]) {
      expect(on.find((stop) => stop.id === id)?.body).toMatch(/in Shopify\.$/);
      // With the switch off the stop says so, as its screen does (R265-4).
      const body = off.find((stop) => stop.id === id)?.body;
      expect(body).not.toMatch(/Shopify/);
      expect(body).toMatch(/(?:turned|switched) off/);
    }
  });

  it("names each switch on its own stop", () => {
    const stops = buildAppTour({
      receipts: true,
      stocktakes: false,
      transfers: false,
    });
    const body = (id: string) => stops.find((stop) => stop.id === id)?.body;
    expect(body("receiving")).toMatch(/Shopify/);
    expect(body("stocktakes")).not.toMatch(/Shopify/);
    expect(body("transfers")).not.toMatch(/Shopify/);
  });
});
