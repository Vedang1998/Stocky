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
| Currency (`base` = the store's currency) | Supplier currency. |
| Contact name, Contact email, Phone, Website, Address 1/2, City, Province, Zip, Payment terms, Account number, Notes | The same supplier fields, through the supplier form's checks. A value the form refuses is left out and listed; the supplier is still created. |
| Country | Country code when it is two letters; otherwise kept in the notes. |
| Order for days | Days between orders. |
| `supplier_variant_costs.csv` Variant Shopify ID | A product the supplier sells. Only variants in the synced catalog; others are counted as not in the catalog. A product the supplier already sells keeps its terms. |
| Supplier code, Minimum order, Pack size | Supplier SKU, minimum order quantity, pack size (1 when empty). |
| Base cost price (Local cost price for a supplier in another currency) | Supplier cost. |
| `product_variants.csv` Minimum stock, Shelf limit, Manual reorder point, Lead time | Store-wide planning levels. |
| `min_max_available.csv` Minimum stock, Maximum stock | Planning levels at that location (minimum, shelf limit). |
| `product_variants.csv` Average cost | The variant's starting average cost, in the store's currency, recorded as an `OPENING` event with source `stocky_import` (see [AVERAGE_COST.md](AVERAGE_COST.md)). Only a variant with no average in ProPo yet takes it; a blank or 0 is left out. |

Levels are set with the same bulk save the worksheet uses, so each group of
variants with the same values is one entry in the level history.

A value that cannot be read (not a whole number, not a cost, not a Shopify ID,
a supplier ID missing from `suppliers.csv`) is listed with its file and line
and left out; the rest is imported. Importing the same file again adds nothing.

## Not taken over yet

Purchase order history, stocktakes, adjustments and transfers are read by
later work. Stocky suppliers set to "assign products by vendor" do not list
their vendors in the export; link those with "Add products by vendor" on the supplier page.

## Limits

The ZIP may be up to 50 MB with at most 100 entries; each CSV may unpack to at
most 50 MB, at most 1,000 suppliers and 100,000 supplier products.
