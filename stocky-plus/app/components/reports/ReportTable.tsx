import {
  nextSort,
  reportQuery,
  type ReportLinkState,
} from "../../lib/reports/links";
import type { ReportPage } from "../../lib/reports/registry.server";
import type { ColumnKind, ReportEmptyState } from "../../lib/reports/types";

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

  return (
    <s-stack direction="block" gap="base">
      <s-table>
        <s-table-header-row>
          {columns.map((column, index) => {
            const sorted = table.sort.key === column.key;
            const arrow = sorted
              ? table.sort.direction === "asc"
                ? " ↑"
                : " ↓"
              : "";
            const next = nextSort(table.sort, column);
            return (
              <s-table-header
                key={column.key}
                format={headerFormat(column.kind)}
                // On a phone the table becomes a list of cards titled by the first column.
                listSlot={index === 0 ? "primary" : "labeled"}
              >
                <s-link
                  href={href({ sort: next })}
                  accessibilityLabel={`Sort by ${column.label}, ${
                    next.direction === "asc" ? "ascending" : "descending"
                  }`}
                >
                  {column.label}
                  {arrow}
                </s-link>
              </s-table-header>
            );
          })}
        </s-table-header-row>
        <s-table-body>
          {table.rows.map((row) => (
            <s-table-row key={row.key}>
              {row.cells.map((cell, index) => (
                <s-table-cell key={columns[index].key}>{cell}</s-table-cell>
              ))}
            </s-table-row>
          ))}
        </s-table-body>
      </s-table>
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
