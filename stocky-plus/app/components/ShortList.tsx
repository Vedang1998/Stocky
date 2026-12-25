import { useState, type ReactNode } from "react";
import { quantity } from "./replenishment/format";

/** A bulleted list of products that shows its first items, and the rest when asked. */
export function ShortList<Item>({
  items,
  itemKey,
  shown,
  children,
}: {
  items: readonly Item[];
  itemKey: (item: Item) => string;
  /** How many show before the rest is asked for. */
  shown: number;
  children: (item: Item) => ReactNode;
}) {
  const [all, setAll] = useState(false);
  return (
    <s-stack direction="block" gap="small-200">
      <s-unordered-list>
        {(all ? items : items.slice(0, shown)).map((item) => (
          <s-list-item key={itemKey(item)}>{children(item)}</s-list-item>
        ))}
      </s-unordered-list>
      {items.length > shown && (
        <s-button variant="tertiary" onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show all ${quantity(items.length)} products`}
        </s-button>
      )}
    </s-stack>
  );
}
