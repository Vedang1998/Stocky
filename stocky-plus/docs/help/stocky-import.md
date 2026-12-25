# Import from Stocky

> **Draft. Publish only once the import is in the production build** (PR #251, not on `main` at `e58f598`). Text taken from `docs/purchasing/STOCKY_IMPORT.md` on that PR. Naming Stocky here is settled (2026-12-18): plain descriptive words only, never "official", no Stocky or Shopify logo (listing draft, "Naming Stocky"). Remove this box before publishing.

If you used Stocky, you can bring your suppliers, the products they sell you, your planning levels, purchase orders and average costs into ProPo from Stocky's data export.

## What you need

The data export Stocky emailed you: a ZIP file. Upload the ZIP as it is; do not unzip it.

## Import

1. Open **Suppliers** and click **Import from Stocky**.
2. Choose the ZIP file and click **Check file**. This reads the file and shows what would be imported. It changes nothing.
3. Check the summary under **What the import will do**, then click **Import**.

Nothing is written to Shopify. Importing the same file again adds nothing new.

## What comes over

| From Stocky                                                                                       | In ProPo                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Suppliers: name, currency, contact, phone, website, address, payment terms, account number, notes | Suppliers. A supplier you already have in ProPo with the same name is kept as it is. A supplier hidden in Stocky arrives archived.                                                                    |
| Order for days                                                                                    | Days between orders                                                                                                                                                                                   |
| Supplier products: supplier code, minimum order, pack size, cost                                  | The supplier's products: Supplier SKU, minimum order quantity, pack size and cost. Only products in your synced catalog come over. A product the supplier already sells you in ProPo keeps its terms. |
| Minimum stock, shelf limit, reorder point, lead time                                              | Planning levels for the whole store                                                                                                                                                                   |
| Minimum and maximum per location                                                                  | Planning levels at that location                                                                                                                                                                      |
| Purchase orders                                                                                   | Purchase orders, with the units already received. Their numbers start with STOCKY-. Receiving is not repeated, so no stock changes.                                                                   |
| Average cost                                                                                      | The average cost to start from in ProPo                                                                                                                                                               |

A value ProPo cannot read, such as a quantity that is not a whole number, is listed with its file and line and left out. The rest is imported.

## Orders Stocky never closed

An order that is still open in Stocky's export is open in ProPo too, and the units it still expects count as incoming stock, so forecasts suggest less. After the import, look through **Open** and **Overdue** under **Purchase orders**. If the rest of an old order will never come, open it and click **Cancel order** when nothing was received, or **Close order** when part of it was. Its units then stop counting as incoming.

## Not imported

Stocktakes, adjustments and transfers. Stocky suppliers set to "assign products by vendor" do not list their vendors in the export: on the supplier's page, use **Add every product from a Shopify vendor** instead.

## Need help moving?

Free migration help is available. Just reach out: `OWNER TO CONFIRM: support@propohq.com`.

## Limits

The ZIP can be up to 50 MB, with up to 1,000 suppliers and 100,000 supplier products.
