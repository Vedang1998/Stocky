# Import from Stocky

Suppliers → **Import from Stocky** (`/app/stocky-import`) reads the data export
Stocky emails a merchant: a ZIP with `manifest.json` (export schema version 1)
and CSV files. The merchant checks the file first ("Check file" changes
nothing), then imports. Nothing is written to Shopify.

## What is taken over

| Stocky file and column | ProPo |
|---|---|
| `suppliers.csv` Name | Supplier name. A supplier already in ProPo with the same name (any case, active or archived) is reused and its details are not changed. |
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

Levels are set with the same bulk save the worksheet uses. Variants are grouped
either by all their levels together or by each level and value, whichever
takes fewer saves; each save is one entry in the level history. Every import
sets the levels to Stocky's values, so a level changed in ProPo since the last
import goes back to Stocky's; the level history keeps the earlier value.

A value that cannot be read (not a whole number, not a cost, not a Shopify ID,
a supplier ID missing from `suppliers.csv`) is listed with its file and line
and left out; the rest is imported. Importing the same file again adds no
suppliers or supplier products.

## Not taken over yet

Purchase order history, stocktakes, adjustments and transfers, and average
cost (`product_variants.csv` Average cost) are read by later work. Stocky
suppliers set to "assign products by vendor" do not list their vendors in the
export; link those with "Add products by vendor" on the supplier page.

## Limits

The ZIP may be up to 25 MB with at most 100 entries. Each CSV may unpack to at
most 30 MB. Rows are counted while each file is read, blank ones included, and
the file is refused past 1,000 suppliers, 100,000 supplier products, 250,000
variants or 500,000 per-location level rows. The upload route raises the tenant
guard's 1 MiB body ceiling to its own limit for this multipart form only.
Because one export is held in memory several times while its request runs,
each server reads one export at a time: a second upload meanwhile is refused at
once with "try again in a minute" and nothing is imported.
The page signs the shop in once, before it takes that turn, and hands that
sign-in to the tenant guard, so a slow upload does not outlive Shopify's
session token. The file must arrive within 90 seconds of taking the turn.
After each turn the shop waits twice as long as ProPo spent on it (upload,
unpacking and saving included) before its next one, and a shop whose upload
ran out of time waits five minutes, so one shop alone holds the turn at most
a third of the time. The page says how long the wait is, after a check too.

Time: a 50,000-variant catalog with a few level values imports in under a
minute locally, also on a database whose planner statistics say the levels
table is empty (a new or emptied database, the slowest case; the test starts
from it). Level lookups go 5,000 variants at a time because in that case
Postgres reads the shop's whole scope for each lookup. Each level save takes about 10 to 15 ms per group of variants,
so levels that are all different from variant to variant (thousands of
distinct values of one level) take longer; 3,000 variants with 350 different
pairs of minimum and shelf limit take 120 saves, about 12 s locally.
