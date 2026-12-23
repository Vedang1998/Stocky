# Stock counts (stocktakes)

> Draft, checked against `main` at `e58f598`. Needs the stock count switch on in production. Remove this box before publishing.

A stock count compares what you count with what ProPo expects at a location. When you complete it, ProPo applies the difference between what you counted and what was expected to Shopify's stock.

## Start a count

1. Open **Stocktakes**. Under **Start a count**, enter a **Name** and choose a **Location**.
2. Under **What to count**, choose **Everything stocked at the location**, **Only the items scanned or added**, or **Items with the tag typed below** (then type the tag).
3. Under **Expected quantities**, choose **Show while counting**, or **Hide while counting (blind count)** so counters are not influenced by the expected figures.
4. Click **Start count**.

Expected quantities are read from Shopify when the count starts, or for a large count as each item is counted. If Shopify's quantity for an item changes while you count, ProPo shows **Stock moved during this count**; review those items before completing the count.

## Count

- Scan or type a barcode or SKU under **Scan or enter items**, or find an item by name, SKU or barcode and enter the counted units.
- **Download count sheet (CSV)** gives you a sheet to count on paper.
- **Ask for a recount** on an item that looks wrong. The **Recount history** keeps every count of that item.

## Complete the count

Under **Finish the count**:

- **Complete count** once every item is counted.
- If some items were not counted, choose what happens to them: **Mark them as zero**, or **Complete and leave them unchanged** in Shopify.

The **Difference** column shows counted minus expected for each item. Completing the count applies each difference to Shopify's stock.

A very large count is completed in several steps. Press **Complete count** once and keep the page open: ProPo shows **Completing the count** with what is left, and carries on by itself until the count is completed. **Pause** stops it after the current step. If you leave the page, complete the count again to pick it up; nothing is sent twice.

If Shopify refuses part of the update, ProPo shows **This count is partly applied** and lists what is left. Complete the count again to send the rest.

If an item with a difference is no longer stocked at the location in Shopify, ProPo does not complete the count and names the item. Nothing more is sent to Shopify. Stock the item at that location in Shopify, or clear its count and choose **Complete and leave them unchanged**, then complete the count again.

**Print labels for the units counted** downloads labels for what you counted. **Cancel count** stops a count without changing Shopify.

## At Shopify POS (Growth and Pro plans)

`OWNER TO CONFIRM: plan, see Plans and billing.`

Tap the **ProPo** tile, then **Count stock**, to count at the location you are in.
