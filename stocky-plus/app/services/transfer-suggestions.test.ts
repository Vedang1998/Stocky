import { describe, expect, it } from "vitest";
import {
  comingUnits,
  groupSuggestionsBySource,
  isBelowMinimum,
  suggestTransfer,
  type SuggestionSource,
} from "./transfers/transfer-suggestions";

const source = (
  locationId: string,
  name: string,
  available: number | null,
  minimum: number | null = null,
  promised = 0,
): SuggestionSource => ({ locationId, name, available, minimum, promised });

const item = (
  overrides: Partial<Parameters<typeof suggestTransfer>[0]> = {},
): Parameters<typeof suggestTransfer>[0] => ({
  variantId: "gid://shopify/ProductVariant/1",
  title: "Blue mug",
  sku: "MUG-BLUE",
  minimum: 10,
  shelfLimit: null,
  available: 4,
  coming: 0,
  sources: [source("warehouse", "Warehouse", 50)],
  ...overrides,
});

describe("A suggested transfer for one item", () => {
  it("suggests nothing for an item at or above its minimum", () => {
    expect(suggestTransfer(item({ available: 10 }))).toBeNull();
    expect(suggestTransfer(item({ available: 25 }))).toBeNull();
  });

  it("brings an item below its minimum back up to the minimum", () => {
    expect(suggestTransfer(item())).toEqual({
      variantId: "gid://shopify/ProductVariant/1",
      title: "Blue mug",
      sku: "MUG-BLUE",
      minimum: 10,
      fillTo: 10,
      available: 4,
      coming: 0,
      needed: 6,
      source: { locationId: "warehouse", name: "Warehouse", spare: 50 },
      quantity: 6,
    });
  });

  it("fills up to the shelf limit when the item has one above its minimum", () => {
    expect(suggestTransfer(item({ shelfLimit: 24 }))).toMatchObject({
      fillTo: 24,
      needed: 20,
      quantity: 20,
    });
    // A shelf limit below the minimum is a mistake in the levels, not a
    // reason to move less than the minimum asks for.
    expect(suggestTransfer(item({ shelfLimit: 8 }))).toMatchObject({
      fillTo: 10,
      needed: 6,
    });
  });

  it("counts units already on their way as if they were there", () => {
    // 4 in stock and 6 coming meet a minimum of 10.
    expect(suggestTransfer(item({ coming: 6 }))).toBeNull();
    expect(suggestTransfer(item({ coming: 3 }))).toMatchObject({
      coming: 3,
      needed: 3,
      quantity: 3,
    });
    // Still below the minimum, so it is filled to the shelf limit.
    expect(suggestTransfer(item({ coming: 3, shelfLimit: 24 }))).toMatchObject({
      needed: 17,
      quantity: 17,
    });
  });

  it("asks for more than the minimum when the stock figure is below zero", () => {
    expect(suggestTransfer(item({ available: -2 }))).toMatchObject({
      needed: 12,
      quantity: 12,
    });
  });

  it("never takes a source below its own minimum", () => {
    // 14 in stock with a minimum of 10 leaves 4 to spare.
    expect(
      suggestTransfer(
        item({ sources: [source("warehouse", "Warehouse", 14, 10)] }),
      ),
    ).toMatchObject({
      needed: 6,
      source: { locationId: "warehouse", spare: 4 },
      quantity: 4,
    });
  });

  it("does not offer units a source has already promised to another transfer", () => {
    expect(
      suggestTransfer(
        item({ sources: [source("warehouse", "Warehouse", 14, 10, 3)] }),
      ),
    ).toMatchObject({ source: { spare: 1 }, quantity: 1 });
  });

  it("takes from the location with the most to spare, and the first by name when two have the same", () => {
    expect(
      suggestTransfer(
        item({
          sources: [
            source("b", "Back room", 9),
            source("w", "Warehouse", 30, 5),
            source("s", "Second store", 12),
          ],
        }),
      ),
    ).toMatchObject({ source: { locationId: "w", spare: 25 } });
    expect(
      suggestTransfer(
        item({
          sources: [source("w", "Warehouse", 8), source("b", "Back room", 8)],
        }),
      ),
    ).toMatchObject({ source: { locationId: "b", name: "Back room" } });
  });

  it("never suggests more units than one transfer line can hold", () => {
    // 1,500,000 below zero here and 5,000,000 there: 1,500,010 are missing.
    expect(
      suggestTransfer(
        item({
          available: -1_500_000,
          sources: [source("warehouse", "Warehouse", 5_000_000)],
        }),
      ),
    ).toMatchObject({ needed: 1_500_010, quantity: 1_000_000 });
    // Exactly a full line is still a full line.
    expect(
      suggestTransfer(
        item({
          available: 0,
          minimum: 1_000_000,
          sources: [source("warehouse", "Warehouse", 5_000_000)],
        }),
      ),
    ).toMatchObject({ needed: 1_000_000, quantity: 1_000_000 });
  });

  it("lists an item no location can spare, with nothing to move", () => {
    const none = {
      needed: 6,
      source: null,
      quantity: 0,
    };
    expect(suggestTransfer(item({ sources: [] }))).toMatchObject(none);
    // At its own minimum, below it, promised away, out of stock, or a stock
    // figure that was never synced: none of them is spare stock.
    expect(
      suggestTransfer(
        item({
          sources: [
            source("a", "A", 10, 10),
            source("b", "B", 3, 10),
            source("c", "C", 5, null, 5),
            source("d", "D", 0),
            source("e", "E", -4),
            source("f", "F", null),
          ],
        }),
      ),
    ).toMatchObject(none);
  });
});

