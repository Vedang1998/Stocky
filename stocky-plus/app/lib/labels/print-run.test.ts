import { describe, expect, it } from "vitest";
import {
  cutLabelRun,
  LABEL_RUN_LIMITS,
  labelRunNotes,
  nextLabelRunText,
  readLabelRunStart,
  type LabelRunPosition,
} from "./print-run";

const variant = (n: number) => `gid://shopify/ProductVariant/${n}`;
const entries = (...units: number[]) =>
  units.map((count, index) => [variant(index + 1), count] as const);

const POSITION: LabelRunPosition = {
  first: 1,
  last: 3,
  total: 3,
  next: null,
  capped: 0,
};

describe("Where a print run starts", () => {
  it("starts at the first item when the address says nothing", () => {
    expect(readLabelRunStart(null)).toBe(0);
  });

  it("reads a whole number and nothing else", () => {
    expect(readLabelRunStart("200")).toBe(200);
    expect(readLabelRunStart("1234567")).toBe(1_234_567);
    for (const value of ["", "x", "-1", "1.5", "1e3", " 1", "12345678"]) {
      expect(readLabelRunStart(value)).toBeNull();
    }
  });
});

describe("Cutting a print run", () => {
  const limits = { variants: 3, labels: 10 };

  it("holds every item when they fit, and has no next run", () => {
    expect(cutLabelRun(entries(2, 3), 0, 2, limits)).toEqual({
      items: [
        { variantId: variant(1), count: 2 },
        { variantId: variant(2), count: 3 },
      ],
      position: { first: 1, last: 2, total: 2, next: null, capped: 0 },
    });
  });

  it("stops at the items one run holds and says where the next starts", () => {
    const run = cutLabelRun(entries(1, 1, 1, 1), 0, 4, limits);

    expect(run.items).toHaveLength(3);
    expect(run.position).toEqual({
      first: 1,
      last: 3,
      total: 4,
      next: 3,
      capped: 0,
    });
  });

  it("ends before the item that would take the run past its labels", () => {
    const run = cutLabelRun(entries(6, 4, 1), 0, 3, limits);

    expect(run.items.map((item) => item.count)).toEqual([6, 4]);
    expect(run.position).toMatchObject({ last: 2, next: 2 });
  });

  it("gives an item with more units than a run holds a run of its own, cut at the limit", () => {
    const first = cutLabelRun(entries(4, 25, 1), 0, 3, limits);
    expect(first.items).toEqual([{ variantId: variant(1), count: 4 }]);
    expect(first.position).toMatchObject({ last: 1, next: 1, capped: 0 });

    const second = cutLabelRun(entries(4, 25, 1).slice(1), 1, 3, limits);
    expect(second.items).toEqual([{ variantId: variant(2), count: 10 }]);
    expect(second.position).toEqual({
      first: 2,
      last: 2,
      total: 3,
      next: 2,
      capped: 1,
    });
  });

  it("numbers a later run from where it starts, whether it was given the rest of the items or only its own", () => {
    const rest = entries(1, 1, 1, 1, 1).slice(3);

    expect(cutLabelRun(rest, 3, 5, limits).position).toEqual({
      first: 4,
      last: 5,
      total: 5,
      next: null,
      capped: 0,
    });
    // A caller that read one run's worth of a longer document.
    expect(cutLabelRun(entries(1, 1, 1), 3, 9, limits).position).toEqual({
      first: 4,
      last: 6,
      total: 9,
      next: 6,
      capped: 0,
    });
  });

  it("takes the limits of the Labels page: 200 items and 5,000 labels", () => {
    expect(LABEL_RUN_LIMITS).toEqual({ variants: 200, labels: 5000 });
  });
});

describe("What the Labels page says about a run", () => {
  it("adds nothing for a document that fits in one run", () => {
    expect(labelRunNotes(POSITION, 5000)).toEqual([]);
  });

  it("says which items a run holds when the document needs more than one", () => {
    expect(
      labelRunNotes({ ...POSITION, last: 200, total: 1340, next: 200 }, 5000),
    ).toEqual(["This print run holds items 1 to 200 of 1,340."]);
    expect(
      labelRunNotes(
        { ...POSITION, first: 1201, last: 1340, total: 1340 },
        5000,
      ),
    ).toEqual(["This print run holds items 1,201 to 1,340 of 1,340."]);
  });

  it("says so when an item has more units than a run holds", () => {
    expect(labelRunNotes({ ...POSITION, capped: 1 }, 5000)).toEqual([
      "One item has more units than one print run holds, so 5,000 labels are queued for it.",
    ]);
    expect(labelRunNotes({ ...POSITION, capped: 2 }, 5000)).toEqual([
      "2 items have more units than one print run holds, so 5,000 labels are queued for each.",
    ]);
  });

  it("names the items left for the link to the next run", () => {
    expect(
      nextLabelRunText({ ...POSITION, last: 200, total: 340, next: 200 }),
    ).toBe("Next 140 items");
    expect(
      nextLabelRunText({ ...POSITION, last: 200, total: 201, next: 200 }),
    ).toBe("Next 1 item");
  });
});
