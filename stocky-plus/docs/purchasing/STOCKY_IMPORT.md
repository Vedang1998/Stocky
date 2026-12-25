# Import from Stocky

Suppliers → **Import from Stocky** (`/app/stocky-import`) reads the data export
Stocky emails a merchant: a ZIP with `manifest.json` (export schema version 1)
and CSV files. The merchant checks the file first ("Check file" changes
nothing), then imports. Nothing is written to Shopify.

Import waits until the store's locations and products have been read from
Shopify once since the install (`readFirstCatalogSync`), because it leaves out
what ProPo does not know. The page and the server both hold it back and say
what to do when that sync stopped. Later syncs do not.

## Files that are not as Stocky sent them

Macs unpack a downloaded ZIP by themselves, so merchants zip the folder again,
and some open the files in a spreadsheet first. Such an export is read when it
still says the same, and refused in plain words when it no longer does.

| What happened | What the import does |
|---|---|
| Zipped again inside a folder | Read. A ZIP with two exports in it is refused, so that they are not mixed. |
| Columns in another order, extra columns, column names in another case, blank rows | Read. A missing column is named and the file refused. |
| Semicolons or tabs between the columns, a byte-order mark, Windows line ends, TRUE and FALSE in capitals or in another language (WAHR, VRAI) | Read. |
| Prices such as `$4.50`, `1,234.50`, `1.234,50` and `4,50`; quantities such as `1,000` | Read. One that can be read two ways (`1,234` as a price, `1.000` as a quantity between tabs) is left empty and listed. |
| Dates not written as 2026-05-31 | Left empty and listed: 5/1/2026 is in May to some and in January to others. An order that loses its order date says what that means for incoming stock. |
| Shopify IDs shortened to `4.56E+13` | The file is refused, since its rows no longer say which product they are for. A supplier code, SKU or barcode shortened like that is left empty and listed. |
| Letters in an encoding other than UTF-8 | The file is refused, since names would be garbled. |
| A line with more values than there are columns, a supplier's name that runs over several lines | The line is left out and listed. |

When `purchase_order_items.csv` is refused, that is listed and the rest of the
export is imported.

## An export of another store

