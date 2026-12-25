# Report metric definitions

This document is the reference for every number a ProPo report or CSV export
shows. Each metric names its source facts, its formula, the policy version it
was computed under, and what it deliberately leaves out. The code lives in
`app/lib/analytics/`; a report must not compute these values any other way.

All arithmetic is deterministic. Money and shares use `Prisma.Decimal`; units
are integers. No LLM takes part in any calculation.

## 1. Ground rules

| Rule | Detail |
| --- | --- |
| Data authority | Shopify is authoritative. Reports read the canonical catalog facts (PR5) and order facts (PR6) that sync maintains. Only `LIVE` facts are read. |
| Tenant isolation | Every read goes through `TenantDb`, on the restricted runtime role under FORCE RLS. |
| Time zone | Days are shop-local calendar days in `Shop.ianaTimezone`. A report fails closed with a "data not ready" state when the time zone is missing or invalid. It never falls back to UTC or the server zone. |
| Day boundaries | A local day runs from its first instant to the first instant of the next day, so a daylight-saving day is 23 or 25 hours long. |
| Currency | Money is reported in the shop currency (`Shop.currencyCode`). Amounts in any other currency are never converted and never summed in. |
| Grain | Sales metrics are shop-wide per variant. Shopify exposes no stable per-line sale location, so no per-location sales figure is derived (Q-014). |
| Freshness | Each result carries `coverage` (what the stored history can speak for, and the most recent Shopify order change it reflects) and `diagnostics` (what was excluded and why). Reports must show both. |

## 2. Net units — `net-units-order-date-v1`

Source: `ShopifyOrderAgreementSaleFact`, the sole unit-event ledger, joined to
its agreement, order and line facts. Implements PR6 plan §7.1–7.2. A fact that
Shopify no longer reports (`ABSENT`) is never read, at any level.

A sale counts when it is a `ProductSale` with line type `PRODUCT`, a line item
and a non-null quantity. Each counted sale becomes one dated unit event:

| Sale | Event | Dated by | Units |
| --- | --- | --- | --- |
| `ORDER` action on the order's `ORDER` agreement | `ORDERED` | order `processedAt` | +quantity |
| `ORDER` action on a later agreement (edit, exchange) | `ADDED` | agreement `happenedAt` | +quantity |
| `RETURN` action, agreement reason `REFUND` or `RETURN` | `REFUNDED` | order `processedAt` | −quantity |
| `RETURN` action, agreement reason `ORDER_EDIT` | `REMOVED` | order `processedAt` | −quantity |
| `RETURN` action, any other reason | `RETURNED_UNCLASSIFIED` | order `processedAt` | −quantity |
| `UPDATE` action | none | | 0 |
| `UNKNOWN` action or null quantity | none, counted in diagnostics | | 0 |
| Any action outside `ORDER`, `RETURN`, `UPDATE`, `UNKNOWN` | the whole order is excluded | | 0 |

`net units = ordered + added − refunded − removed − returned unclassified`

Refunds and removals are restated to the original order's date, so a refund
issued next month lowers the day the order was placed, not the day of the
refund. Units added later count on the day they were added.

Excluded entirely:

- test orders;
- gift-card lines and custom lines with no variant;
- orders with no `processedAt`;
- any order where an eligible sale's sign contradicts its action (an `ORDER`
  with a negative quantity or a `RETURN` with a positive one), or whose action
  Shopify has not defined. The whole order is dropped, because none of its
  magnitudes can be trusted. This is the same rule the order-facts applicator
  uses when it stamps `UNIT_SALE_SIGN_INCONSISTENT`, and a stored stamp on the
  order or any of its lines excludes the order too.

A sale whose line or agreement fact is missing is skipped and counted in
diagnostics.

### 2.1 Units sold in bundles

Forecasts, their previews, Smart Forecast and the sales pace on a purchase order
also count a variant's units that were sold inside a bundle on the Bundles page:
the bundle's net units × the quantity on the list, dated as the bundle's own
units are (`app/lib/analytics/sales-with-bundle-parts.server.ts`).

- A part's units carry no revenue, so ABC/U does not change.
- One level: a bundle inside a bundle is not opened.
- The list as it is now applies to the whole period.
- With a decimal quantity the total over the period is rounded up.
- Sales reports (§9) count what was sold, the bundle only. The reports about
  stock count its parts:

| Report | Counts the parts | Counts what was sold, each sale once |
| --- | --- | --- |
| Dead stock | Last ordered: the later of the variant's own last order and that of a bundle holding it | |
| Sell-through | Net units sold and Sell-through on each row | Both total tiles: units sold in a bundle are left out when the bundle's own row is among the rows shown |
| Overstock | Units per day, days of cover, excess units and excess at cost | No tile adds up units sold |
| Inventory turns | Net units sold, Turns, Turns per year and Days of stock on each row | Cost of goods sold, Net revenue, Gross profit, GMROI and every tile |

- In Inventory turns a bundle that has no saved stock has no row, and one
  without a cost has a blank cost; the cost of such sales is in no figure there.

## 3. Cancelled orders — `cancelled-orders-excluded-v1` (provisional)

An order with `cancelledAt` set contributes no units and no revenue, on any
date. Rationale: a cancelled order was not fulfilled demand, and Stocky's
sales reports follow Shopify's net-sales view.

This answers Q-015 provisionally. It was decided under the owner's 2026-11-10
delegation and is a named, versioned policy so it can be replaced without
touching any consumer.

## 4. Net revenue — `net-revenue-unit-price-v1` (provisional)

