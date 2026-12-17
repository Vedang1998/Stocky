/**
 * Labels for the items counted on a count: which labels a link to the Labels
 * page queues, which lines it reads, and what the page says about a run. How
 * a run is cut is covered in app/lib/labels/print-run.test.ts; the reads
 * themselves run against PostgreSQL, with two shops, in
 * scripts/tenant-enforcement/tests/stocktake-workflow.test.ts.
 */
import { describe, expect, it, vi } from "vitest";
import type { TenantDb } from "../tenant/tenant-db.server";
import {
  nextStocktakeLabelRun,
  stocktakeLabelSourceText,
  stocktakeLabelsHref,
  type StocktakeLabelSource,
} from "./stocktakes/stocktake-labels";
import { readStocktakeLabelRun } from "./stocktakes/stocktake-labels.server";

const ID = "clxstocktake0001abc12";
const variant = (n: number) => `gid://shopify/ProductVariant/${n}`;

interface CountedLine {
  shopifyVariantId: string;
  countedQty: number;
}

const counted = (n: number, countedQty: number): CountedLine => ({
  shopifyVariantId: variant(n),
  countedQty,
});

/**
 * A shop that has one count, or none. `lines` are its lines counted above
 * zero, in sheet order: the reader asks the database for nothing else.
 */
function shop(status: string | null, lines: CountedLine[] = []) {
  const db = {
    stocktake: {
      findFirst: vi.fn(async () => (status ? { id: ID, status } : null)),
    },
    stocktakeLineItem: {
      count: vi.fn(async () => lines.length),
      findMany: vi.fn(async (args: { skip: number; take: number }) =>
        lines.slice(args.skip, args.skip + args.take),
      ),
    },
  };
  return db as unknown as TenantDb & typeof db;
}

const run = (
  db: TenantDb,
  from: string | null = null,
  limits?: { variants: number; labels: number },
) => readStocktakeLabelRun(db, ID, from, limits);

describe("The labels a count asks for", () => {
  it("queues one label for every unit counted, in sheet order", async () => {
    const db = shop("COMPLETED", [counted(1, 12), counted(2, 3)]);

    expect(await run(db)).toEqual({
      ok: true,
      source: {
        stocktakeId: ID,
        open: false,
        first: 1,
        last: 2,
        total: 2,
        next: null,
        capped: 0,
      },
      items: [
        { variantId: variant(1), count: 12 },
        { variantId: variant(2), count: 3 },
      ],
    });
  });

  it("asks only for lines counted above zero, so an item not counted yet or counted as zero has no labels, and never reads the expected quantity", async () => {
    const db = shop("IN_PROGRESS", [counted(1, 4)]);

    await run(db);

    const where = { stocktakeId: ID, countedQty: { gt: 0 } };
    expect(db.stocktakeLineItem.count).toHaveBeenCalledWith({ where });
    expect(db.stocktakeLineItem.findMany).toHaveBeenCalledWith({
      where,
      select: { shopifyVariantId: true, countedQty: true },
      orderBy: { id: "asc" },
      skip: 0,
      take: 200,
    });
  });

  it("says a count is still open, so the page can say the labels are for what is counted so far", async () => {
    const open = await run(shop("IN_PROGRESS", [counted(1, 4)]));
    expect(open).toMatchObject({ ok: true, source: { open: true } });

    for (const status of ["COMPLETED", "CANCELLED"]) {
      const closed = await run(shop(status, [counted(1, 4)]));
      expect(closed).toMatchObject({ ok: true, source: { open: false } });
    }
  });

  it("has no labels for a count with no units counted, and says so", async () => {
    expect(await run(shop("IN_PROGRESS"))).toEqual({
      ok: false,
      message:
        "No units have been counted on that count, so it has none to label.",
    });
  });

  it("answers a count the shop does not have and a link it never gave out the same way, without reading lines", async () => {
    const refusal = {
      ok: false,
      message: "No count of this shop has those items.",
    };
    const none = shop(null);
    expect(await run(none)).toEqual(refusal);
    expect(none.stocktakeLineItem.count).not.toHaveBeenCalled();

    const db = shop("COMPLETED", [counted(1, 2)]);
    for (const from of ["x", "-1", "1.5", "12345678", " 1"]) {
      expect(await run(db, from)).toEqual(refusal);
    }
    expect(await readStocktakeLabelRun(db, "   ", null)).toEqual(refusal);
    expect(await readStocktakeLabelRun(db, `${ID}\u0000`, null)).toEqual(
      refusal,
    );
    expect(await readStocktakeLabelRun(db, "x".repeat(192), null)).toEqual(
      refusal,
    );
    expect(db.stocktakeLineItem.findMany).not.toHaveBeenCalled();

    // Past the last counted item: read, found empty, refused the same way.
    expect(await run(db, "1")).toEqual(refusal);
  });
});

describe("Print runs of a large count", () => {
  const lines = Array.from({ length: 5 }, (_, index) => counted(index + 1, 2));
  const limits = { variants: 2, labels: 100 };

  it("reads only the lines of the run asked for, and says where the next run starts", async () => {
    const db = shop("COMPLETED", lines);

    const first = await run(db, null, limits);
    expect(first).toMatchObject({
      ok: true,
      source: { first: 1, last: 2, total: 5, next: 2 },
      items: [{ variantId: variant(1) }, { variantId: variant(2) }],
    });

    const last = await run(db, "4", limits);
    expect(last).toMatchObject({
      ok: true,
      source: { first: 5, last: 5, total: 5, next: null },
      items: [{ variantId: variant(5), count: 2 }],
    });
    expect(db.stocktakeLineItem.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ skip: 4, take: 2 }),
    );
  });

  it("cuts an item counted above what one run holds at the limit, and counts it", async () => {
    const db = shop("COMPLETED", [counted(1, 250), counted(2, 1)]);

    expect(await run(db, null, limits)).toMatchObject({
      ok: true,
      source: { first: 1, last: 1, total: 2, next: 1, capped: 1 },
      items: [{ variantId: variant(1), count: 100 }],
    });
  });
});

describe("What the Labels page says about a count's run", () => {
  const SOURCE: StocktakeLabelSource = {
    stocktakeId: ID,
    open: false,
    first: 1,
    last: 3,
    total: 3,
    next: null,
    capped: 0,
  };

  it("says what was counted, for a count still open and for one that is closed", () => {
    expect(stocktakeLabelSourceText(SOURCE, 5000)).toBe(
      "One label is queued for every unit counted on this count. Change any number before printing.",
    );
    expect(stocktakeLabelSourceText({ ...SOURCE, open: true }, 5000)).toBe(
      "One label is queued for every unit counted on this count so far. Change any number before printing.",
    );
  });

  it("says which items a run holds when the count needs more than one, and offers the next", () => {
    const first = { ...SOURCE, last: 200, total: 340, next: 200 };

    expect(stocktakeLabelSourceText(first, 5000)).toBe(
      "One label is queued for every unit counted on this count. This print run holds items 1 to 200 of 340. Change any number before printing.",
    );
    expect(nextStocktakeLabelRun(first)).toEqual({
      href: `/app/labels?stocktake=${ID}&from=200`,
      text: "Next 140 items",
    });
    expect(nextStocktakeLabelRun(SOURCE)).toBeNull();
  });

  it("links to the Labels page with the count and, past the first run, where to start", () => {
    expect(stocktakeLabelsHref(ID)).toBe(`/app/labels?stocktake=${ID}`);
    expect(stocktakeLabelsHref("a b&c", 400)).toBe(
      "/app/labels?stocktake=a%20b%26c&from=400",
    );
  });
});
