# Import from Stocky

> **Draft. Publish only once the import is in the production build** (PR #251, not on `main` at `e58f598`). Text taken from `docs/purchasing/STOCKY_IMPORT.md` on that PR. Naming Stocky here is settled (2026-12-18): plain descriptive words only, never "official", no Stocky or Shopify logo (listing draft, "Naming Stocky"). Remove this box before publishing.

If you used Stocky, you can bring your suppliers, the products they sell you, your planning levels, purchase orders and average costs into ProPo from Stocky's data export.

## What you need

The data export Stocky emailed you: a ZIP file. Upload the ZIP as it is. If your computer unpacked it by itself, zip the folder again without changing the files.

## Import

1. Open **Suppliers** and click **Import from Stocky**.
2. Choose the ZIP file and click **Check file**. This reads the file and shows what would be imported. It changes nothing.
3. Check the summary under **What the import will do**, then click **Import**.

Just installed ProPo? **Import** is available once ProPo has read your products and locations from Shopify, so that nothing in your file is left out. The page says when it is still waiting. If that sync stopped, choose **Sync catalog** on Home.

Nothing is written to Shopify. Importing the same file again adds nothing new.

Go through the open purchase orders right after the import. Stocky may still call an order open although its goods arrived long ago. If you already have the goods, or they will never come, open the order and choose **Cancel order**, or **Close order** when part of it was received. Do not receive it: receiving adds the units to your stock in Shopify, a second time if you already counted them.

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

The ZIP can be up to 25 MB, with up to 1,000 suppliers, 100,000 supplier products and 60,000 purchase order lines.

Press **Import** once. A long purchase order history is added in parts of up to 1,000 orders, with a short wait in between. ProPo goes on by itself and shows how many orders are in. Keep the page open until it says **Import finished**. A large export can take several minutes.

If you close the page, open **Import from Stocky** again to see where the import stands: still running, finished, or stopped, with how many purchase orders are missing. If it stopped, press **Go on**, or choose the same file and press **Import**: only what is missing is added, and nothing twice.