`event revenue = event units × line unit price after all discounts`

The unit price is the line's `discountedUnitPriceAfterAllDiscountsSet` in shop
money. Refunds and removals therefore reverse revenue at the price the units
actually sold for.

- Includes: line-level and order-level discounts.
- Excludes: shipping, duties, tips, and order-level adjustments that are not
  discounts.
- Money refunded without a returned or removed item, such as a goodwill refund,
  is one of those adjustments: it is **not** subtracted. Shopify's own net sales
  do subtract it. The reports say so under "How these numbers
  are calculated".
- Tax: the unit price is what Shopify reports for the line. On a shop whose
  prices include tax, it includes tax.
- Shopify documents this unit price as approximate (it is rounded per unit),
  so revenue can differ from Shopify's order total by rounding.
- A line whose price currency differs from the shop currency, or whose price
  is missing, keeps its units and contributes no revenue. Those events are
  counted in `eventsWithoutRevenue`.

This answers Q-012 and Q-013 provisionally, on the same terms as §3. It does
not read `priceAfterAllDiscountsBeforeTaxesSet` and does not derive a unit
price by division (PO-11).

## 5. Coverage

`historyStartLocalDate` is the first shop-local day the stored facts can speak
for: the day the history import has read back to (`ORDER_HISTORY_IMPORT.md`),
or 60 days before the shop's last install until that import has run. Stored
orders from before that day do not move it, because their days may be
incomplete.

`startsBeforeCoverage` is true when a report's range begins before that day.
The report must then say the early part of the range is incomplete rather than
present it as zero sales.

## 6. ABC/U classification — `stocky-abc-parity-v1`

Matches Stocky's variant-level ABC analysis (PRD §3.5).

- Window: the 56 shop-local days ending on the as-of date. The default as-of
  date is the last complete local day.
- Input: each current catalog variant's net revenue (§4) and net units (§2)
  inside the window.
- Rank: net revenue descending, then net units descending, then variant GID.
- Classes, by cumulative share of classified revenue:
  - **A** — variants up to and including the one that reaches or crosses 80%.
  - **B** — variants after that, up to and including the one that reaches or
    crosses 95%.
  - **C** — the rest, including every variant with zero or negative revenue.
- A variant that crosses a boundary stays in the earlier class. A variant that
  alone exceeds 80% is still A.
- **U** (unclassified) — fewer than eight weeks of eligible data:
  - `shop_history_short`: stored history starts inside the window. Every
    variant is U.
  - `variant_too_new`: the variant was created in Shopify inside the window.
  - `variant_age_unknown`: Shopify gave no creation date.
- U variants take no share: their revenue is left out of the classified total.
- Revenue from variants that are no longer in the catalog is reported
  separately as `revenueOutsideCatalog` and is not classified.

Worked example, classified revenue 100:

| Variant | Revenue | Cumulative before | Cumulative after | Class |
| --- | --- | --- | --- | --- |
| 1 | 50 | 0% | 50% | A |
| 2 | 30 | 50% | 80% | A |
| 3 | 10 | 80% | 90% | B |
| 4 | 5 | 90% | 95% | B |
| 5 | 5 | 95% | 100% | C |

## 7. Catalog attributes

Reports label variants from the current catalog facts: product title, variant
title, SKU, barcode, vendor, product type, status, price, and the Shopify unit
cost with its access state. A variant whose product is not `LIVE` is not part
of the current catalog. Unit cost is Shopify's `InventoryItem.unitCost`; when
Shopify withholds it, the access state says so and no cost is assumed.

## 8. Rounding and display

Values are kept at full precision through every sum. Rounding happens once, at
display or export, half away from zero, to the currency's ISO 4217 minor unit
(2 places for USD, 0 for JPY, 3 for KWD). Percentages round to two places and
are blank when the denominator is zero.

## 9. Reports

The reports live in `app/lib/reports/`. `registry.server.ts` lists them and is
the only way a route runs one, so a report's page and its CSV download are the
same computation. Each report defines typed columns; the columns drive the
table, sorting, filtering, the totals and the export.

A report marked `keepWhenSlow` that took a second or more is kept in the
server's memory for 5 minutes (`kept-results.server.ts`), per shop, range and
options, so paging, sorting and the CSV of a large shop use the same figures.
The freshness line then says when they were worked out. Reports on records made
in this app are never kept.

| Report | Rows | Period | Source |
| --- | --- | --- | --- |
| Best and worst sellers | Variant | Date range | Unit events (§2), net revenue (§4) |
| Sales by variant | Variant | Date range | Unit events, net revenue |
| Sales by product | Product | Date range | Unit events, net revenue |
| Sale items | Unit event | Date range | Unit events, net revenue |
| Orders | Order | Date range | Unit events, net revenue |
| Sales statistics | Shop-local day | Date range | Unit events, net revenue |
| Sales by vendor | Vendor | Date range | Unit events, net revenue, catalog vendor |
| Gross profit | Variant | Date range | Unit events, net revenue, current unit cost (§7) |
| ABC analysis | Catalog variant | Last 56 complete days | ABC/U (§6) |
| Stock on hand | Variant and location | Now | Inventory level facts, catalog (§7) |
| Stock history | Shop-local day | Date range | `DailyStockSnapshot`, `DailyStockLevel` (`DAILY_STOCK_SNAPSHOTS.md`) |
| Stock on a past date | Variant and location | One past day: the last day of the range | `DailyStockSnapshot`, `DailyStockLevel`, catalog names |
| Dead stock | Variant | Now, against a chosen number of days | Inventory level facts, order line facts |
| Overstock | Variant | Stock now, pace from the date range | Inventory level facts, unit events, current unit cost (§7) |
| Low stock | Variant, product or vendor | The latest replenishment worksheet | `ReplenishmentWorksheetLine` (stock status, reorder point, days of stock, suggested order) |
| Transfers | Transfer line | Date range, by creation day | `TransferOrder`, `TransferLineItem` |
| Stocktake variances | Stocktake line | Date range, by completion day | `Stocktake`, `StocktakeLineItem`, current unit cost |
| Inventory adjustments | Applied ledger line | Date range, by the day the change was made | `InventoryOperation`, `InventoryOperationLine`, current unit cost |
| Purchase orders | Purchase order | Date range, by creation day | `PurchaseOrder`, totals from `app/lib/purchasing/totals.ts` |
| Purchase order items | Purchase order line | Date range, by creation day | `POLineItem`, the same totals |
| Supplier performance | Supplier | Date range, by order creation day (default last 90 days) | The purchase order facts of 9.9 |

