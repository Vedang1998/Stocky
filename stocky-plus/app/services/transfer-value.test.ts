/**
 * What the stock on its way between two locations is worth: which units
 * count as in transit, the arithmetic, the wording, and which transfers and
 * costs are read. The same reads run against PostgreSQL in
 * scripts/tenant-enforcement/tests/transfer-workflow.test.ts.
 */
import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import type { UnitCost } from "./stocktakes/stocktake-value.server";
import {
  transferInTransitQuantity,
  type TransferLineQuantities,
} from "./transfers/transfer-quantities";
import {
  inTransitValueLine,
  shopInTransitLine,
  type InTransitValue,
} from "./transfers/transfer-value";
import {
  IN_TRANSIT_LINE_LIMIT,
  getShopInTransitValue,
  getTransferInTransitValue,
  listTransferLineValues,
  sumInTransitValue,
} from "./transfers/transfer-value.server";

const variant = (n: number) => `gid://shopify/ProductVariant/${n}`;
const RED = variant(1);
const WHITE = variant(2);
const ROSE = variant(3);

const cost = (amount: string, currencyCode = "USD"): UnitCost => ({
  amount: new Prisma.Decimal(amount),
  currencyCode,
});

const quantities = (
  extra: Partial<TransferLineQuantities> = {},
): TransferLineQuantities => ({
  quantity: 10,
  pickedQty: 0,
  shippedQty: 10,
  receivedQty: 0,
  pendingReceiveQty: 0,
  rejectedQty: 0,
  returnedQty: 0,
  ...extra,
});

interface Line extends TransferLineQuantities {
  id: string;
  transferOrderId: string;
  shopifyVariantId: string;
}

const line = (
  id: string,
  shopifyVariantId: string,
  extra: Partial<Line> = {},
): Line => ({
  id,
  transferOrderId: "tr-1",
  shopifyVariantId,
  ...quantities(),
  ...extra,
});

const IN_TRANSIT = {
  id: "tr-1",
  status: "IN_TRANSIT",
  shopifyTransferId: null,
};

/** A database holding these transfer lines and these unit costs, by variant. */
function database(lines: Line[], costs: Record<string, UnitCost> = {}) {
  const findLines = vi.fn(
    async (query: { where?: { id?: { gt: string } }; take?: number }) => {
      const after = query.where?.id?.gt;
      const rest = lines
        .filter((each) => after === undefined || each.id > after)
        .sort((a, b) => (a.id < b.id ? -1 : 1));
      return query.take === undefined ? rest : rest.slice(0, query.take);
    },
  );
  const countLines = vi.fn(async () => lines.length);
  const findCosts = vi.fn(
    async (query: { where: { shopifyVariantGid: { in: string[] } } }) =>
      query.where.shopifyVariantGid.in.flatMap((gid) =>
        costs[gid]
          ? [
              {
                shopifyVariantGid: gid,
                unitCostAmount: costs[gid].amount,
                unitCostCurrencyCode: costs[gid].currencyCode,
              },
            ]
          : [],
      ),
  );
  return {
    findLines,
    countLines,
    findCosts,
    db: {
      transferLineItem: { findMany: findLines, count: countLines },
      shopifyInventoryItemFact: { findMany: findCosts },
    } as never,
  };
}