describe("Whether an item is below its minimum", () => {
  it("is below only while stock plus what is coming is under the minimum", () => {
    expect(isBelowMinimum(10, 9, 0)).toBe(true);
    expect(isBelowMinimum(10, 4, 5)).toBe(true);
    expect(isBelowMinimum(10, 4, 6)).toBe(false);
    expect(isBelowMinimum(10, 10, 0)).toBe(false);
    expect(isBelowMinimum(0, -1, 0)).toBe(true);
  });
});

describe("Units already on their way to a location", () => {
  const line = (
    overrides: Partial<Parameters<typeof comingUnits>[1]> = {},
  ): Parameters<typeof comingUnits>[1] => ({
    quantity: 10,
    pickedQty: 0,
    shippedQty: null,
    receivedQty: 0,
    pendingReceiveQty: 0,
    rejectedQty: 0,
    returnedQty: 0,
    ...overrides,
  });

  it("counts every unit asked for on a draft", () => {
    expect(comingUnits("DRAFT", line())).toBe(10);
    expect(comingUnits("DRAFT", line({ pickedQty: 4 }))).toBe(10);
  });

  it("counts what was shipped and is not in stock yet on a transfer in transit", () => {
    // Shipped whole before shipments in parts existed: pickedQty holds it.
    expect(comingUnits("IN_TRANSIT", line({ pickedQty: 10 }))).toBe(10);
    expect(
      comingUnits("IN_TRANSIT", line({ shippedQty: 10, receivedQty: 4 })),
    ).toBe(6);
    // Counted in and not posted to Shopify yet: not in the stock figure.
    expect(
      comingUnits(
        "IN_TRANSIT",
        line({ shippedQty: 10, receivedQty: 4, pendingReceiveQty: 3 }),
      ),
    ).toBe(6);
    // Rejected and returned units never reach the shelf.
    expect(
      comingUnits(
        "IN_TRANSIT",
        line({
          shippedQty: 10,
          receivedQty: 4,
          rejectedQty: 2,
          returnedQty: 1,
        }),
      ),
    ).toBe(3);
  });

  it("also counts units that have not left yet on a transfer that ships in parts", () => {
    expect(
      comingUnits("IN_TRANSIT", line({ shippedQty: 4, receivedQty: 4 }), true),
    ).toBe(6);
    expect(
      comingUnits("IN_TRANSIT", line({ shippedQty: 4, receivedQty: 1 }), true),
    ).toBe(9);
    // Shipped in one go with fewer picked than asked for: the rest was never
    // going to follow.
    expect(
      comingUnits("IN_TRANSIT", line({ shippedQty: 4, receivedQty: 1 })),
    ).toBe(3);
  });

  it("counts nothing on a transfer that is finished or cancelled, and never less than nothing", () => {
    expect(comingUnits("RECEIVED", line({ shippedQty: 10 }))).toBe(0);
    expect(comingUnits("CANCELLED", line())).toBe(0);
    expect(
      comingUnits("IN_TRANSIT", line({ shippedQty: 10, receivedQty: 12 })),
    ).toBe(0);
  });
});

describe("Suggestions grouped by the location they come from", () => {
  const suggestion = (
    title: string,
    sourceId: string | null,
    quantity: number,
  ) => {
    const found = suggestTransfer(
      item({
        variantId: `gid://shopify/ProductVariant/${title}`,
        title,
        available: 10 - quantity - (sourceId ? 0 : 1),
        sources: sourceId
          ? [
              source(
                sourceId,
                sourceId === "w" ? "Warehouse" : "Back room",
                500,
              ),
            ]
          : [],
      }),
    );
    if (!found) throw new Error("expected a suggestion");
    return found;
  };

  it("makes one group per source, by name, with items by title, and keeps the items nobody can spare apart", () => {
    const grouped = groupSuggestionsBySource(
      [
        suggestion("Teapot", "w", 2),
        suggestion("Cup", null, 0),
        suggestion("Saucer", "b", 5),
        suggestion("Bowl", "w", 3),
      ],
      250,
    );

    expect(
      grouped.groups.map((group) => ({
        name: group.name,
        titles: group.lines.map((line) => line.title),
        units: group.units,
        more: group.more,
      })),
    ).toEqual([
      { name: "Back room", titles: ["Saucer"], units: 5, more: 0 },
      { name: "Warehouse", titles: ["Bowl", "Teapot"], units: 5, more: 0 },
    ]);
    expect(grouped.noSource.map((line) => line.title)).toEqual(["Cup"]);
  });

  it("holds a group to what one draft can take, and says how many items wait", () => {
    const grouped = groupSuggestionsBySource(
      [
        suggestion("C", "w", 1),
        suggestion("A", "w", 2),
        suggestion("B", "w", 4),
      ],
      2,
    );

    expect(grouped.groups).toHaveLength(1);
    expect(grouped.groups[0].lines.map((line) => line.title)).toEqual([
      "A",
      "B",
    ]);
    expect(grouped.groups[0].units).toBe(6);
    expect(grouped.groups[0].more).toBe(1);
  });
});