### 9.1 Date ranges

A date range is a pair of inclusive shop-local days. The presets "Last 7, 30,
90 and 365 days" end yesterday, so they hold complete days only. "Today" and
"Month to date" include today and so change during the day. A custom range may
span at most 366 days; a longer one is cut to its most recent 366 days and the
page says so. An unusable range falls back to the last 30 days with a message.
The default is the last 30 days, except for Transfers, Stocktake variances and
Inventory adjustments, which open on Month to date so that records made today
are listed.

### 9.2 Sales reports

| Figure | Definition |
| --- | --- |
| Ordered | Units on orders placed in the range (`ORDERED` events). |
| Added | Units added by a later edit or exchange, on the day they were added (`ADDED`). |
| Returned | Units refunded, returned or removed by an edit, counted on the order's day (`REFUNDED`, `REMOVED`, `RETURNED_UNCLASSIFIED`). |
| Net units | Ordered + added − returned. |
| Net revenue | Sum of event revenue under `net-revenue-unit-price-v1`. |
| Share of revenue | Row net revenue ÷ the net revenue of all rows with positive revenue. Blank for a row without positive revenue. |
| Average price | Net revenue ÷ net units. Blank when net units are zero or any of the row's events has no revenue. |
| Orders (variant, product rows) | Orders in which the row's net units are above zero. |
| Orders (statistics) | Orders placed that day with at least one `ORDERED` event. An order that was later fully refunded still counts: it was placed. |
| Average order value | Net revenue ÷ orders, for the day or the range. |
| Return rate | Units returned ÷ units sold (ordered + added). |
| Units per order | Net units ÷ orders. |

The worst-sellers view adds every variant of an `ACTIVE` product that has no
event in the range, with zero units and revenue.

A variant that is no longer in the catalog is named from the most recent order
line that sold it. Sale items always show the product, variant, SKU and vendor
recorded on the order line, which can differ from the catalog today.

The Orders report lists product units and product revenue only. It is not the
order total: shipping, duties, tips and order-level adjustments are not in it.
No customer data is read or shown.

**Sales by vendor** groups the same events by the vendor on the variant's
catalog entry today (the vendor recorded on the order line when the variant has
left the catalog); names that differ only in capital letters or end spaces are one
vendor; sales with no vendor are grouped as "No vendor". Net units,
net revenue and share of revenue are as above; **Products sold** and **Variants
sold** count those with at least one sale or return in the range; **Orders**
counts orders in which the vendor's net units are above zero, so an order with
items from two vendors counts once for each. A product whose vendor changed is
counted under its current vendor for the whole range.

**Order history import.** The sales reports above, gross profit, ABC analysis
and dead stock read the imported order history. While it is missing or arriving
they show their normal figures with a warning that the figures are incomplete:

- *Still being imported*: an order sync is queued or running and none has ever
  finished for the shop. Figures include only the orders imported so far.
- *Not imported*: no order sync is queued and none has ever finished (never
  requested, or every attempt failed). The merchant is pointed to the home page
  sync.
- Once an order sync has finished since the shop was installed or last
  reinstalled, the warning is gone, and a later re-sync does not bring it back.
  A reinstall erases the imported orders, so a sync that finished before it does
  not count: after a reinstall the warning shows again until a new import
  finishes.
- If the status cannot be read, the report is shown without the warning rather
  than failing.

Stock on hand, the stock document reports and the purchasing reports do not read
order history and never show it. The CSV download carries no warning; the page
does.

### 9.3 Stock on hand

One row per tracked catalog variant and location with an active inventory
level. Untracked variants and levels whose inventory item has no catalog
variant are not listed.

| Figure | Definition |
| --- | --- |
| Available, on hand, committed, incoming | Shopify's inventory quantities of those names, as last synced. A quantity Shopify has not reported is blank, not zero. |
| Cost per item | Shopify `InventoryItem.unitCost`, only when it is in the shop currency. It is not a landed or moving-average cost. |
| Cost value | On hand × cost per item. Blank when there is no cost in the shop currency. A negative on-hand quantity is valued at zero. |
| Price | The variant's current price, only when it is in the shop currency. |
| Retail value | On hand × price. A negative on-hand quantity is valued at zero. |

Totals leave out rows whose value is blank, and the page says how many variants
with stock have no cost. "Variants with stock" lists rows whose on-hand
quantity is not zero, so negative quantities stay visible.

