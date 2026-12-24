import { useEffect, useRef } from "react";
import { useNavigate } from "react-router";
import {
  LineTable,
  type ColumnSort,
  type LineColumn,
} from "../lines/LineTable";
import {
  nextSort,
  reportQuery,
  type ReportLinkState,
} from "../../lib/reports/links";
import { EMPTY_CELL } from "../../lib/reports/cells";
import { phoneCard } from "../../lib/reports/phone-card";
import type { ReportPage } from "../../lib/reports/registry.server";
import type {
  ColumnKind,
  ReportEmptyState,
  ReportSort,
} from "../../lib/reports/types";

type Props = Pick<ReportPage, "columns" | "table"> & {
  screenFirst?: readonly string[];
  basePath: string;
  linkState: ReportLinkState;
  filtered: boolean;
  usesDateRange: boolean;
  empty?: ReportEmptyState;
};

function headerFormat(kind: ColumnKind): "numeric" | "currency" | "base" {
  if (kind === "money") return "currency";
  return kind === "integer" || kind === "percent" ? "numeric" : "base";
}

export function ReportTable({
  columns,
  screenFirst = [],
  table,
  basePath,
  linkState,
  filtered,
  usesDateRange,
  empty,
}: Props) {
  const href = (overrides: Parameters<typeof reportQuery>[1]) =>
    `${basePath}?${reportQuery(linkState, overrides)}`;

  if (table.totalRows === 0) {
    const widest = "last_365_days";
    const canWiden =
      usesDateRange &&
      empty?.widenRange !== false &&
      linkState.range.preset !== widest;
    return (
      <s-stack direction="block" gap="base">
        <s-heading>Nothing to show yet</s-heading>
        <s-paragraph>
          {empty?.text ??
            (usesDateRange
              ? canWiden
                ? "No records match these dates. Try a longer date range."
                : "There is nothing to report yet. This fills in as your orders and stock are imported from Shopify."
              : "No records match these settings. Change the options above, or check back after your next sync.")}
        </s-paragraph>
        {canWiden && (
          <s-link
            href={`${basePath}?${reportQuery(
              {
                ...linkState,
                range: { ...linkState.range, preset: widest },
              },
              { page: 1 },
            )}`}
          >
            Show the last 365 days
          </s-link>
        )}
      </s-stack>
    );
  }
  if (table.filteredRows === 0) {
    return (
      <s-stack direction="block" gap="base">
        <s-paragraph>No rows match your filters or search.</s-paragraph>
        {filtered && (
          <s-link
            href={`${basePath}?${reportQuery({ ...linkState, facets: {}, search: "", page: 1 })}`}
          >
            Clear filters and search
          </s-link>
        )}
      </s-stack>
    );
  }

  const firstRow = (table.page - 1) * table.pageSize + 1;
  const lastRow = firstRow + table.rows.length - 1;
  const hasPrevious = table.page > 1;
  const hasNext = table.page < table.pageCount;

  const sortOf = (column: Props["columns"][number]): ColumnSort => {
    const next = nextSort(table.sort, column);
    return {
      href: href({ sort: next }),
      state: table.sort.key === column.key ? table.sort.direction : null,
      accessibilityLabel: `Sort by ${column.label}, ${
        next.direction === "asc" ? "ascending" : "descending"
      }`,
    };
  };

  // On a phone each row is a card named by its product (or first label), with
  // three figures; see phoneCard. The computer table lists every column except
  // variant and SKU of a product, which sit under its name.
  const card = phoneCard(columns, table.sort);
  const indexOf = (key: string) => columns.findIndex((c) => c.key === key);
  const nameIndex = indexOf(card.nameKey);
  const nameColumn = columns[nameIndex];
  // The report's headline figures come right after the name on screen, so they
  // stay in view on a wide report. Only the on-screen order moves; the CSV
  // keeps the report's column order.
  const shown = columns.filter(
    (column) =>
      column.key !== card.nameKey && !card.foldedKeys.includes(column.key),
  );
  const first = screenFirst.flatMap((key) =>
    shown.filter((column) => column.key === key),
  );
  const lineColumns: LineColumn<(typeof table.rows)[number]>[] = [
    ...first,
    ...shown.filter((column) => !first.includes(column)),
  ].map((column) => ({
    key: column.key,
    label: column.label,
    format: headerFormat(column.kind),
    sort: sortOf(column),
    render: (row) => row.cells[indexOf(column.key)],
    phone: card.figureKeys.includes(column.key) ? "key" : "more",
  }));
  const subtitleOf = (row: (typeof table.rows)[number], keys: string[]) =>
    keys
      .map((key) => row.cells[indexOf(key)])
      .filter((cell) => cell !== "" && cell !== EMPTY_CELL)
      .join(" · ") || null;
  const phoneOnlyKeys = card.subtitleKeys.filter(
    (key) => !card.foldedKeys.includes(key),
  );

  return (
    <s-stack direction="block" gap="base">
      {/* Variant and SKU have no column on a computer, so the pick list that a
          phone needs is on every screen: it sorts by any column. */}
      <s-box maxInlineSize="360px">
        <SortPicker columns={columns} sort={table.sort} href={href} />
      </s-box>
      <LineTable
        rows={table.rows}
        rowKey={(row) => row.key}
        product={(row) => ({
          name: row.cells[nameIndex],
          // Variant and SKU sit under the name on every screen; the location
          // keeps its own column on a computer, so it is added on a phone only.
          subtitle: subtitleOf(row, card.foldedKeys),
          phoneSubtitle: subtitleOf(row, phoneOnlyKeys),
        })}
        productLabel={nameColumn.label}
        productSort={sortOf(nameColumn)}
        showPhoto={false}
        // A product name needs room to wrap in words; other names (a PO number) do not.
        productMinWidth={card.nameKey === "product" ? "150px" : "0px"}
        columns={lineColumns}
      />
      <s-stack direction="inline" gap="base" alignItems="center">
        <s-button
          href={hasPrevious ? href({ page: table.page - 1 }) : undefined}
          disabled={!hasPrevious}
          variant="secondary"
        >
          Previous
        </s-button>
        <s-button
          href={hasNext ? href({ page: table.page + 1 }) : undefined}
          disabled={!hasNext}
          variant="secondary"
        >
          Next
        </s-button>
        <s-text>
          Rows {firstRow.toLocaleString("en-US")}–
          {lastRow.toLocaleString("en-US")} of{" "}
          {table.filteredRows.toLocaleString("en-US")}
          {table.filteredRows !== table.totalRows &&
            ` (filtered from ${table.totalRows.toLocaleString("en-US")})`}
          . Page {table.page} of {table.pageCount}.
        </s-text>
      </s-stack>
    </s-stack>
  );
}