describe("Which units of a transfer are in transit", () => {
  it("is every shipped unit until something is received", () => {
    expect(transferInTransitQuantity("IN_TRANSIT", quantities())).toBe(10);
  });

  it("drops by the units in stock at the destination, rejected there, or put back at the source", () => {
    expect(
      transferInTransitQuantity(
        "IN_TRANSIT",
        quantities({ receivedQty: 3, rejectedQty: 2, returnedQty: 1 }),
      ),
    ).toBe(4);
  });

  it("still counts units counted in that have not been posted to stock", () => {
    expect(
      transferInTransitQuantity(
        "IN_TRANSIT",
        quantities({ receivedQty: 3, pendingReceiveQty: 5 }),
      ),
    ).toBe(7);
  });

  it("leaves out units that have not left the source yet", () => {
    expect(
      transferInTransitQuantity(
        "IN_TRANSIT",
        quantities({ quantity: 10, shippedQty: 4, pickedQty: 3 }),
      ),
    ).toBe(4);
  });

  it("reads a line shipped before shipments in parts from its picked units", () => {
    expect(
      transferInTransitQuantity(
        "IN_TRANSIT",
        quantities({ shippedQty: null, pickedQty: 8, receivedQty: 1 }),
      ),
    ).toBe(7);
    expect(
      transferInTransitQuantity(
        "IN_TRANSIT",
        quantities({ shippedQty: null, pickedQty: 0 }),
      ),
    ).toBe(10);
  });

  it("is nothing for a draft, a finished transfer and a cancelled one", () => {
    for (const status of ["DRAFT", "RECEIVED", "CANCELLED"]) {
      expect(transferInTransitQuantity(status, quantities()), status).toBe(0);
    }
  });

  it("never goes below zero", () => {
    expect(
      transferInTransitQuantity(
        "IN_TRANSIT",
        quantities({ receivedQty: 9, rejectedQty: 3 }),
      ),
    ).toBe(0);
  });
});

describe("Adding up the stock in transit", () => {
  it("is each line's units in transit at its unit cost", () => {
    expect(
      sumInTransitValue([
        { units: 4, unitCost: cost("4.250000") },
        { units: 6, unitCost: cost("12.500000") },
      ]),
    ).toEqual({
      units: 10,
      totals: [{ currencyCode: "USD", amount: "92" }],
      uncostedUnits: 0,
    });
  });

  it("does the arithmetic in decimals, exactly", () => {
    const value = sumInTransitValue([
      { units: 1, unitCost: cost("0.100000") },
      { units: 1, unitCost: cost("0.200000") },
      { units: 3, unitCost: cost("1.005000") },
    ]);

    expect(value.totals).toEqual([{ currencyCode: "USD", amount: "3.315" }]);
  });

  it("keeps a total far larger than a JavaScript number holds exactly", () => {
    const value = sumInTransitValue([
      { units: 1_000_000, unitCost: cost("99999999999999.999999") },
      { units: 1, unitCost: cost("0.000001") },
    ]);

    expect(value.totals[0].amount).toBe("99999999999999999999.000001");
  });

  it("counts the units of an item with no unit cost and leaves them out of the total", () => {
    expect(
      sumInTransitValue([
        { units: 4, unitCost: cost("4.25") },
        { units: 5, unitCost: null },
        { units: 1, unitCost: null },
      ]),
    ).toEqual({
      units: 10,
      totals: [{ currencyCode: "USD", amount: "17" }],
      uncostedUnits: 6,
    });
  });

  it("ignores lines with nothing in transit, whatever they cost", () => {
    expect(
      sumInTransitValue([
        { units: 0, unitCost: cost("1000") },
        { units: 0, unitCost: null },
      ]),
    ).toEqual({ units: 0, totals: [], uncostedUnits: 0 });
  });

  it("keeps a total of nothing for items that cost nothing, not an empty total", () => {
    expect(sumInTransitValue([{ units: 3, unitCost: cost("0") }])).toEqual({
      units: 3,
      totals: [{ currencyCode: "USD", amount: "0" }],
      uncostedUnits: 0,
    });
  });

  it("never adds one currency to another", () => {
    expect(
      sumInTransitValue([
        { units: 1, unitCost: cost("10", "USD") },
        { units: 2, unitCost: cost("3", "EUR") },
        { units: 1, unitCost: cost("2.5", "USD") },
      ]).totals,
    ).toEqual([
      { currencyCode: "EUR", amount: "6" },
      { currencyCode: "USD", amount: "12.5" },
    ]);
  });
});

