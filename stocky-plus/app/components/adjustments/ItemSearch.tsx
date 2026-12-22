import { useState } from "react";
import { useFetcher } from "react-router";
import type {
  AdjustmentSearchItem,
  loader as searchLoader,
} from "../../routes/app.adjustments_.search";

/**
 * The code the Items box should hold for a found product. A SKU or barcode
 * reads best; a product with neither is added by its variant ID, which the
 * server resolves against this shop like any other code.
 */
export function itemCode(item: AdjustmentSearchItem): string {
  return item.sku ?? item.barcode ?? item.variantGid;
}

function addLine(textareaName: string, form: HTMLFormElement | null, code: string) {
  const field = form?.elements.namedItem(textareaName) as
    | (HTMLElement & { value: string })
    | null;
  if (!field) return;
  const current = field.value ?? "";
  const separator = current === "" || current.endsWith("\n") ? "" : "\n";
  field.value = `${current}${separator}${code}, 1\n`;
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

/**
 * Search box above the Items field. Picking a product adds a line with
 * quantity 1 for the merchant to change; typing or pasting lines still works.
 */
export function AdjustmentItemSearch({ textareaName }: { textareaName: string }) {
  const search = useFetcher<typeof searchLoader>();
  const [query, setQuery] = useState("");
  const [added, setAdded] = useState<{ code: string; name: string }[]>([]);
  const items = search.data?.items ?? [];
  const searched = search.state === "idle" && search.data !== undefined;

  function run() {
    if (query.trim() === "") return;
    search.load(`/app/adjustments/search?q=${encodeURIComponent(query)}`);
  }

  return (
    <s-stack direction="block" gap="small-200">
      <s-stack direction="inline" gap="small-200" alignItems="end">
        <s-search-field
          label="Find a product"
          labelAccessibilityVisibility="exclusive"
          placeholder="Search by product name, SKU or barcode"
          value={query}
          onInput={(event) => setQuery(event.currentTarget.value)}
        />
        <s-button
          onClick={run}
          {...(search.state !== "idle" ? { loading: true } : {})}
        >
          Search
        </s-button>
      </s-stack>
      {searched && items.length === 0 ? (
        <s-paragraph>
          No product matches “{query.trim()}”. Products added in Shopify in the
          last few minutes may not have synced yet.
        </s-paragraph>
      ) : null}
      {items.length > 0 ? (
        <s-stack direction="block" gap="small-200">
          {items.map((item) => (
            <s-button
              key={item.variantGid}
              onClick={(event: { currentTarget: HTMLElement }) => {
                addLine(textareaName, event.currentTarget.closest("form"), itemCode(item));
                setAdded((list) => [...list, { code: itemCode(item), name: item.displayName }]);
              }}
            >
              {[item.displayName, item.sku && `SKU ${item.sku}`, item.barcode && `Barcode ${item.barcode}`]
                .filter(Boolean)
                .join(" · ")}
            </s-button>
          ))}
          {search.data?.truncated ? (
            <s-text color="subdued">
              Showing the first matches. Type more to narrow it down.
            </s-text>
          ) : null}
        </s-stack>
      ) : null}
      {added.length > 0 ? (
        <s-stack direction="block" gap="small-200">
          <s-text color="subdued">
            Added below with quantity 1. Change the quantity there.
          </s-text>
          {added.map((entry, index) => (
            <s-text key={`${entry.code}-${index}`} color="subdued">
              {entry.name} — {entry.code}
            </s-text>
          ))}
        </s-stack>
      ) : null}
    </s-stack>
  );
}
