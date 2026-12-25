/**
 * Puts report rows in the order the merchant chose, for as many rows as the
 * page or the download shows.
 *
 * A report of a large shop has up to 750,000 rows but far fewer different
 * values in the sorted column, and comparing two texts the way a person would
 * ("Size 9" before "Size 10") is slow. So the different values are compared
 * once, rows are dealt into one group per value, and only the groups that
 * reach the wanted rows are put in order inside.
 */
import { toDecimal, type Decimal } from "../analytics/money";
import type { CellValue, ColumnKind, ReportData, ReportSort } from "./types";

export function isBlank(value: CellValue): value is null | "" {
  return value === null || value === "";
}

function comparator(
  kind: ColumnKind,
): (a: string | number | Decimal, b: string | number | Decimal) => number {
  if (kind === "text" || kind === "date") {
    const collator = new Intl.Collator("en", {
      numeric: kind === "text",
      sensitivity: "base",
    });
    return (a, b) => collator.compare(String(a), String(b));
  }
  return (a, b) => toDecimal(a).comparedTo(toDecimal(b));
}

/**
 * The place of each row's group: 0 for the values shown first, and one group
 * after all others for blank values, whichever the direction.
 */
function groupRows(
  kind: ColumnKind,
  values: readonly CellValue[],
  direction: ReportSort["direction"],
): { groupOf: Uint32Array; groupCount: number } {
  const distinct = new Map<string | number, number>();
  const samples: Array<string | number | Decimal> = [];
  const valueIndex = new Int32Array(values.length);
  values.forEach((value, row) => {
    if (isBlank(value)) {
      valueIndex[row] = -1;
      return;
    }
    const identity = typeof value === "number" ? value : String(value);
    let index = distinct.get(identity);
    if (index === undefined) {
      index = samples.push(value) - 1;
      distinct.set(identity, index);
    }
    valueIndex[row] = index;
  });

  const compare = comparator(kind);
  const factor = direction === "asc" ? 1 : -1;
  const ordered = samples
    .map((_, index) => index)
    .sort((a, b) => compare(samples[a], samples[b]) * factor);
  // Different texts can be equal here, such as "Blue" and "blue": one group.
  const groupOfValue = new Uint32Array(samples.length);
  let group = 0;
  ordered.forEach((index, place) => {
    if (place > 0 && compare(samples[ordered[place - 1]], samples[index]) !== 0) {
      group += 1;
    }
    groupOfValue[index] = group;
  });

  const blankGroup = samples.length > 0 ? group + 1 : 0;
  return {
    groupOf: Uint32Array.from(valueIndex, (index) =>
      index === -1 ? blankGroup : groupOfValue[index],
    ),
    groupCount: blankGroup + 1,
  };
}

/**
 * The rows from `start` up to `end` of the sorted report, or all of them.
 * Blank values go last in either direction, equal values are ordered by row
 * key, and `rows` is left as it is.
 */
export function sortRows<Row>(
  data: Pick<ReportData<Row>, "columns" | "rowKey">,
  rows: readonly Row[],
  sort: ReportSort,
  start = 0,
  end = rows.length,
): Row[] {
  const column = data.columns.find((c) => c.key === sort.key);
  if (!column) return rows.slice(start, end);

  const { groupOf, groupCount } = groupRows(
    column.kind,
    rows.map((row) => column.value(row)),
    sort.direction,
  );
  const groupStart = new Uint32Array(groupCount + 1);
  for (const group of groupOf) groupStart[group + 1] += 1;
  for (let group = 0; group < groupCount; group += 1) {
    groupStart[group + 1] += groupStart[group];
  }

  const wanted = new Map<number, Array<{ row: Row; key: string }>>();
  for (let group = 0; group < groupCount; group += 1) {
    if (groupStart[group] < end && groupStart[group + 1] > start) {
      wanted.set(group, []);
    }
  }
  rows.forEach((row, index) => {
    wanted.get(groupOf[index])?.push({ row, key: data.rowKey(row) });
  });

  const sorted: Row[] = [];
  let firstPlace: number | null = null;
  for (const [group, members] of wanted) {
    firstPlace ??= groupStart[group];
    members.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (const { row } of members) sorted.push(row);
  }
  const offset = firstPlace ?? 0;
  return sorted.slice(start - offset, end - offset);
}
