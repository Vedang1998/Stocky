/**
 * Labels for a transfer's items: which labels a link to the Labels page
 * queues, how they are cut into print runs, and what the page says about a
 * run. The reads themselves run against PostgreSQL, with two shops, in
 * scripts/tenant-enforcement/tests/transfer-workflow.test.ts.
 */
import { describe, expect, it, vi } from "vitest";
import type { TenantDb } from "../tenant/tenant-db.server";
import {
  nextTransferLabelRun,
  transferLabelSourceText,
  transferLabelsHref,
  type TransferLabelSource,
} from "./transfers/transfer-labels";
import { readTransferLabelRun } from "./transfers/transfer-labels.server";

const ID = "clxtransfer0001abc123";
const variant = (n: number) => `gid://shopify/ProductVariant/${n}`;

interface Line {
  shopifyVariantId: string;
  quantity: number;
  pickedQty: number;
  shippedQty: number | null;
}

const line = (
  n: number,
  quantity: number,
  rest: Partial<Omit<Line, "shopifyVariantId" | "quantity">> = {},
): Line => ({
  shopifyVariantId: variant(n),
  quantity,
  pickedQty: 0,
  shippedQty: null,
  ...rest,
});

/** A shop that has one transfer, or none. */
function shop(
  transfer: { status: string; shipsInParts?: boolean } | null,
  lines: Line[] = [],
) {
  const db = {
    transferOrder: {
      findFirst: vi.fn(async () =>
        transfer ? { id: ID, shipsInParts: false, ...transfer } : null,
      ),
    },
    transferLineItem: {
      findFirst: vi.fn(async () =>
        lines.some((row) => row.shippedQty === null) ? { id: "line" } : null,
      ),
      findMany: vi.fn(async () => lines),
    },
  };
  return db as unknown as TenantDb & typeof db;
}

const run = (
  db: TenantDb,
  from: string | null = null,
  limits?: { variants: number; labels: number },
) => readTransferLabelRun(db, ID, from, limits);

describe("The labels a transfer asks for", () => {
  it("queues one label for every unit asked for on a draft, in the order the items were added", async () => {
    const db = shop({ status: "DRAFT" }, [
      line(2, 5),
      // Picked so far; the draft still asks for 8.
      line(1, 8, { pickedQty: 3 }),
    ]);

    expect(await run(db)).toEqual({
      ok: true,
      source: {
        transferId: ID,
        draft: true,
        first: 1,
        last: 2,
        total: 2,
        next: null,
        capped: 0,
      },
      items: [
        { variantId: variant(2), count: 5 },
        { variantId: variant(1), count: 8 },
      ],
    });
    expect(db.transferOrder.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: ID } }),
    );
    expect(db.transferLineItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { transferOrderId: ID },
        orderBy: { id: "asc" },
      }),
    );
  });

  it("queues the units that left the source once the transfer has shipped", async () => {
    const db = shop({ status: "IN_TRANSIT" }, [
      // Shipped short: 6 of 10 were picked.
      line(1, 10, { pickedQty: 6 }),
      // Shipped whole, before picked units were kept apart.
      line(2, 4),
      line(3, 9, { pickedQty: 9, shippedQty: 7 }),
    ]);

    expect(await run(db)).toMatchObject({
      ok: true,
      source: { draft: false, total: 3 },
      items: [
        { variantId: variant(1), count: 6 },
        { variantId: variant(2), count: 4 },
        { variantId: variant(3), count: 7 },
      ],
    });
  });

  it("leaves out an item that has not shipped yet on a transfer that ships in parts", async () => {
    const lines = [
      line(1, 10, { shippedQty: 4 }),
      line(2, 5, { shippedQty: 0 }),
    ];

    expect(
      await run(shop({ status: "IN_TRANSIT", shipsInParts: true }, lines)),
    ).toMatchObject({
      ok: true,
      source: { total: 1 },
      items: [{ variantId: variant(1), count: 4 }],
    });
    expect(
      await run(shop({ status: "RECEIVED", shipsInParts: true }, lines)),
    ).toMatchObject({ items: [{ variantId: variant(1), count: 4 }] });
  });

  it("queues an item that is on two lines once, with the units of both", async () => {
    const db = shop({ status: "DRAFT" }, [line(1, 2), line(2, 1), line(1, 3)]);

    expect(await run(db)).toMatchObject({
      source: { total: 2 },
      items: [
        { variantId: variant(1), count: 5 },
        { variantId: variant(2), count: 1 },
      ],
    });
  });

  it("has no labels for a cancelled transfer or one that has shipped nothing, and says which", async () => {
    expect(await run(shop({ status: "CANCELLED" }, [line(1, 5)]))).toEqual({
      ok: false,
      message: "That transfer was cancelled, so it has no units to label.",
    });
    expect(
      await run(
        shop({ status: "IN_TRANSIT", shipsInParts: true }, [
          line(1, 5, { shippedQty: 0 }),
        ]),
      ),
    ).toEqual({
      ok: false,
      message:
        "That transfer has shipped no units yet, so it has none to label.",
    });
    expect(await run(shop({ status: "DRAFT" }, []))).toMatchObject({
      ok: false,
    });
  });

  it("answers a transfer the shop does not have and a link it never gave out the same way, without reading lines", async () => {
    const refusal = {
      ok: false,
      message: "No transfer of this shop has those items.",
    };
    const none = shop(null);
    expect(await run(none)).toEqual(refusal);
    expect(none.transferLineItem.findMany).not.toHaveBeenCalled();

    const db = shop({ status: "DRAFT" }, [line(1, 2)]);
    for (const from of ["x", "-1", "1.5", "12345", " 1", "1"]) {
      expect(await run(db, from)).toEqual(refusal);
    }
    expect(await readTransferLabelRun(db, "   ", null)).toEqual(refusal);
    expect(await readTransferLabelRun(db, `${ID}\u0000`, null)).toEqual(
      refusal,
    );
    expect(await readTransferLabelRun(db, "x".repeat(192), null)).toEqual(
      refusal,
    );
  });
});