describe("Saying what a transfer in transit is worth", () => {
  const worth = (extra: Partial<InTransitValue> = {}): InTransitValue => ({
    units: 62,
    totals: [{ currencyCode: "USD", amount: "1240" }],
    uncostedUnits: 0,
    ...extra,
  });

  it("gives the figure, the units it covers and the cost it is measured at", () => {
    expect(inTransitValueLine(worth())).toBe(
      "Value in transit: $1,240.00 for 62 units not yet in stock at the destination, at Shopify's unit cost as last synced.",
    );
    expect(inTransitValueLine(worth({ units: 1 }))).toBe(
      "Value in transit: $1,240.00 for 1 unit not yet in stock at the destination, at Shopify's unit cost as last synced.",
    );
  });

  it("says how many units are left out, in the singular and the plural", () => {
    expect(inTransitValueLine(worth({ uncostedUnits: 3 }))).toBe(
      "Value in transit: $1,240.00 for 59 of the 62 units not yet in stock at the destination, at Shopify's unit cost as last synced. 3 units have no unit cost in Shopify and are not in this figure.",
    );
    expect(inTransitValueLine(worth({ uncostedUnits: 1 }))).toBe(
      "Value in transit: $1,240.00 for 61 of the 62 units not yet in stock at the destination, at Shopify's unit cost as last synced. 1 unit has no unit cost in Shopify and is not in this figure.",
    );
  });

  it("gives no figure when no unit in transit has a cost", () => {
    expect(inTransitValueLine(worth({ totals: [], uncostedUnits: 62 }))).toBe(
      "Value in transit: not known. The 62 units not yet in stock at the destination have no unit cost in Shopify.",
    );
    expect(inTransitValueLine({ units: 1, totals: [], uncostedUnits: 1 })).toBe(
      "Value in transit: not known. The 1 unit not yet in stock at the destination has no unit cost in Shopify.",
    );
  });

  it("rounds to the currency's own decimals and names each currency", () => {
    expect(
      inTransitValueLine(
        worth({
          totals: [
            { currencyCode: "EUR", amount: "6.005" },
            { currencyCode: "USD", amount: "12.5" },
          ],
        }),
      ),
    ).toContain("Value in transit: €6.01 and $12.50 for 62 units");
  });

  it("says nothing when nothing is in transit", () => {
    expect(
      inTransitValueLine({ units: 0, totals: [], uncostedUnits: 0 }),
    ).toBeNull();
    expect(inTransitValueLine(null)).toBeNull();
  });
});

describe("Saying what the whole shop has in transit", () => {
  const worth = (extra: Partial<InTransitValue> = {}) => ({
    transferCount: 3,
    units: 62,
    totals: [{ currencyCode: "USD", amount: "1240" }],
    uncostedUnits: 0,
    ...extra,
  });

  it("gives the units, the transfers they are on and what they are worth", () => {
    expect(shopInTransitLine(worth())).toBe(
      "In transit: 62 units on 3 transfers, worth $1,240.00 at Shopify's unit cost as last synced.",
    );
    expect(
      shopInTransitLine({ ...worth({ units: 1 }), transferCount: 1 }),
    ).toBe(
      "In transit: 1 unit on 1 transfer, worth $1,240.00 at Shopify's unit cost as last synced.",
    );
  });

  it("says how many units the figure leaves out", () => {
    expect(shopInTransitLine(worth({ uncostedUnits: 3 }))).toBe(
      "In transit: 62 units on 3 transfers. 59 of them are worth $1,240.00 at Shopify's unit cost as last synced; 3 units have no unit cost in Shopify and are not in this figure.",
    );
  });

  it("gives no figure when no unit in transit has a cost", () => {
    expect(shopInTransitLine(worth({ totals: [], uncostedUnits: 62 }))).toBe(
      "In transit: 62 units on 3 transfers. Their value is not known: they have no unit cost in Shopify.",
    );
  });

  it("says nothing when nothing is in transit", () => {
    expect(
      shopInTransitLine(worth({ units: 0, totals: [], uncostedUnits: 0 })),
    ).toBeNull();
    expect(shopInTransitLine(null)).toBeNull();
  });

  it("says so when there is too much in transit to add up on the page", () => {
    expect(shopInTransitLine("TOO_MANY_LINES")).toBe(
      "In transit: too many items are in transit to add up their value here. Each transfer in transit shows its own.",
    );
  });

  it("says so when the figure could not be read", () => {
    expect(shopInTransitLine("UNAVAILABLE")).toBe(
      "In transit: the value could not be added up just now. Each transfer in transit shows its own.",
    );
  });
});

