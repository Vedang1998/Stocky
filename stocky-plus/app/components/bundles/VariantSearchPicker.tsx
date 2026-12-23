import { useState } from "react";
import { useFetcher } from "react-router";
import type { loader as searchLoader } from "../../routes/app.bundles_.search";

/**
 * Picks one variant of the shop by searching its name, SKU or barcode, so any
 * variant can be reached however large the catalog. The chosen variant goes
 * with the form as a hidden field of the given name.
 */
export function VariantSearchPicker({
  label,
  name,
  error,
}: {
  label: string;
  name: string;
  error?: string;
}) {
  const search = useFetcher<typeof searchLoader>();
  const [query, setQuery] = useState("");
  const [searchedFor, setSearchedFor] = useState("");
  const [picked, setPicked] = useState<{ gid: string; name: string } | null>(
    null,
  );
  const items = search.data?.items ?? [];
  const searched = search.state === "idle" && search.data !== undefined;

  function run() {
    if (query.trim() === "") return;
    setSearchedFor(query.trim());
    search.load(`/app/bundles/search?q=${encodeURIComponent(query)}`);
  }

  return (
    <s-stack direction="block" gap="small-200">
      <s-text type="strong">{label}</s-text>
      <input type="hidden" name={name} value={picked?.gid ?? ""} />
      {picked ? (
        <s-text>{picked.name}</s-text>
      ) : (
        <s-text color="subdued">None chosen yet.</s-text>
      )}
      {error ? <s-text tone="critical">{error}</s-text> : null}
      <s-stack direction="inline" gap="small-200" alignItems="end">
        <s-search-field
          label={`Find the ${label.toLowerCase()}`}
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
          No variant matches “{searchedFor}”. Products added in Shopify in the
          last few minutes may not have synced yet.
        </s-paragraph>
      ) : null}
      {items.map((item) => (
        <s-stack key={item.variantGid} direction="block" gap="small-100">
          <s-text>{item.displayName}</s-text>
          {item.sku || item.barcode ? (
            <s-text color="subdued">
              {[
                item.sku && `SKU ${item.sku}`,
                item.barcode && `Barcode ${item.barcode}`,
              ]
                .filter(Boolean)
                .join(" · ")}
            </s-text>
          ) : null}
          <s-button
            accessibilityLabel={`Choose ${item.displayName} as the ${label.toLowerCase()}`}
            onClick={() =>
              setPicked({ gid: item.variantGid, name: item.displayName })
            }
          >
            Choose
          </s-button>
        </s-stack>
      ))}
      {search.data?.truncated ? (
        <s-text color="subdued">
          Showing the first matches. Type more to narrow it down.
        </s-text>
      ) : null}
    </s-stack>
  );
}
