import { useEffect, useRef, useState, type ComponentRef } from "react";
import { useFetcher } from "react-router";
import {
  afterChoose,
  afterSearch,
  searchOnEnter,
  searchProblem,
  START_STATE,
  type PickerState,
} from "../../lib/bundles/variant-picker";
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
  const [problem, setProblem] = useState<string | null>(null);
  const [state, setState] = useState<PickerState>(START_STATE);
  const field = useRef<ComponentRef<"s-search-field">>(null);
  const chosen = useRef<HTMLDivElement>(null);
  const items = search.data?.items ?? [];
  const searched = search.state === "idle" && search.data !== undefined;
  const { picked, resultsOpen } = state;

  function run() {
    const refused = searchProblem(query);
    setProblem(refused);
    if (refused) return;
    setSearchedFor(query.trim());
    setState(afterSearch);
    search.load(`/app/bundles/search?q=${encodeURIComponent(query.trim())}`);
  }
  // The field does not pass key presses to React; listen on the element. The
  // listener reads the latest `run` through the ref.
  const latestRun = useRef(run);
  useEffect(() => {
    latestRun.current = run;
  });
  useEffect(() => {
    const element = field.current;
    if (!element) return;
    const onKeyDown = (event: KeyboardEvent) =>
      searchOnEnter(event, () => latestRun.current());
    element.addEventListener("keydown", onKeyDown);
    return () => element.removeEventListener("keydown", onKeyDown);
  }, []);
  // After a choice the results close; bring the chosen name into view.
  useEffect(() => {
    if (picked) chosen.current?.scrollIntoView({ block: "nearest" });
  }, [picked]);

  return (
    <s-stack direction="block" gap="small-200">
      <s-text type="strong">{label}</s-text>
      <input type="hidden" name={name} value={picked?.gid ?? ""} />
      {picked ? (
        <div ref={chosen}>
          <s-text>{picked.name}</s-text>
        </div>
      ) : (
        <s-text color="subdued">None chosen yet.</s-text>
      )}
      {error ? <s-text tone="critical">{error}</s-text> : null}
      <s-stack direction="inline" gap="small-200" alignItems="end">
        <s-search-field
          ref={field}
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
      <div role="status">
        {problem ? <s-text tone="critical">{problem}</s-text> : null}
        {resultsOpen && searched && items.length === 0 ? (
          <s-paragraph>
            No variant matches “{searchedFor}”. Products added in Shopify in the
            last few minutes may not have synced yet.
          </s-paragraph>
        ) : null}
        {resultsOpen && searched && items.length > 0 ? (
          <s-text color="subdued">
            {items.length} {items.length === 1 ? "match" : "matches"} for “
            {searchedFor}”.
          </s-text>
        ) : null}
      </div>
      {(resultsOpen ? items : []).map((item) => (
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
              setState(
                afterChoose({ gid: item.variantGid, name: item.displayName }),
              )
            }
          >
            Choose
          </s-button>
        </s-stack>
      ))}
      {resultsOpen && search.data?.truncated ? (
        <s-text color="subdued">
          Showing the first matches. Type more to narrow it down.
        </s-text>
      ) : null}
    </s-stack>
  );
}
