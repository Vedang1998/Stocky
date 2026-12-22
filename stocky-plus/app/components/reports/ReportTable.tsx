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
import type { ReportPage } from "../../lib/reports/registry.server";
import type {
  ColumnKind,
  ReportEmptyState,
  ReportSort,
} from "../../lib/reports/types";

type Props = Pick<ReportPage, "columns" | "table"> & {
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
              ? "No records match these dates. Try a longer date range."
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

  // The first column names the row; the rest are its figures.
  const [nameColumn, ...figureColumns] = columns;
  const keyKeys = phoneKeyColumns(figureColumns, table.sort);
  const lineColumns: LineColumn<(typeof table.rows)[number]>[] =
    figureColumns.map((column) => {
      const index = columns.indexOf(column);
      return {
        key: column.key,
        label: column.label,
        format: headerFormat(column.kind),
        sort: sortOf(column),
        render: (row) => row.cells[index],
        phone: keyKeys.has(column.key) ? "key" : "more",
      };
    });

  return (
    <s-stack direction="block" gap="base">
      <LineTable
        rows={table.rows}
        rowKey={(row) => row.key}
        product={(row) => ({ name: row.cells[0] })}
        productLabel={nameColumn.label}
        productSort={sortOf(nameColumn)}
        showPhoto={false}
        columns={lineColumns}
        phoneToolbar={
          <PhoneSort columns={columns} sort={table.sort} href={href} />
        }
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

/** Phone rows show three figures: the one sorted by, then the first columns. */
export function phoneKeyColumns(
  figures: ReadonlyArray<{ key: string }>,
  sort: ReportSort,
): Set<string> {
  const keys = figures.map((column) => column.key);
  const sorted = keys.includes(sort.key) ? [sort.key] : [];
  const rest = keys.filter((key) => key !== sort.key);
  return new Set([...sorted, ...rest].slice(0, 3));
}

/** Phones have no header to tap, so sorting is a pick list. */
function PhoneSort({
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
  useEffect(() => {
    // React 18 does not pass a Polaris element's change event to onChange.
    const select = ref.current;
    if (!select) return;
    const changed = () => {
      const [key, direction] = String(select.value).split("|");
      if (direction === "asc" || direction === "desc") {
        navigate(href({ sort: { key, direction } }));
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
  const numbers = kind === "integer" || kind === "percent" || kind === "money";
  if (numbers) return direction === "asc" ? "low to high" : "high to low";
  return direction === "asc" ? "A to Z" : "Z to A";
}
