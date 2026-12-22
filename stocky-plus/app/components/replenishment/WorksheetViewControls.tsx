import { Form, useNavigate } from "react-router";
import {
  DEFAULT_PAGE_SIZE,
  PAGE_SIZES,
  WORKSHEET_SHOW,
  WORKSHEET_SHOW_LABELS,
  worksheetViewSearch,
  type WorksheetShow,
  type WorksheetView,
} from "../../lib/replenishment/worksheet/view";

type ViewChanges = Parameters<typeof worksheetViewSearch>[1];

/** The worksheet at `path` seen with `changes` made to the current view. */
export function viewHref(path: string, view: WorksheetView, changes: ViewChanges): string {
  const search = worksheetViewSearch(view, changes).toString();
  return search ? `${path}?${search}` : path;
}

function plural(count: number, one: string, many: string): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}

/** Search, filter, page size, and the buttons for columns and bulk levels. */
export function WorksheetFilters({
  view,
  path,
  columnsModalId,
  levelsModalId,
}: {
  view: WorksheetView;
  path: string;
  columnsModalId: string;
  levelsModalId: string;
}) {
  const navigate = useNavigate();
  const to = (changes: ViewChanges) => viewHref(path, view, changes);
  return (
    <Form
      method="get"
      onKeyDown={(event) => {
        // Polaris text fields do not submit their form on Enter.
        if (event.key !== "Enter") return;
        event.preventDefault();
        event.currentTarget.requestSubmit();
      }}
    >
      {view.show !== "ALL" && <input type="hidden" name="show" value={view.show} />}
      {(view.sort.key !== "product" || view.sort.direction !== "asc") && (
        <>
          <input type="hidden" name="sort" value={view.sort.key} />
          <input type="hidden" name="dir" value={view.sort.direction} />
        </>
      )}
      {view.pageSize !== DEFAULT_PAGE_SIZE && (
        <input type="hidden" name="perPage" value={view.pageSize} />
      )}
      <s-query-container>
        <s-grid
          gridTemplateColumns="@container (inline-size > 640px) 1fr auto auto auto auto auto, 1fr auto"
          gap="base"
          alignItems="end"
        >
          <s-search-field
            label="Search"
            labelAccessibilityVisibility="exclusive"
            name="q"
            placeholder="Search by product, SKU, barcode or supplier SKU"
            value={view.query}
          />
          <s-button type="submit">Search</s-button>
          <s-select
            label="Show"
            labelAccessibilityVisibility="exclusive"
            value={view.show}
            onChange={(event) => navigate(to({ show: event.currentTarget.value as WorksheetShow }))}
          >
            {WORKSHEET_SHOW.map((value) => (
              <s-option key={value} value={value}>
                {WORKSHEET_SHOW_LABELS[value]}
              </s-option>
            ))}
          </s-select>
          <s-select
            label="Rows per page"
            labelAccessibilityVisibility="exclusive"
            value={String(view.pageSize)}
            onChange={(event) => navigate(to({ pageSize: Number(event.currentTarget.value) }))}
          >
            {PAGE_SIZES.map((size) => (
              <s-option key={size} value={String(size)}>
                {size} per page
              </s-option>
            ))}
          </s-select>
          <s-button type="button" commandFor={columnsModalId} command="--show">
            Columns
          </s-button>
          <s-button type="button" commandFor={levelsModalId} command="--show">
            Set levels
          </s-button>
        </s-grid>
      </s-query-container>
    </Form>
  );
}

/** Shown when the view has no rows, with a way back to all of them. */
export function NoMatchingRows({ view, path }: { view: WorksheetView; path: string }) {
  const to = (changes: ViewChanges) => viewHref(path, view, changes);
  return (
    <s-stack direction="block" gap="small-200">
      <s-paragraph>
        {view.query || view.show !== "ALL"
          ? "No variants match this search and filter."
          : "This worksheet has no variants."}
      </s-paragraph>
      {(view.query || view.show !== "ALL") && (
        <s-link href={to({ query: "", show: "ALL" })}>Show all variants</s-link>
      )}
    </s-stack>
  );
}

/** Which rows of the view are shown, and the previous and next page. */
export function WorksheetPager({
  view,
  path,
  matching,
  pageCount,
}: {
  view: WorksheetView;
  path: string;
  matching: number;
  pageCount: number;
}) {
  const to = (changes: ViewChanges) => viewHref(path, view, changes);
  const first = matching === 0 ? 0 : (view.page - 1) * view.pageSize + 1;
  const last = Math.min(matching, view.page * view.pageSize);
  return (
    <s-stack direction="inline" gap="base" alignItems="center">
      <s-text color="subdued">
        {first.toLocaleString("en-US")} to {last.toLocaleString("en-US")} of{" "}
        {plural(matching, "variant", "variants")}
      </s-text>
      <s-button
        href={to({ page: view.page - 1 })}
        accessibilityLabel="Previous page"
        {...(view.page <= 1 ? { disabled: true } : {})}
      >
        Previous
      </s-button>
      <s-button
        href={to({ page: view.page + 1 })}
        accessibilityLabel="Next page"
        {...(view.page >= pageCount ? { disabled: true } : {})}
      >
        Next
      </s-button>
    </s-stack>
  );
}
