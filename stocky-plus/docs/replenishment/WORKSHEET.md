# Replenishment: the worksheet

The worksheet is where a merchant turns Stocky Parity suggestions into
purchase orders. The formulas are in [PARITY_ENGINE.md](PARITY_ENGINE.md);
this page covers what is stored, what can be changed and how orders are
created.

Code: `app/lib/replenishment/worksheet/`, screens in
`app/routes/app.replenishment*.tsx` and `app/components/replenishment/`.

## A worksheet is a snapshot

Generating a worksheet runs the engine once for every selected variant and
stores the result: the stock position, the sales figures, the supplier terms,
the calculation steps and the suggestion. Nothing on a saved worksheet is
recalculated when it is opened, so a merchant who comes back to it tomorrow
sees the numbers they were looking at today. Generating again is how changes
in stock, sales or supplier terms are picked up.

The setup page chooses:

- the forecast method and its periods;
- the stock scope: all locations together, or one location;
- for one location, which sales count: only those made there, those and online
  sales, or the whole store's. "Run forecast" keeps a location's last choice;
- which incoming stock counts (this app's open purchase orders unless the shop
  chose Shopify's, or none);
- the products: all of them, or one vendor, product type or supplier;
- the two supplier rules, minimum order quantity and pack rounding. Both are
  off unless ticked for that run. When a rule changes a quantity the row keeps
  the quantity from before the rule and shows both.

Archived products are left out. A worksheet holds up to 5,000 variants; a
larger selection is refused with a message asking for a narrower one, never
cut short. The 20 most recent worksheets are kept per shop.

`ReplenishmentWorksheet` and `ReplenishmentWorksheetLine` are tenant-owned
tables under row-level security, like every other merchant table.

## Looking at a worksheet

Filter, search, sort and page are part of the URL and run in SQL, so a
worksheet of thousands of rows is never loaded whole and the CSV export
returns exactly the view on screen. Filters: all variants, to order, low or
out of stock, with warnings, edited. Search matches product, variant, SKU,
barcode and supplier SKU.

Every row opens to show the calculation step by step, the warnings, the stock
and sales facts behind it, price, cost and margin, and each supplier's terms.

Each row carries the variant's ABC/U class from the Stocky-parity
classification in `app/lib/analytics/abc-parity.ts`: net sales over the last
eight complete weeks, ranked across the whole shop rather than only the
variants on the worksheet. The class is measured when the worksheet is
generated and stored with the row, so the column sorts in SQL and a saved
worksheet keeps the class it was made with. The summary records the eight
weeks it covers. Worksheets made before the class was recorded show none.

The **Columns** button beside the search chooses which optional columns the
table shows: SKU, barcode, supplier, supplier SKU, ABC class, price,
Shopify cost, supplier cost, margin and markup, stock figures, net units,
orders, net sales, units and sales per day, days of stock, lead time,
reorder point, forecast demand, pack size and, on the Pro plan, Smart
Forecast (see [SMART_FORECAST.md](SMART_FORECAST.md#the-worksheet-column)). Margin and markup use the
supplier cost when there is one, otherwise the Shopify cost, as on file when
the worksheet was made. When there is no figure the cell says why: no cost,
no price, currency unknown, or a price and cost in other currencies (the row
detail gives the full sentence). A price of zero leaves margin blank and a
cost of zero leaves markup blank, with no reason shown. The CSV export
leaves the figure empty in all these cases. Product, the suggested and order quantities, status and
the detail button are always shown. The choice is saved for the shop in
`ReplenishmentSettings.worksheetColumns` and applies to every worksheet; the
CSV export always has every column.

Net sales per day is the row's net sales divided by the days in the
worksheet's sales period. It is worked out when shown, from the stored net
sales, and is in the table (as a column), the row's detail and the CSV export.

## What can be changed

Only the quantity to order. The suggestion stays beside it and one click
restores it. Rows already on a purchase order are locked.

A row can also be recalculated under another method or period without
changing the worksheet. The result can be taken as that row's quantity; the
worksheet's own suggestion is left as it was.

## Settings and planning levels

The settings page stores what a new worksheet opens with: the method, its
periods, which incoming stock counts, the two supplier rules and a default
lead time. A custom date range cannot be a default because it needs dates.
Saving settings changes no existing worksheet.

A variant's minimum, shelf limit, reorder point, safety stock and lead time
are edited from the row's detail, for the stock the worksheet plans: all
locations together, or its one location. The form reads the stored levels
when it opens, since the worksheet only has the levels it was generated with.
Saving them does not change the open worksheet either; the next one uses
them.

**Set levels** beside the search changes the levels of every variant the
current filter and search show, in the worksheet's stock scope. Each level is
kept, set to a number or cleared; kept levels stay as each variant has them.
The variants come from the worksheet's own rows on the server, never from the
browser. All of them change in one transaction, up to a whole worksheet
(5,000). Levels are added only for variants still in the synced catalog, and
a variant left with no levels has its rule removed. As with one variant, the
open worksheet does not change.

Every bulk save is kept in the **level history**
(`/app/replenishment/level-history`, linked from the save's result and from
the Replenishment page): one row per variant the save changed, with all five
levels before and after, the stock scope, the time and the staff member. A
variant whose levels the save left as they were gets no row, and a save that
changed nothing records nothing, and a variant the save did not write (for
example one with no rule in a save that only clears) gets no row even if
someone else saves its levels at the same moment. The save locks the rules it
covers before reading them, so the "before" levels are the ones it overwrote.
When another save creates a variant's first rule while this save is adding
one, this save locks and reads that rule before changing it, so its row shows
the other save's levels as "before". The one case it cannot tell apart is a
rule the other save created with exactly the levels this save adds; that row
shows no levels before. History rows
(`ReplenishmentLevelChange`) are write-once: a trigger refuses any update and
the app's database role has no delete; they go only with the shop. Levels
changed for one variant from a row's detail panel are not part of this
history.

## Creating purchase orders

Rows with a quantity to order and one supplier are grouped by supplier. Each
group becomes one draft purchase order, or several when it has more rows than
one order holds. Drafts are created by the purchasing module, which prices
each line at the supplier's price for its quantity. Nothing is sent to a
supplier from here.

A row with no supplier cannot be ordered from the worksheet. A row with
several suppliers and none preferred can be given one in its detail panel
("Choose a supplier for this row"): the choice applies to that worksheet
only, and the row's minimum, pack size, lead time, reorder point and
suggestion are refigured with that supplier's terms as saved on the
worksheet, so the row matches what a run with that supplier preferred would
have made. A quantity the merchant typed is kept. The choice can be changed
again until the row is on a purchase order; the row then shows "Change this
row's supplier" and is refigured from its original figures. The choice is
refused for a row already on a purchase order, for a supplier that has since
been archived, for a row whose supplier came from the run itself (its
preferred supplier), when the row changed since the page loaded (reload and
try again), and on a worksheet made before this was possible (make a new
one). The page says how many rows still have no supplier.

Creation is safe to repeat. Each order is identified by a key made from the
worksheet, the supplier, the destination and the exact rows and quantities,
so a second attempt after a failure gets the same draft back instead of a
duplicate. A row is linked to its order only while it still shows the
quantity that went on the order; if it was edited in between, it stays open
and the page says so.

A worksheet for one location delivers there. A worksheet for all locations
asks which location the orders are for.

## Access

Both screens and the export need the `core.replenishment` capability, which
every paid plan includes. Creating orders goes through the purchasing
module's own permission check.

## Decisions made here that the owner should confirm

1. **Snapshot, not live.** A saved worksheet never changes by itself.
2. **Only the order quantity is editable.** Stock, sales and supplier terms
   are corrected where they live, then the worksheet is generated again.
3. **5,000 variants per worksheet and 20 worksheets kept.**
4. **One supplier per row.** A variant with several suppliers and no
   preferred one is not ordered until a supplier is chosen for it, either as
   its preferred supplier (then make a new worksheet) or for the row itself.
   A supplier chosen on the worksheet can be changed until the row is
   ordered; a supplier that came from the run is not changed there.

## Not done yet

- Shelf or bin location and landed or average cost columns: the app has no
  source for them yet.
- End-to-end run on the development store.