describe("Print runs of a large transfer", () => {
  const five = shop({ status: "DRAFT" }, [
    line(1, 2),
    line(2, 2),
    line(3, 2),
    line(4, 2),
    line(5, 2),
  ]);

  it("holds as many items as the Labels page takes and says where the next run starts", async () => {
    const limits = { variants: 2, labels: 100 };

    expect(await run(five, null, limits)).toMatchObject({
      source: { first: 1, last: 2, total: 5, next: 2 },
      items: [{ variantId: variant(1) }, { variantId: variant(2) }],
    });
    expect(await run(five, "2", limits)).toMatchObject({
      source: { first: 3, last: 4, total: 5, next: 4 },
      items: [{ variantId: variant(3) }, { variantId: variant(4) }],
    });
    expect(await run(five, "4", limits)).toMatchObject({
      source: { first: 5, last: 5, total: 5, next: null },
      items: [{ variantId: variant(5), count: 2 }],
    });
  });

  it("ends a run before the item that would take it past the labels one run holds", async () => {
    const limits = { variants: 10, labels: 5 };

    expect(await run(five, null, limits)).toMatchObject({
      source: { first: 1, last: 2, next: 2, capped: 0 },
      items: [
        { variantId: variant(1), count: 2 },
        { variantId: variant(2), count: 2 },
      ],
    });
  });

  it("gives an item with more units than a run holds a run of its own, cut at the limit, and counts it", async () => {
    const db = shop({ status: "DRAFT" }, [line(1, 3), line(2, 50), line(3, 1)]);
    const limits = { variants: 10, labels: 5 };

    expect(await run(db, null, limits)).toMatchObject({
      source: { first: 1, last: 1, next: 1, capped: 0 },
      items: [{ variantId: variant(1), count: 3 }],
    });
    expect(await run(db, "1", limits)).toMatchObject({
      source: { first: 2, last: 2, next: 2, capped: 1 },
      items: [{ variantId: variant(2), count: 5 }],
    });
    expect(await run(db, "2", limits)).toMatchObject({
      source: { first: 3, last: 3, next: null, capped: 0 },
      items: [{ variantId: variant(3), count: 1 }],
    });
  });

  it("takes the limits of the Labels page when none are given: 200 items and 5,000 labels", async () => {
    const many = shop(
      { status: "DRAFT" },
      Array.from({ length: 450 }, (_, index) => line(index + 1, 1)),
    );

    const first = await run(many);
    expect(first).toMatchObject({
      source: { first: 1, last: 200, total: 450, next: 200 },
    });
    expect(first.ok && first.items).toHaveLength(200);
    expect(await run(many, "400")).toMatchObject({
      source: { first: 401, last: 450, next: null },
    });

    const heavy = shop({ status: "DRAFT" }, [line(1, 4_000), line(2, 1_001)]);
    expect(await run(heavy)).toMatchObject({
      source: { last: 1, next: 1 },
      items: [{ variantId: variant(1), count: 4_000 }],
    });
  });
});

describe("What the Labels page says about a run", () => {
  const source = (change: Partial<TransferLabelSource> = {}) => ({
    transferId: ID,
    draft: false,
    first: 1,
    last: 3,
    total: 3,
    next: null,
    capped: 0,
    ...change,
  });

  it("says what was counted, for a draft and for a transfer that has shipped", () => {
    expect(transferLabelSourceText(source({ draft: true }), 5_000)).toBe(
      "One label is queued for every unit asked for on this draft transfer. Change any number before printing.",
    );
    expect(transferLabelSourceText(source(), 5_000)).toBe(
      "One label is queued for every unit this transfer has shipped. Change any number before printing.",
    );
  });

  it("says which items a run holds when the transfer needs more than one, and offers the next", () => {
    const first = source({ last: 200, total: 1_340, next: 200 });
    expect(transferLabelSourceText(first, 5_000)).toBe(
      "One label is queued for every unit this transfer has shipped. This print run holds items 1 to 200 of 1,340. Change any number before printing.",
    );
    expect(nextTransferLabelRun(first)).toEqual({
      href: `/app/labels?transfer=${ID}&from=200`,
      text: "Next 1,140 items",
    });

    const last = source({ first: 1_340, last: 1_340, total: 1_340 });
    expect(transferLabelSourceText(last, 5_000)).toContain(
      "This print run holds items 1,340 to 1,340 of 1,340.",
    );
    expect(nextTransferLabelRun(last)).toBeNull();
    expect(
      nextTransferLabelRun(source({ last: 2, total: 3, next: 2 })),
    ).toMatchObject({ text: "Next 1 item" });
  });

  it("says so when an item has more units than a run holds", () => {
    expect(transferLabelSourceText(source({ capped: 1 }), 5_000)).toContain(
      "One item has more units than one print run holds, so 5,000 labels are queued for it.",
    );
    expect(transferLabelSourceText(source({ capped: 2 }), 5_000)).toContain(
      "2 items have more units than one print run holds, so 5,000 labels are queued for each.",
    );
  });

  it("links to the Labels page with the transfer and, past the first run, where to start", () => {
    expect(transferLabelsHref(ID)).toBe(`/app/labels?transfer=${ID}`);
    expect(transferLabelsHref(ID, 200)).toBe(
      `/app/labels?transfer=${ID}&from=200`,
    );
    expect(transferLabelsHref("a b&c")).toBe("/app/labels?transfer=a%20b%26c");
  });
});