describe("Reading what one transfer has in transit", () => {
  it("values the lines of a transfer in transit at Shopify's unit costs", async () => {
    const { db, findLines } = database(
      [
        line("line-1", RED, { quantity: 4, shippedQty: 4, receivedQty: 1 }),
        line("line-2", WHITE, { quantity: 6, shippedQty: 6 }),
        line("line-3", ROSE, { quantity: 2, shippedQty: 2 }),
      ],
      { [RED]: cost("4.25"), [WHITE]: cost("12.5") },
    );

    expect(await getTransferInTransitValue(db, IN_TRANSIT)).toEqual({
      units: 11,
      totals: [{ currencyCode: "USD", amount: "87.75" }],
      uncostedUnits: 2,
    });
    expect(findLines).toHaveBeenCalledWith(
      expect.objectContaining({ where: { transferOrderId: "tr-1" } }),
    );
  });

  it.each(["DRAFT", "RECEIVED", "CANCELLED"])(
    "reads nothing for a transfer that is %s",
    async (status) => {
      const { db, findLines, findCosts } = database([line("line-1", RED)]);

      expect(
        await getTransferInTransitValue(db, { ...IN_TRANSIT, status }),
      ).toBeNull();
      expect(findLines).not.toHaveBeenCalled();
      expect(findCosts).not.toHaveBeenCalled();
    },
  );

  it("reads nothing for a transfer Shopify moves itself: ProPo does not know what has arrived", async () => {
    const { db, findLines } = database([line("line-1", RED)]);

    expect(
      await getTransferInTransitValue(db, {
        ...IN_TRANSIT,
        shopifyTransferId: "gid://shopify/InventoryTransfer/1",
      }),
    ).toBeNull();
    expect(findLines).not.toHaveBeenCalled();
  });

  it("looks up the cost of only the items that have units in transit", async () => {
    const { db, findCosts } = database([
      line("line-1", RED, { receivedQty: 10 }),
      line("line-2", WHITE),
    ]);

    await getTransferInTransitValue(db, IN_TRANSIT);

    expect(findCosts).toHaveBeenCalledTimes(1);
    expect(findCosts.mock.calls[0][0].where.shopifyVariantGid.in).toEqual([
      WHITE,
    ]);
  });
});

describe("Valuing each line for the transfer report", () => {
  it("gives the units in transit, the unit cost and the exact value of each line that has any", async () => {
    const lines = [
      line("line-1", RED, { quantity: 4, shippedQty: 4, receivedQty: 1 }),
      line("line-2", WHITE, { receivedQty: 10 }),
      line("line-3", ROSE, { quantity: 2, shippedQty: 2 }),
    ];
    const { db } = database(lines, { [RED]: cost("4.255") });

    const values = await listTransferLineValues(db, IN_TRANSIT, lines);

    expect([...values.keys()]).toEqual(["line-1", "line-3"]);
    expect(values.get("line-1")).toMatchObject({ units: 3, value: "12.765" });
    expect(values.get("line-1")!.unitCost!.amount.toFixed()).toBe("4.255");
    expect(values.get("line-3")).toEqual({
      units: 2,
      unitCost: null,
      value: null,
    });
  });

  it("is empty, and reads no cost, for a transfer that is not in transit", async () => {
    const lines = [line("line-1", RED)];
    const { db, findCosts } = database(lines, { [RED]: cost("4.25") });

    expect(
      (
        await listTransferLineValues(
          db,
          { ...IN_TRANSIT, status: "RECEIVED" },
          lines,
        )
      ).size,
    ).toBe(0);
    expect(findCosts).not.toHaveBeenCalled();
  });
});