### 9.3.1 Stock history and stock on a past date

Shopify serves no inventory level for a past date, so these two reports read
the app's own end-of-day copies (`docs/reports/DAILY_STOCK_SNAPSHOTS.md`). The
day is a calendar day in the shop's time zone as it was when the day was saved.

- **Stock history** has one row for every day in the range. A day with a saved
  snapshot shows its units on hand (the sum of the saved on-hand quantities),
  how many variant-and-location rows were saved, and how many of them had no
  quantity from Shopify (left out of the sum, not counted as zero). A day
  saved with no tracked stock shows 0 units. A day with no snapshot shows
  "Not captured" and blank figures. The page counts the days not captured and
  names the first saved day when the range starts before it. Today and later
  days show "Not ended yet" and are not counted as missed.
- **Stock on a past date** shows the last day of the range. Each row is a
  saved variant and location with that day's available and on-hand quantity,
  cost per item and price. Cost value and retail value are on hand × the
  cost or price saved that day, only when it is in the shop currency; a
  negative on-hand quantity is valued at zero. Rows with exactly zero on hand
  are not listed; rows with no quantity stay, blank. Names come from today's
  catalog; a deleted variant shows as "Deleted variant" with its ID.
- A day without a snapshot, a day before the first saved one and a day that
  has not ended yet show no rows and a notice that says which it is. No other
  day is shown in its place, and nothing is shown as zero.
- History starts the day the daily capture first ran for the shop. Earlier days
  cannot be rebuilt. Capture is not tied to a plan, and these reports follow
  the other stock reports: they are open on every plan.

### 9.3.2 Low stock

Variants that are low or out of stock, shown by variant, by
product or by vendor. The report does not work out stock status itself. It reads
the lines of the shop's most recently generated replenishment worksheet whose
status is `LOW` or `OUT_OF_STOCK`, so it always matches what the merchant orders
from, and `Replenishment: the worksheet` (`docs/replenishment/PARITY_ENGINE.md`)
is where status, reorder point, days of stock, depletion date and the suggested
quantity are defined.

- The figures are a snapshot: stock, sales and supplier terms are as they were
  when that worksheet was generated, and the page says when. There is no date
  range. With no worksheet the report is empty and says so.
- A worksheet that counted one location, or was limited to a vendor, product
  type or supplier, covers only that; the page says so in a warning and does not
  hide the gap.
- **Lost revenue per day** is, for an out-of-stock variant only, the worksheet's
  units sold per day × the price saved on the worksheet line when it was
  generated, when the price is in the shop currency. It is blank without a
  positive selling rate (a rate of zero or below, from returns, counts as none)
  or a price. Low variants are not losing sales yet and carry no figure. In the
  product and vendor views it is the sum of the known figures of their variants.
- **Runs out on** in the product and vendor views is the earliest day any of the
  listed variants is expected to run out.
- The CSV download holds the rows of the chosen view only.
- **Home** shows the same worksheet's totals (out of stock, low) and its first
  five variants: out-of-stock ones first, fastest sellers first, then low ones
  that run out soonest, with variants whose days of stock are unknown last. It
  says how long ago the worksheet was created and links to this report. With no
  worksheet it says there is nothing to show yet and links to Replenishment; it
  never shows a zero count for a worksheet that does not exist. The older
  per-variant alert records are not used.

### 9.4 Dead stock

A variant is dead stock when its on-hand quantity across all locations is above
zero and its most recent order is at least N days old, or it has never been
ordered. N is 30, 60, 90 (default), 180 or 365.

- The most recent order is the latest `processedAt` of a `LIVE` order line for
  the variant, or for a bundle that holds it (2.1), on an order that is not a test, not cancelled and not deleted.
  Refunds and edits do not move it.
- A variant created less than N days ago is left out. A variant with no
  creation date is kept.
- When the stored order history starts less than N days ago, the page warns
  that a variant may have sold inside the period before the history begins.

### 9.4.1 Sell-through

One row per variant with inventory tracking turned on that either sold in the
range or has units on hand now. A variant with neither is left out.

| Figure | Definition |
| --- | --- |
| Net units sold | Net units in the range, as in section 2. A variant whose returns outweigh its orders counts as zero. |
| On hand now | Units on hand across all locations, as Shopify reports them in the last sync. Negative on-hand counts as zero. |
| Sell-through | Net units sold ÷ (net units sold + on hand now), shown as a percentage. Blank when both are zero. |

- The total tile uses the same formula on the rows shown, so it follows the
  filters and search.
- On hand is current stock, not stock at the end of the range. When the range
  ends before today the page warns that earlier ranges read too low for
  variants restocked since; Stock on a past date shows earlier stock.
- It is a measure of what was sold out of what was available, not a forecast
  and not inventory turns. Turns need average stock over time, which is only
  available from daily snapshots.
- Open on every plan. No schema, job or write path.

### 9.4.2 Inventory turns

How many times a variant's stock was sold through over the days the app saved
stock for in the range. Stock is the app's own end-of-day copy (9.3.1), sales
are the imported order history (net units, §2). Only variants with inventory
tracking on have saved stock, so only they are listed.

- **Measured days.** The first and the last saved day in the range. If the
  range holds fewer than two saved days the report is empty and says so; if the
  saved days are narrower than the range, a notice names them.
- **Opening** and **Closing units** are the units on hand across locations at
  the close of the first and the last saved day (negative counts as zero; a
  location with no quantity from Shopify adds nothing).
