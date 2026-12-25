import { describe, expect, it } from "vitest";
import { Decimal, toDecimal } from "../analytics/money";
import { sortRows } from "./sort-rows";
import type { CellValue, ColumnKind, ReportColumn } from "./types";

type Row = { id: string } & Record<ColumnKind, CellValue>;

const KINDS: ColumnKind[] = ["text", "date", "integer", "money", "percent"];
const columns: ReportColumn<Row>[] = KINDS.map((kind) => ({
  key: kind,
  label: kind,
  kind,
  value: (row) => row[kind],
}));
const data = { columns, rowKey: (row: Row) => row.id };

const TEXTS = ["Size 10", "size 9", "Size 9", "SIZE 2", "Café", "cafe", "Ö", "", null, "10", "9"];
const DATES = ["2026-11-01", "2026-02-10", "2025-12-31", null];
const INTEGERS = [0, -0, 5, -3, 12, 120, null];
const MONEY = ["9.99", "100.00", "100", "0.1", "-2.5", "0"];

/** Rows that repeat few values in every column, in an unsorted key order. */
const rows: Row[] = Array.from({ length: 400 }, (_, i) => ({
  id: `row-${(i * 7919) % 400}`,
  text: TEXTS[(i * 5) % TEXTS.length],
  date: DATES[(i * 3) % DATES.length],
  integer: INTEGERS[(i * 11) % INTEGERS.length],
  money: i % 9 === 0 ? null : new Decimal(MONEY[(i * 13) % MONEY.length]),
  percent: i % 2 === 0 ? new Decimal(i % 10).dividedBy(3) : i % 10,
}));

/** The order written as one plain comparison of two rows. */
function plainOrder(kind: ColumnKind, direction: "asc" | "desc"): string[] {
  const blank = (value: CellValue) => value === null || value === "";
  const compare = (a: CellValue, b: CellValue) =>
    kind === "text" || kind === "date"
      ? String(a).localeCompare(String(b), "en", {
          numeric: kind === "text",
          sensitivity: "base",
        })
      : toDecimal(a ?? 0).comparedTo(toDecimal(b ?? 0));
  return [...rows]
    .sort((a, b) => {
      const [x, y] = [a[kind], b[kind]];
      if (blank(x) !== blank(y)) return blank(x) ? 1 : -1;
      const compared = blank(x) ? 0 : compare(x, y);
      if (compared !== 0) return direction === "asc" ? compared : -compared;
      return a.id < b.id ? -1 : 1;
    })
    .map((row) => row.id);
}

describe("sortRows on many rows with few different values", () => {
  const cases = KINDS.flatMap((kind) =>
    (["asc", "desc"] as const).map((direction) => ({ kind, direction })),
  );

  it.each(cases)("puts $kind $direction in the plain order", ({ kind, direction }) => {
    const sorted = sortRows(data, rows, { key: kind, direction });
    expect(sorted.map((row) => row.id)).toEqual(plainOrder(kind, direction));
  });

  it.each(cases)(
    "returns any page of $kind $direction as that part of the whole order",
    ({ kind, direction }) => {
      const whole = plainOrder(kind, direction);
      for (let start = 0; start <= rows.length; start += 50) {
        const page = sortRows(data, rows, { key: kind, direction }, start, start + 50);
        expect(page.map((row) => row.id)).toEqual(whole.slice(start, start + 50));
      }
    },
  );

  it("handles no rows, and rows that are all blank", () => {
    const sort = { key: "text", direction: "asc" } as const;
    expect(sortRows(data, [], sort, 0, 50)).toEqual([]);
    const blanks = rows.slice(0, 3).map((row) => ({ ...row, text: null }));
    expect(sortRows(data, blanks, sort, 1, 3).map((row) => row.id)).toEqual(
      blanks.map((row) => row.id).sort().slice(1, 3),
    );
  });
});