describe("Reading what the whole shop has in transit", () => {
  it("asks only for lines of transfers in transit that ProPo moves", async () => {
    const { db, findLines, countLines } = database([]);

    expect(await getShopInTransitValue(db)).toBeNull();
    const where = {
      transferOrder: { status: "IN_TRANSIT", shopifyTransferId: null },
    };
    expect(countLines).toHaveBeenCalledWith({ where });
    // Nothing in transit: one count and no read of lines or costs.
    expect(findLines).not.toHaveBeenCalled();
  });

  it("adds up every transfer in transit and counts the ones with units on the way", async () => {
    const { db } = database(
      [
        line("line-1", RED, { quantity: 4, shippedQty: 4 }),
        line("line-2", WHITE, {
          transferOrderId: "tr-2",
          quantity: 6,
          shippedQty: 6,
          receivedQty: 2,
        }),
        // Everything on this transfer has arrived; it is not closed yet.
        line("line-3", RED, { transferOrderId: "tr-3", receivedQty: 10 }),
        line("line-4", ROSE, { transferOrderId: "tr-2" }),
      ],
      { [RED]: cost("4.25"), [WHITE]: cost("12.5") },
    );

    expect(await getShopInTransitValue(db)).toEqual({
      transferCount: 2,
      units: 18,
      totals: [{ currencyCode: "USD", amount: "67" }],
      uncostedUnits: 10,
    });
  });

  it("reads a long list in several pages and gets the same answer", async () => {
    const lines = Array.from({ length: 4_500 }, (_, index) =>
      line(`line-${String(index).padStart(5, "0")}`, variant(index % 7), {
        transferOrderId: `tr-${index % 40}`,
        quantity: 2,
        shippedQty: 2,
      }),
    );
    const costs = Object.fromEntries(
      Array.from({ length: 7 }, (_, n) => [variant(n), cost("1.5")]),
    );
    const { db, findLines } = database(lines, costs);

    expect(await getShopInTransitValue(db)).toEqual({
      transferCount: 40,
      units: 9_000,
      totals: [{ currencyCode: "USD", amount: "13500" }],
      uncostedUnits: 0,
    });
    expect(findLines.mock.calls.map(([query]) => query.take)).toEqual([
      2_000, 2_000, 2_000,
    ]);
    expect(findLines.mock.calls.map(([query]) => query.where?.id?.gt)).toEqual([
      undefined,
      "line-01999",
      "line-03999",
    ]);
  });

  it("does not add up more lines than its limit, and says so", async () => {
    const { db, findLines } = database([
      line("line-1", RED),
      line("line-2", WHITE),
      line("line-3", ROSE),
    ]);

    expect(await getShopInTransitValue(db, { lineLimit: 2 })).toBe(
      "TOO_MANY_LINES",
    );
    expect(findLines).not.toHaveBeenCalled();
    expect(await getShopInTransitValue(db, { lineLimit: 3 })).toMatchObject({
      units: 30,
    });
  });

  it("adds up to 10,000 lines when the list gives no limit of its own, and one line more is too many (SEC182-N2)", async () => {
    expect(IN_TRANSIT_LINE_LIMIT).toBe(10_000);
    const { db, findLines, countLines } = database([line("line-1", RED)]);

    countLines.mockResolvedValueOnce(10_001);
    expect(await getShopInTransitValue(db)).toBe("TOO_MANY_LINES");
    expect(findLines).not.toHaveBeenCalled();

    countLines.mockResolvedValueOnce(10_000);
    expect(await getShopInTransitValue(db)).toMatchObject({ transferCount: 1 });
    expect(findLines).toHaveBeenCalledTimes(1);
  });
});