Shopify's IDs are never shared between stores. When an export names products,
costs or levels and ProPo knows none of those products in this store, deleted
ones included, Import answers with the check and asks first ("This export may
be from another store"). It is either the wrong file, or ProPo has not read the
store's products yet; both would add suppliers and orders without their
products. "Import anyway" goes ahead. Purchase orders alone are not looked at,
since old ones name products that are gone. The manifest's `shopify_shop_id` is
not used, because Stocky does not document what it holds.

## What is taken over

| Stocky file and column | ProPo |
|---|---|
| `suppliers.csv` Name | Supplier name. A supplier already in ProPo with the same name (any case, active or archived) is reused and its details are not changed; so is one an earlier import created that has been renamed since, which is listed. Two Stocky suppliers with one name become one, which is listed. |
| Hidden = true | The new supplier is archived. |
| Currency (`base` = the store's currency) | Supplier currency. If the store's currency cannot be read from Shopify, nothing is imported. |
| Contact name, Contact email, Phone, Website, Address 1/2, City, Province, Zip, Payment terms, Account number, Notes | The same supplier fields, through the supplier form's checks. A value the form refuses is left out and listed; the supplier is still created. |
| Country | Country code when it is two letters; otherwise kept in the notes. |
| Order for days | Days between orders. |
| `supplier_variant_costs.csv` Variant Shopify ID | A product the supplier sells. Only variants in the synced catalog; others are counted as not in the catalog. A product the supplier already sells keeps its terms. |
| Supplier code, Minimum order, Pack size | Supplier SKU, minimum order quantity, pack size (1 when empty). |
| Base cost price (Local cost price for a supplier in another currency) | Supplier cost. A supplier in another currency takes only its Local cost price; without one the cost is left empty and listed. When the supplier's currency in ProPo differs from the currency of Stocky's costs (a supplier reused by name, or a currency the supplier form refuses), its costs are left empty and listed. |
| `product_variants.csv` Minimum stock, Shelf limit, Manual reorder point, Lead time | Store-wide planning levels. |
| `min_max_available.csv` Minimum stock, Maximum stock | Planning levels at that location (minimum, shelf limit). Rows for a location that is not in the synced locations are counted, listed and left out. |
| `product_variants.csv` Average cost | The variant's starting average cost, in the store's currency, recorded as an `OPENING` event with source `stocky_import` (see [AVERAGE_COST.md](AVERAGE_COST.md)). Only a variant with no average in ProPo yet takes it; a blank or 0 is left out, and more than six decimals are rounded. An export without this column is read without averages. The average is not sent to Shopify's cost per item. |

Levels are set with the same bulk save the worksheet uses. Variants are grouped
either by all their levels together or by each level and value, whichever
takes fewer saves; each save is one entry in the level history. Every import
sets the levels to Stocky's values, so a level changed in ProPo since the last
import goes back to Stocky's; the level history keeps the earlier value.

## Purchase orders

`purchase_order_items.csv` has one row per order line. ProPo makes one purchase
order per Stocky Purchase order ID, as a record of what was bought. Importing
it moves no stock and no average cost: Stocky already put received units on
hand. Orders with "Purchase order deleted at" set are counted and left out, as
are lines with nothing ordered. An order left with no lines or with more than
1,000, the most a ProPo order can have, is listed and left out, and so is a
line with no Shopify product.

| Stocky column | ProPo |
|---|---|
| Purchase order number (Purchase order override number when set) | Number `STOCKY-<number>`. A number two Stocky orders share gets `-<Purchase order ID>` on the second. No ProPo sequence number is used. |
| Purchase order ID | Creation key `stocky-po:<ID>`; an order with that key is not added again. |
| Purchase order created at | When the order was made, which dates it in the order list and reports; Ordered at, then Purchase order date, when it is empty. |
| Purchase order archived = true | The order is archived. If it still had units to come it is Closed when some had arrived and Cancelled when none had, because ProPo archives only finished orders. |
| Supplier ID | The supplier the supplier part of the import created or reused. An order whose supplier was skipped is listed and left out. |
| Vendor name (orders with no Supplier ID) | The supplier with that name (any case); one is created, active, in the store's currency, when there is none. |
| Receive location Shopify ID | Destination. When it is empty or not a location of the store, the store's first active location; the count is listed. |
| Ordered at, Purchase order date, Expected on, Ship on, Cancel on, Invoice date, Payment due on, Supplier order number, Invoice number, Purchase order comment | Ordered at, issued, expected, ship, cancel, invoice and payment due dates, supplier order number, invoice number, internal notes. |
| Currency (from `suppliers.csv`) | The order's currency; the store's for a vendor. An order whose supplier has a currency that is not a 3-letter code is listed and left out. |
| Shipping (Shipping local for a supplier in its own currency) | A shipping charge. |
| Adjustments (Adjustments local likewise) | An other charge, or a discount when below zero. |
| Variant Shopify ID, Product title, Variant title, Variant SKU, Variant barcode, Variant supplier code, Item tax rate, Notes | The line, with its supplier SKU, tax rate and note. Lines are kept for products no longer in the catalog. |
| Quantity ordered | Ordered quantity. |
| Status delivered | Received: the Expected quantity (the ordered quantity when empty). Units ordered but not expected are cancelled. |
| Status rejected | Every unit cancelled. |
| Status not delivered | Units ordered but not expected are cancelled; the rest are still to come. A Quantity delivered above 0 on such a line is listed, since Stocky's own exports leave it empty or 0. |
| Cost price locked | Unit cost, in the supplier's currency (the store's for a vendor). An empty or 0 cost is flagged as missing, like on any other order. |
| Exchange rate | Not kept: neither Stocky's help nor the export says which way round it is. An open order in another currency says so in its internal notes. The rate can be set on the order until stock is received; without one, receiving does not update average costs. |

The order's status follows its lines: units still to come make it Partially
received when some arrived, Ordered when it has an Ordered at, and Draft
otherwise. Open orders count as incoming stock and can be received or closed
in ProPo. With nothing to come, it is Received when units arrived (received
on the last line's Received at, which also records the supplier's lead time
when the order has an Ordered at), and Cancelled when none did. Each order is
recorded in its history as imported from Stocky.

A value that cannot be read (not a whole number, not a cost, not a Shopify ID,
a supplier ID missing from `suppliers.csv`) is listed with its file and line
and left out; the rest is imported. The page shows the first 20 notes and
offers all of them, up to 10,000, as a CSV file. Importing the same file again
adds no suppliers, supplier products or purchase orders. An order already
imported is kept as it is, also when a newer export says more of it arrived.

## Not taken over yet

Stocktakes, adjustments and transfers are read by later work. Stocky's paid
and amount paid columns are not kept. Stocky
suppliers set to "assign products by vendor" do not list their vendors in the
export; link those with "Add products by vendor" on the supplier page.

## Limits

The ZIP may be up to 25 MB with at most 100 entries. Each CSV may unpack to at
most 30 MB, `purchase_order_items.csv` to 60 MB. Rows are counted while each file is read, blank ones included, and
the file is refused past 1,000 suppliers, 100,000 supplier products, 250,000
variants or 500,000 per-location level rows. A purchase orders file that is too
large, has more than 60,000 rows or cannot be read is listed as a problem and
the rest of the export is imported. These limits stay as they are because of
memory: reading 59,000 order lines takes about 550 MB, and 118,000 take 1.1 GB.

One request adds up to 1,000 purchase orders. The page then sends the same file
again by itself, with the intent "continue", until none is left, and shows how
many orders are in ProPo. A later part adds purchase orders only: it leaves
suppliers, planning levels and average costs alone, so a level changed in
between stays. The page waits out the store's turn between two parts (below)
and has to stay open. When another store has the turn, the upload runs out of
time or the connection drops, it tries again up to 20 times in a row; after any
other failure it stops, says how many orders are in and offers "Go on". Importing
the file from the start is safe too, except that it sets the levels to Stocky's
values again. 7,375 orders of eight lines take eight parts of about 25 s locally,
so about ten minutes with the waits.

An import that is not done 20 seconds after its file arrived is answered
"running", and its work goes on: a proxy such as Cloudflare gives up on a
request after about two minutes, and a store with 50,000 variants and levels at
six locations takes four to seven. The page asks every ten seconds and shows
the outcome. Which import runs is known only to the server process that runs
it, so it ends with that process and can never stay "running" after a crash.
The purchasing history records that an import started, each part that is in
(with the purchase orders still missing and the number of the first of them)
and that it finished. A page opened later reads that and says that the import
runs, finished, or stopped partway, and to import the same file again. A
restart of the web server, such as a deploy, stops a running import: check
that none is running before one (the latest `stocky_import.*` event of a shop is
`stocky_import.started`, minutes old).

The upload route raises the tenant guard's 1 MiB body ceiling to its own limit
for this multipart form only. Because one export is held in memory several times while its request runs,
each server reads one export at a time: a second upload meanwhile is refused at
once with "try again in a few minutes" and nothing is imported.
The page signs the shop in once, before it takes that turn, and hands that
sign-in to the tenant guard, so a slow upload does not outlive Shopify's
session token. The file must arrive within 90 seconds of taking the turn.
After each turn the shop waits twice as long as ProPo spent on it (upload,
unpacking and saving included) before its next one, and a shop whose upload
ran out of time waits five minutes, so one shop alone holds the turn at most
a third of the time. The page keeps its buttons off for that time and counts it down, after a check
or a refused file too.

Time: a 50,000-variant catalog with a few level values imports in under a
minute locally, also on a database whose planner statistics say the levels
table is empty (a new or emptied database, the slowest case; the test starts
from it). Level lookups go 5,000 variants at a time because in that case
Postgres reads the shop's whole scope for each lookup. Each level save takes about 10 to 15 ms per group of variants,
so levels that are all different from variant to variant (thousands of
distinct values of one level) take longer; 3,000 variants with 350 different
pairs of minimum and shelf limit take 120 saves, about 12 s locally. A purchase
order of eight lines takes about 37 ms, so 1,000 take about 37 s. Each order is
saved on its own, like each supplier and each group of levels. An import that
stops partway says so, and importing the file again adds what is missing.
