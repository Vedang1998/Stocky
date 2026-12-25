import { describe, expect, it } from "vitest";
import {
  LINES_PER_PAGE,
  matchingLines,
  pageCount,
  pageOfLine,
} from "./line-pages";

const line = (id: string, over: object = {}) => ({
  id,
  name: `Sock ${id}`,
  sku: null,
  vendorSku: null,
  barcode: null,
  note: null,
  missingCost: false,
  ...over,
});

describe("finding a line on a long order", () => {
  const lines = [
    line("1", { name: "Trail Shoe - 9", sku: "TS-9" }),
    line("2", { name: "Trail Sock - M", vendorSku: "ACME-77" }),
    line("3", { barcode: "5012345678900", note: "Torn boxes last time" }),
    line("4", { missingCost: true }),
  ];
  const found = (query: string) =>
    matchingLines(lines, query).map(({ id }) => id);

  it("matches name, SKU, supplier SKU, barcode and note, whatever the case", () => {
    expect(found("trail")).toEqual(["1", "2"]);
    expect(found("ts-9")).toEqual(["1"]);
    expect(found("acme-77")).toEqual(["2"]);
    expect(found("5012345678900")).toEqual(["3"]);
    expect(found("torn")).toEqual(["3"]);
  });

  it("needs every word, in any order", () => {
    expect(found(" M  trail ")).toEqual(["2"]);
    expect(found("trail boxes")).toEqual([]);
  });

  it("finds the lines without a cost", () => {
    expect(found("no cost")).toEqual(["4"]);
    expect(found("No cost on file")).toEqual(["4"]);
  });

  it("keeps every line for an empty search", () => {
    expect(found("  ")).toEqual(["1", "2", "3", "4"]);
  });
});

describe("pages of lines", () => {
  const lines = Array.from({ length: LINES_PER_PAGE + 1 }, (_, index) =>
    line(String(index)),
  );

  it("counts pages, one when there is nothing", () => {
    expect(pageCount(0)).toBe(1);
    expect(pageCount(LINES_PER_PAGE)).toBe(1);
    expect(pageCount(lines.length)).toBe(2);
  });

  it("gives the page a line is on, and the first for an unknown one", () => {
    expect(pageOfLine(lines, String(LINES_PER_PAGE - 1))).toBe(1);
    expect(pageOfLine(lines, String(LINES_PER_PAGE))).toBe(2);
    expect(pageOfLine(lines, "gone")).toBe(1);
    expect(pageOfLine(lines, null)).toBe(1);
  });
});