- **Net units sold** are counted from the day *after* the first saved day
  through the last: a saved day is the stock the shop closed with, so that
  day's own sales are already out of its opening stock. A variant whose
  returns outweigh its orders counts as zero sold.
- **Average units** = (opening + closing) ÷ 2. **Turns** = net units sold ÷
  average units (two decimals; blank when the average is zero). **Turns per
  year** = turns × 365 ÷ measured days. **Days of stock** = average units ×
  measured days ÷ net units sold (blank when nothing sold).
- **Cost of goods sold** = net units sold × today's Shopify cost per item;
  **Average stock at cost** = average units × the same cost. Both are blank
  without a cost in the shop currency. The **Turns at cost** tile is the sum of
  cost of goods sold ÷ the sum of average stock at cost, over the rows shown
  that have a cost (the tile says how many). Shopify keeps no cost history, so
  the cost figures are an estimate if a cost changed; turns per variant do not
  depend on cost.
- **Net revenue** is the revenue of the same net units (9.5), **Gross profit**
  = net revenue − net units × today's cost (signed units, exactly as 9.5, so
  a variant whose returns outweigh its orders gives the same profit in both
  reports; the Cost of goods sold column shows zero for it), blank without a
  cost or when a sale has no revenue. **GMROI** (gross margin return on inventory) = gross profit ÷
  average stock at cost, two decimals, blank when either is missing or the
  average stock is zero. The **GMROI** tile is the sum of gross profit ÷ the
  sum of average stock at cost over the rows shown that have a profit. It is
  over the measured days, not scaled to a year, and it moves with cost changes
  because it uses today's cost.
- A day's stock is read shortly after the day ends (up to six hours after).
  Sales made in those first hours are already out of the saved stock but are
  counted in the next day, so the average can read a little low and turns a
  little high. The freshness line is the earlier of the newest order change
  and the time the last saved day's stock was read.
- Only the first and last saved day are used; stock between them is not
  sampled, so a variant that sold out and was restocked inside the range can
  show a lower average than it really had.

### 9.4.3 Stockout days

For each variant that had no stock at any location on at least one saved day
in the range, how many saved days that was. Stock is the app's own end-of-day
copy (9.3.1); a variant is **out of stock** on a saved day when every
location's available quantity was reported and none was above 0 (a negative
quantity at one location does not offset a positive one at another, the same
rule as Home's back-in-stock count). A day with an unreported location is
unknown and is not counted, and a day the variant had no saved row for
(inventory tracking off) is not counted.

- **Days out of stock** = saved days out of stock. **Saved days** = days in the
  range that have saved stock. **Tracked days** = saved days on which the
  variant had a saved stock row (its inventory was tracked). **Share of days
  out** = days out ÷ tracked days, so a variant tracked for only part of the
  range is not diluted by the days before it was tracked.
- **Longest run** = the most consecutive *calendar* days out of stock; two
  out-of-stock days with an unsaved day between them are not joined.
- **First day out**, **Last day out**, and **Out on last saved day** (the
  latest saved day in the range).
- Only variants with at least one day out are listed, and only variants still
  in the catalogue (a notice counts the others). Days in the saved span that
  were not captured are named in a notice and are not counted, so a stockout
  that fell only on those days is missed. Only the closing stock of each day
  is seen: a sell-out and restock inside one day is not counted. The
  freshness line is when the last saved day's stock was read.
- No new tables: the report reads the saved daily stock levels.

### 9.4.4 Overstock

Variants that sell but hold far more stock than the range's pace will use.
Dead stock (9.4) covers variants that do not sell at all; this report covers the
ones that do, slowly.

```
units per day = net units sold in the range ÷ days in the range that the order history covers
days of cover = units on hand now ÷ units per day
listed when days of cover > the chosen cover days (60, 90, 120 default, 180, 365)
excess units  = floor(units on hand − units per day × cover days)
excess at cost = excess units × today's Shopify cost
```

- **Days that count.** Days before the stored order history begins are missing,
  not zero, so the pace is counted from the later of the range start and the
  first day the history covers (the same date the "history starts" notice
  names). Otherwise a new shop would look slower, and its cover longer, than it is.
  Units of an earlier day are left out in the same way: an older order that
  changed after the history began is stored too, and would make the pace too fast.
- Net units are as in §2 (a variant whose returns outweigh its orders counts as
  zero). A variant with stock and zero net units in the range is **not**
  listed here, because there is no pace; a notice counts them and points to
  Dead stock.
- Units on hand are Shopify's current on-hand across all locations (negative
  counts as zero), so a range that ended earlier gets a notice. Stock already
  on order or in transit is not counted.
- Cost is today's Shopify cost in the shop currency; a row without one has a
  blank excess cost, and the tile says how many rows have a cost.
- The pace is an average over the whole range, so a spike makes cover look
  shorter and a quiet range makes it look longer. The report does not forecast.
- The Low stock report and Home read the replenishment worksheet and are not
  affected: this report computes its own simple cover and does not change a
  worksheet's reorder point or status.

### 9.5 Gross profit

Shopify stores one cost per inventory item and no history of it. Gross profit
is therefore an estimate, and the report labels it as one.

```
estimated cost of goods = net units × current unit cost
estimated gross profit  = net revenue − estimated cost of goods
margin                  = estimated gross profit ÷ net revenue
```

- The unit cost is the variant's current Shopify cost (§7), used only when it
  is in the shop currency. A variant with no cost, a cost in another currency,
  or no longer in the catalog has a blank cost, profit and margin.