/** A pick list that sorts by any column: phones have no header to tap, and variant and SKU have no column on a computer. */
function SortPicker({
  columns,
  sort,
  href,
}: {
  columns: Props["columns"];
  sort: ReportSort;
  href: (overrides: { sort: ReportSort }) => string;
}) {
  const ref = useRef<HTMLElementTagNameMap["s-select"]>(null);
  const navigate = useNavigate();
  const options = columns.flatMap((column) =>
    (["asc", "desc"] as const).map((direction) => ({
      value: `${column.key}|${direction}`,
      label: `${column.label}, ${sortWords(column.kind, direction)}`,
    })),
  );
  const current = `${sort.key}|${sort.direction}`;
  useEffect(() => {
    // Once picked, the element ignores a changed attribute (such as after Back).
    if (ref.current) ref.current.value = current;
  }, [current]);
  useEffect(() => {
    // React 18 does not pass a Polaris element's change event to onChange.
    const select = ref.current;
    if (!select) return;
    const changed = () => {
      const [key, direction] = String(select.value).split("|");
      if (direction === "asc" || direction === "desc") {
        // Stay put, so the rows are in view after the page loads.
        navigate(href({ sort: { key, direction } }), {
          preventScrollReset: true,
        });
      }
    };
    select.addEventListener("change", changed);
    return () => select.removeEventListener("change", changed);
  });
  return (
    <s-select
      ref={ref}
      label="Sort rows by"
      value={`${sort.key}|${sort.direction}`}
    >
      {options.map((option) => (
        <s-option key={option.value} value={option.value}>
          {option.label}
        </s-option>
      ))}
    </s-select>
  );
}

function sortWords(kind: ColumnKind, direction: "asc" | "desc"): string {
  if (kind === "date")
    return direction === "asc" ? "oldest first" : "newest first";
  if (kind === "integer" || kind === "percent" || kind === "money") {
    return direction === "asc" ? "low to high" : "high to low";
  }
  // Text columns can hold names or numbers shown as text, so no A to Z.
  return direction === "asc" ? "ascending" : "descending";
}
