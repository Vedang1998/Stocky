/**
 * The locations a purchase order can be for: what purchasing reads about each
 * one, from the synced catalog and, before the first sync, from Shopify.
 */
import { describe, expect, it, vi } from "vitest";
import { listLocations } from "./purchasing/locations.server";

const fact = (extra: Record<string, unknown> = {}) => ({
  shopifyGid: "gid://shopify/Location/1",
  name: "Warehouse",
  isActive: true,
  address1: "1 Dock Road",
  city: "Hamburg",
  provinceCode: null,
  zip: "20457",
  countryCode: "DE",
  ...extra,
});

const dbWith = (rows: unknown[]) =>
  ({
    shopifyLocationFact: { findMany: vi.fn(async () => rows) },
  }) as never;

const shopifyAnswering = (nodes: unknown[]) => ({
  graphql: vi.fn<(query: string) => Promise<Response>>(
    async () =>
      new Response(JSON.stringify({ data: { locations: { nodes } } })),
  ),
});

describe("Locations a purchase order can be for", () => {
  it("knows the country of a synced location, for the paper its documents print on", async () => {
    const locations = await listLocations(
      dbWith([
        fact(),
        fact({
          shopifyGid: "gid://shopify/Location/2",
          name: "Yard",
          countryCode: null,
        }),
      ]),
    );

    expect(locations).toEqual([
      {
        gid: "gid://shopify/Location/1",
        name: "Warehouse",
        isActive: true,
        address: "1 Dock Road, Hamburg, 20457, DE",
        countryCode: "DE",
      },
      {
        gid: "gid://shopify/Location/2",
        name: "Yard",
        isActive: true,
        address: "1 Dock Road, Hamburg, 20457",
        countryCode: null,
      },
    ]);
  });

  it("asks Shopify for the country too while the shop has no synced location yet", async () => {
    const admin = shopifyAnswering([
      {
        id: "gid://shopify/Location/7",
        name: "Shop floor",
        isActive: true,
        address: { formatted: ["2 High Street", "Leeds"], countryCode: "GB" },
      },
      {
        id: "gid://shopify/Location/8",
        name: "Stall",
        isActive: true,
        address: { formatted: [], countryCode: null },
      },
    ]);

    const locations = await listLocations(dbWith([]), admin as never);

    expect(locations).toEqual([
      {
        gid: "gid://shopify/Location/7",
        name: "Shop floor",
        isActive: true,
        address: "2 High Street, Leeds",
        countryCode: "GB",
      },
      {
        gid: "gid://shopify/Location/8",
        name: "Stall",
        isActive: true,
        address: null,
        countryCode: null,
      },
    ]);
    expect(String(admin.graphql.mock.calls[0]?.[0])).toMatch(
      /address\s*\{[^}]*countryCode/,
    );
  });
});