- Profit is also blank when any of the variant's sales in the range has no
  price in the shop currency, because its revenue is incomplete. The cost is
  still shown.
- Margin is blank when net revenue is zero.
- The profit and margin totals cover only the variants with a profit figure and
  say how many of the rows on screen that is. The margin total divides by the
  revenue of those same variants, not by all revenue.
- Nothing but the cost of goods is subtracted. Where prices include tax, net
  revenue (§4) includes that tax and so does the profit.

### 9.5.1 Forecast accuracy

Tests the Stocky Parity "Last X days" forecast against what really sold. The
date range is the period being predicted; the forecast sample is the X days
immediately before it (7, 14, 30, 60 or 90; default 30).

| Figure | Definition |
| --- | --- |
| Units in sample | Net units (section 2) in the X days before the range. Below zero counts as zero. |
| Forecast | Units in sample ÷ X × the days in the range, rounded half up to whole units. |
| Actual | Net units in the range. Below zero counts as zero. |
| Error | Forecast − actual. Above zero the forecast was too high. |
| Absolute % error | \|Error\| ÷ actual. Blank when nothing sold. |

- One row per variant that sold in the sample or in the range.
- **Weighted error** (tile) is the sum of the absolute errors ÷ the sum of actual
  units. **Bias** is the sum of the errors ÷ the sum of actual units: above
  zero, forecasts ran high. Both follow the filters and search, and are blank
  when no units sold.
- It scores the parity method only. Smart Forecast models are not tested here
  and no forecast is stored: both sides are worked out from the order history
  each time the page opens.
- A range that has not ended yet warns that forecasts look too high. A sample
  that starts before the imported order history warns that forecasts are too
  low for the affected variants.
- Open on every plan. No schema, job or write path.

### 9.6 Transfers

One row per line of every transfer created in the range, whatever its status.
These are the app's own transfer documents; a transfer made directly in
Shopify is not listed.

- **Requested** is the line's quantity.
- **Shipped** is the picked quantity, or the requested quantity when nothing
  was picked. It is blank until the transfer is in transit or received.
- **Received** is the units in stock at the destination, blank until the first
  units are received.
- **In transit** is, on a transfer that is in transit, the shipped quantity less
  the units received, rejected at the destination or put back at the source, and
  zero otherwise. Units counted in on a receipt that is not posted yet are still
  in transit.
- **Rejected or missing** is shipped less received less in transit: the units
  rejected at the destination, put back at the source, or written off when the
  transfer was closed. Blank until the transfer ships.

Created, shipped and received dates are shop-local days.

### 9.7 Stocktake variances

One row per counted line of every stocktake completed in the range. Stocktakes
in progress or cancelled are not included, and a line with no count is left out
and counted in a notice.

```
variance       = counted − expected
variance value = variance × current unit cost
```

Expected is the quantity the app recorded for the item when it was added to the
stocktake. When stock moved in Shopify during the count and the count was taken
after the movement, Expected is the quantity Shopify showed when the movement
was found instead, exactly as the stocktake page and its export do, so counted
− Expected always equals the variance and stock that sold during the count is
not a variance. The value uses the current Shopify cost in the shop currency and is
blank without one. By default only lines with a variance are listed; the report
can show every counted line.

### 9.7.1 Count accuracy

One row per stocktake completed in the range (by the shop-local completion
day), built from the same counted lines as 9.7. Lines never counted are left
out and named in a notice. In-progress and cancelled stocktakes are not listed.

- A line is **exact** when its change is zero: the counted quantity equals the
  quantity expected when the line was added to the stocktake, or, when stock
  moved during the count and the count was taken after the movement, the
  quantity Shopify showed when the movement was found (as in 9.7).
  **Accuracy** = lines exact ÷ lines
  counted. It is strict: a miscount of one unit is a miss.
- **Units over** and **Units short** add up, over the lines, the units found
  beyond and below the expected quantity.
- **Value over** and **Value short** are those units × the cost per item saved
  when the count was completed (kept on lines whose count changed stock), or
  today's Shopify cost when a line has none saved, in the shop currency. A line
  with no cost in that currency is left out of both values and counted in a notice; a value is blank
  when no line of that kind has a cost. **Value short** is the cost of stock
  that was not there ("shrink").
- The **Accuracy** tile is exact lines ÷ lines counted over the rows shown.

### 9.8 Inventory adjustments

One row per line of an inventory write that this app sent and Shopify accepted
(`InventoryOperationLine.status = APPLIED`), for operations created in the
range. A line that failed, conflicted or has not been sent yet changed no stock
and is not listed. Changes made in Shopify itself or by another app never pass
through the ledger and are not listed either.

- Type is the operation kind: adjustment, stocktake, purchase order receipt,
  transfer or reversal. A transfer appears as one operation when it ships
  (units removed at the source) and another when it is received (units added
  at the destination).
- Reason and quantity are Shopify's own codes, shown in the wording of the
  Shopify admin. A code without a known label is shown as received.
- **Value of change** is the change × current unit cost, for changes to the
  `available` quantity only. Moving units into `damaged`, `quality_control` or
  `safety_stock` is not valued.
- **Made by** is the staff member's display name recorded with the operation,
  or "Automatic" for a change made by the system.

### 9.9 Purchase orders

