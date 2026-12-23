import { useEffect, useRef, useState } from "react";
import { useFetcher } from "react-router";
import type { loader as searchLoader } from "../../routes/app.adjustments_.search";

type ItemsField = HTMLElement & { value: string };

function itemsField(root: HTMLElement | null, name: string): ItemsField | null {
  const form = root?.closest("form");
  return (form?.elements.namedItem(name) as ItemsField | null) ?? null;
}

function addLine(field: ItemsField, code: string) {
  const current = field.value ?? "";
  const separator = current === "" || current.endsWith("\n") ? "" : "\n";
  field.value = `${current}${separator}${code}, `;
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

/**
 * Search box above the Items field. Picking a product adds a line with
 * no quantity, for the merchant to fill in; typing or pasting lines still works.
 */
export function AdjustmentItemSearch({
  textareaName,
}: {
  textareaName: string;
}) {
  const search = useFetcher<typeof searchLoader>();
  const [query, setQuery] = useState("");
  const [searchedFor, setSearchedFor] = useState("");
  // Names of the products picked so far, by the code written for them, and
  // the Items box text, so the list below the search follows the box.
  const [names, setNames] = useState<Record<string, string>>({});
  const [text, setText] = useState("");
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const field = itemsField(root.current, textareaName);
    if (!field) return;
    const read = () => setText(field.value ?? "");
    read();
    field.addEventListener("input", read);
    return () => field.removeEventListener("input", read);
  }, [textareaName]);

  const listed = text
    .split("\n")
    .map((line) => line.slice(0, Math.max(line.lastIndexOf(","), 0)).trim())
    .filter((code) => Object.hasOwn(names, code));
  const items = search.data?.items ?? [];
  const searched = search.state === "idle" && search.data !== undefined;

  function run() {
    if (query.trim() === "") return;
    setSearchedFor(query.trim());
    search.load(`/app/adjustments/search?q=${encodeURIComponent(query)}`);
  }

  return (
    <div ref={root}>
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
            No product matches “{searchedFor}”. Products added in Shopify in the
            last few minutes may not have synced yet.
          </s-paragraph>
        ) : null}
        {items.length > 0 ? (
          <s-stack direction="block" gap="small-200">
            {items.map((item) => (
              <s-stack key={item.variantGid} direction="block" gap="none">
                <s-button
                  onClick={() => {
                    const field = itemsField(root.current, textareaName);
                    if (!field) return;
                    addLine(field, item.code);
                    setNames((known) => ({
                      ...known,
                      [item.code]: item.displayName,
                    }));
                  }}
                >
                  {item.displayName}
                </s-button>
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
              </s-stack>
            ))}
            {search.data?.truncated ? (
              <s-text color="subdued">
                Showing the first matches. Type more to narrow it down.
              </s-text>
            ) : null}
          </s-stack>
        ) : null}
        {listed.length > 0 ? (
          <s-stack direction="block" gap="small-200">
            <s-text color="subdued">
              Added below. Type the quantity after the comma on each line.
            </s-text>
            {listed.map((code, index) => (
              <s-text key={`${code}-${index}`} color="subdued">
                {names[code]} — {code}
              </s-text>
            ))}
          </s-stack>
        ) : null}
      </s-stack>
    </div>
  );
}