One row per purchase order created in the range (the creation moment read in
the shop's time zone). Archived orders are listed. The report is read live from
the records this app keeps, not from Shopify, so it carries no sync date.

Every figure comes from the purchasing module's own arithmetic
(`computePurchaseOrderTotals`, reached through the purchase order services), so
the report cannot disagree with the purchase order screen or its PDF.

- **Units ordered** is units ordered less units cancelled. **Units received**
  is the sum of received quantities. **Units outstanding** is ordered, less
  cancelled, less received, never below zero per line. It is zero on a draft
  and on a closed or cancelled order: nothing more is expected on them.
- **Merchandise** is line amounts after line discounts, before tax and order
  charges. **Order total** adds tax and charges (shipping, duties, other) and
  subtracts order discounts.
- Amounts are shown in the shop currency. An order in another currency is
  converted with the exchange rate frozen on that order (shop-currency units per
  one order-currency unit). An order in another currency with no rate is
  shown blank, left out of the value tile, and named in a notice.
- **Overdue** is Yes for an order that is sent, ordered or partly received, not
  archived, with an expected date before today (shop-local). An order expected
  today is not overdue.
- **Overdue orders on Home** use this same rule over all dates, not the
  report's date range: the Home page counts every overdue order and lists the
  five expected longest ago, with supplier, expected date and days late (today
  minus the expected date, shop-local). It reads the orders as they are now,
  changes nothing, and is blank until the shop's time zone has been synced.
- **Good news this week on Home** shows two things, and nothing when both are
  empty. *Orders arrived in full*: orders with status Received, not archived,
  whose last unit arrived within the last 7 days (the instant of full receipt,
  not a calendar day); it names the three most recent with supplier and units
  received and counts the rest. *Items back in stock*: items (variants) with no
  stock at any location (every available quantity 0 or below) on the captured
  day seven shop-local days ago and stock at some location (above 0) on the
  latest captured day after it (up to today); a negative quantity at one
  location never offsets a positive one at another. An item with any location Shopify had not reported on the
  first day is not counted. If either day was not captured the line is left
  out, never shown as 0. The count for a pair of days is remembered in memory
  (captured days never change), so Home does not rescan them on every load.
  Both read existing records; nothing is stored.
- **Your last 30 days on Home** counts, over the 30 days (720 hours) up to the
  moment the page loads, both ends included: *orders placed* (purchase
  orders sent in the window, or marked as ordered in it without ever having
  been sent, whatever their status now; each counts once); *deliveries
  received* (purchase order receipts with a posted time in the window that have
  not been taken back); *stock counts completed* (counts with status Completed
  and a completion time in the window). The card is left out when all three are
  0. It counts the merchant's own records and changes nothing.
- **Trial-end reminder on Home** is an info banner shown only while the free
  trial's stored end date is later than now and at most 3 days (72 hours) away;
  the stored date is compared with the clock at each page load because it can
  pass between plan reads. It says how many whole days are left (rounded up;
  "within a day" on the last day), repeats the last-30-days activity of the
  card above in words when there is any, and links to Billing. With no trial,
  an ended trial, no plan or a plan whose recorded end has passed it is not
  shown. In app only; nothing is stored or sent.
- Tiles: purchase orders listed; units ordered; units outstanding; value
  ordered. Drafts and cancelled orders count in the first tile only. Archived
  orders are left out of units outstanding.

### 9.10 Purchase order items

One row per line of the purchase orders in 9.9, with the same date range,
status, supplier and overdue filters. The product and variant name are today's
catalog name; for a variant no longer in the catalog the report shows the title
saved on the line when it was added.

- **Ordered** is units on the line less cancelled; **Outstanding** is ordered,
  less cancelled, less received, and zero on the same orders as in 9.9.
- **Unit cost** is the cost on the line. **Landed unit cost** is the unit cost
  after the line discount plus the line's share of allocated order charges, as
  the order's landed cost method allocates them; tax is not included.
  **Line amount** is net of the line discount and before tax.
- Currency conversion and blanks follow 9.9.

### 9.10.1 Receiving and rejections

One row per line of every delivery received against a purchase order, listed by
the day the receipt was recorded (shop-local), whatever the receipt's status.
These are the app's own receipts, read as recorded: nothing is worked out again
and nothing is changed.

| Figure | Definition |
| --- | --- |
| Ordered | Units on the order line, less units cancelled. |
| Accepted | Units the receiver accepted into stock on this delivery. |
| Rejected | Units refused at the door. They are never stocked and are still owed by the supplier. The reject reason is the one typed at receiving. |
| Counted in stock | Accepted units Shopify confirmed, less units since taken back. It is lower than Accepted while Shopify has not confirmed the receipt. |
| Packing slip | The packing slip or delivery note number on the receipt. |

- **Status** is the receipt's state: waiting for Shopify, in stock, partly in
  stock, failed, being taken back, taken back, partly taken back, or take-back
  failed. A warning counts the receipts that are not fully in stock or fully
  taken back, so a merchant can filter to them.
- **Rejection rate** is rejected units divided by accepted plus rejected units
  on the lines shown, and follows the filters and search. With nothing
  delivered there is no rate. The rate is not a supplier score: the supplier
  performance report (9.11) is where fill rate and lead time are defined.
- Accepted units and the rejection rate include receipts that were later taken
  back. Filter by status to leave them out; Counted in stock shows what
  remains after a take-back.
- Names are today's catalog names; an item no longer in the catalog keeps the
  title saved on the order line.
- Open on every plan, like the other purchasing reports. No schema, job or
  write path: the report reads `PurchaseOrderReceipt`,
  `PurchaseOrderReceiptLine`, the purchase order and its supplier through the
  tenant database.

### 9.11 Supplier performance

One row per supplier that has at least one purchase order created in the range
that is not a draft or cancelled. Every figure is derived from the purchase
order facts of 9.9, so a supplier's numbers always agree with the rows of the
purchase order reports. Read live from this app's records.

- **Fill rate** is units received ÷ units ordered (less cancelled), on the
  orders created in the range. It counts receipts made after the range too, so
  it is the share of those orders that has arrived so far, not a measure of the
  period. Blank when nothing was ordered.
- **Spend** is the sum of order totals (9.9) in the shop currency. It is blank
  for a supplier with any order in another currency and no exchange rate, and
  such suppliers are named in a notice and left out of the Spend tile.
- **Days to receive** is the average of whole shop-local calendar days from the
  creation day to the day the order was fully received, over fully received
  orders, rounded half up to a whole number.
- **On time** is the share of fully received orders that have an expected date
  and were fully received on or before it (shop-local day). Orders without an
  expected date are not counted in it. Blank when none qualifies.
- **Overdue now** counts orders that are sent, ordered or partly received, not
  archived, with an expected date before today, as in 9.9.

### 9.11.1 Delivery lead times

One row per supplier that had at least one purchase order fully received in
the range. Unlike 9.11, orders are picked by the shop-local day they were
**fully received** (`fullyReceivedAt`), not the day they were created. Cancelled
orders are never counted; archived orders are. Read live from this app's
records.

- **Placing day** is the earlier of the day the order was sent and the day it
  was marked as ordered. An order with neither (for example one imported
  from Stocky without an ordered date) has no placing day: it is left out of
  every figure and named in a notice.
- **Lead time** is whole shop-local calendar days from the placing day to the
  day the order was fully received, never below zero.
- **Shortest** and **Longest** are the smallest and largest lead time among the
  supplier's orders. **Typical** is the median: the middle value, or with an
  even number of orders the two middle values averaged and rounded half up.
- **On time**, **Late orders** and **Average days late** use the expected date
  saved on the order now (it is not kept as a history). On time is the share of
  orders with an expected date received on or before it; days late are whole
  shop-local days after it, averaged over late orders and rounded half up.
  Both are blank when they have nothing to measure.

### 9.11.2 Supplier cost changes

One row per item and supplier, over committed purchase orders (not drafts, not
cancelled) created in the range. Lines with every unit cancelled are left out.
Built on the purchase order facts of 9.9; read live from this app's records.

- **First cost** and **Latest cost** are the unit cost typed on the line,
  before discounts, tax and landed charges, on the first and on the most recent
  order created in the range (ties broken by order id). It is not Shopify's
  current cost.
- **Change** is latest minus first (negative when cheaper). **Change %** is
  change ÷ first cost, blank when the first cost is zero. **Lowest** and
  **Highest** are over every order in the range.
- **Went up**, **Went down** and **Unchanged** are decided on the change
  rounded to the currency's minor unit (half up), so the label always matches
  the Change figure shown; a tenth of a cent is "Unchanged".
- A supplier's price is only compared with that same supplier's earlier price.
  An item ordered once shows no change ("One order only").
- Orders in a currency other than the shop's are left out and counted in a
  notice: converting at each order's own frozen rate would show a change that
  is only the exchange rate.

### 9.11.3 Catalog data quality

One row per variant of an **active** product that fails at least one check;
draft and archived products are left out of every check, including the
duplicate-SKU one. Read from the catalog as last synced from Shopify, so a
fix made in Shopify shows after the next sync. The freshness line is the
latest Shopify change time among the active variants checked. It covers product
details only; costs sync separately, so a cost fixed more recently may already
be counted.

- **SKU check**: Missing when blank; Duplicate when another active variant has
  the same SKU (capitals and surrounding spaces ignored); otherwise OK.
- **Barcode check** and **Vendor check**: Missing when blank.
- **Cost check** uses Shopify's unit cost for the item: Missing when it has
  none, Zero when it is 0, OK otherwise. When Shopify did not let the app read
  costs (no permission, or the read failed) or the inventory item is not
  synced, the check says Unknown and is **not** counted as a problem.
- **Problems** is how many of those four checks failed (Unknown never counts).

### 9.12 Totals, filters and export

Totals are computed from the rows left after filters and search, across every
page, never from the page on screen. Sorting puts blank values last in both
directions and breaks ties by row identity, so paging is stable.

A CSV download holds every filtered row in the on-screen order, up to 50,000
rows; the page says when a download was cut short. Money is written as a plain
decimal in the currency named in the column header, percentages as a number
with "(%)" in the header, and a missing value as an empty cell. All cells go
through the shared encoder in `app/lib/csv.server.ts`, which neutralizes
spreadsheet formulas.

### 9.13 Known limits

- A report is computed on request and held in memory for that request. Shops
  with very large catalogs or order volumes will need persisted daily
  aggregates before the 366-day range is comfortable.
- Stock on hand is current only. Stock on a past date comes from daily
  snapshots (§9.3.1), which exist from the day capture first ran; no earlier
  day can be shown.
- Every cost-based figure (stock value, gross profit, variance value, value of
  an inventory change) uses the current Shopify cost per item, not the cost on
  the day of the sale, count or change.
- Purchase order reports list orders by creation day only; only Delivery lead
  times (9.11.1) is chosen by receipt day. Supplier performance is measured on
  orders created in the range, not on receipts made in it, and does not use
  receipt-level (partial delivery) dates.
- Amounts on a foreign-currency order use the order's frozen rate, so they do
  not move with later exchange-rate changes.
