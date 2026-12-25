# ProPo — testing instructions for Shopify App Review

**Status:** Draft for owner review. Not submitted.
**Prepared:** 2026-11-10. **Part B rewritten and every label rechecked:** 2026-12-24, against `main` at `bd223a0`. Step 6 describes the redesigned purchase order page of PR #419, which is not on `main` yet. **Steps 1 to 10 followed word for word:** 2026-12-25, on a local copy of `main` with every launch pull request joined, starting from a store without products. Shopify was replaced by a stand-in, so steps 11 and 12 and the look inside Shopify admin still need the test store.
**Sources:** App Store requirements 1.2, 2.1, 2.3 and 4.5 ([link](https://shopify.dev/docs/apps/launch/shopify-app-store/app-store-requirements)); [Pass app review](https://shopify.dev/docs/apps/launch/app-store-review/pass-app-review); [Shopify App Pricing — Testing](https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing#testing).

Part A is for the owner and is not pasted anywhere. Part B is the text for the **Testing instructions** field of the submission form, as one plain block because the field shows no formatting. Button and field names in Part B are copied from the UI code; update them if the UI changes before submission.

---

## Part A — before pasting (owner only)

These instructions only work if all of the following are true on the build Shopify reviews. Each item is a failure reason Shopify lists in [Common app review problems](https://shopify.dev/docs/apps/launch/app-store-review/pass-app-review#common-app-review-problems).

1. **Install lands in the app with no shop-domain prompt** [2.3.1–2.3.4]. Done in PR #76: the template landing page and the shop-domain field are gone.
2. **Billing uses Shopify App Pricing** [1.2.1–1.2.3]. The billing page now sends plan changes to Shopify's hosted plan page and no longer calls the Billing API. Still needed: the plans themselves in the Partner Dashboard, with handles `essentials`, `growth` and `pro`; `SHOPIFY_APP_HANDLE` set on the server; and the Partner API settings `SHOPIFY_PARTNER_ORG_ID`, `SHOPIFY_PARTNER_API_ACCESS_TOKEN` and `SHOPIFY_APP_GID`. Without the Partner API settings the app reads the plan from the Admin API, which likely lists no App Pricing plan (R-195). It then never sends a shop to plan selection (steps 2 and 3 fail), and Billing may show no plan after one is chosen.
3. **Plans can be tested by the reviewer at no charge.** Since 2026-07-09 a reviewer can select any existing plan at no charge ([changelog](https://shopify.dev/changelog/posts/app-pricing-more-plans-no-charge-plan-testing-and-negative-and-fractional-app-events)). The mark "Free for partners and developers" is not needed for that. It is on for all three plans since 2026-12-25, so that other Partners can use them at $0 on their own development stores. A store with the mark is still asked to choose a plan: seen on our own test store that day, with all three at $0 and the button "Test with this plan". If a store turns out not to be asked for a plan, take the mark off before Submit: ProPo needs a subscription, and step 2 needs the plan page.
4. **Every feature named in the listing works without an error** [2.1.1, 2.1.2]. On `main`, these actions stop with an error unless their switch is on: receiving a purchase order on its **Receive** page (`FEATURE_RECEIPT_WRITES`); completing a stocktake so Shopify is updated (`FEATURE_STOCKTAKE_INVENTORY_WRITES`); shipping and receiving a transfer (`FEATURE_TRANSFER_WRITES`). The merchant sees "… is switched off in this app for now." Transfers need no extra scope: the app moves the stock with `inventoryAdjustQuantities` under `write_inventory`. The owner decided on 2026-12-11 that the launch listing includes receiving, stocktakes and transfers, so all three switches go on in the reviewed build once each feature's inventory write release gate has passed (`docs/product/06_ROADMAP_AND_RELEASE_GATES.md`; `app/lib/feature-flags.server.ts`). That decision did not waive the gates. A feature whose gate has not passed by submission stays switched off and comes out of the listing and Part B. A fourth switch, `FEATURE_ADJUSTMENT_WRITES`, belongs to no line of the listing and stays off. PR #522 then leaves Adjustments out of the menu, so a reviewer does not open a page that cannot be used.
5. **No developer text in the UI.** Done in PR #125 (issue #80); a unit test refuses developer commands, environment variable names and internal phrases on the app's screens.
6. **The background worker and Redis run in production**, so catalog sync and order webhooks are processed.
7. **The protected customer data request is approved** (see `PROTECTED_CUSTOMER_DATA_ANSWERS.md`). Without it, order data will not reach the app on the review store.
8. **Emergency developer contact is set** in the Partner Dashboard (email and phone) [4.5.6].
9. **A demo screencast is attached** [4.5.3] (shot list and captions in `LISTING_DRAFT.md` §14).
10. **The sample import file is online** at the address in step 4. It is a made-up Stocky export with two suppliers and two purchase orders, because a reviewer has no Stocky account to export from. On 2026-12-24 it was read by the app's own importer into a local test database: 2 suppliers and 2 orders added, none added the second time.
11. **The two contacts are entered in the form, not in this text:** the emergency developer contact and the email that receives review messages. They are personal details, so they are not kept in this repository.

---

## Part B — text for the Testing instructions field

Steps 7, 8 and 9 and the receiving line of step 11 need their switches on (Part A, item 4). A feature that is still off on the day of submission comes out of this text and out of the listing.

```
WHAT PROPO DOES
ProPo helps merchants decide what to reorder from each supplier, turn that into purchase orders, and receive, count and move stock. It runs inside Shopify admin. No separate account or password is needed.

TEST CREDENTIALS
None. ProPo signs in with the store it is installed on.

1. PREPARE TEST DATA (about 5 minutes, if the store is empty)
- To test transfers (step 9), add a second location first, before the products.
- Create three products with a SKU, a barcode, tracked inventory and a quantity of 20 at your default location. Use the same vendor for all three. With two locations, check that both are ticked under Inventory on each product.
- Create two or three draft orders for these products and mark them as paid.
- You can also install ProPo first and add this data afterwards. It reaches ProPo by itself within a minute or two.

2. INSTALL AND CHOOSE A PLAN
- Install ProPo and approve the permissions. Shopify's plan page for ProPo opens.
- Choose Growth and approve. It is free on test stores.
Expected: you land on ProPo's Home page in Shopify admin. No screen asks for a store address.
- To see or change the plan later, open Settings, then "Plans and billing". "Current plan" shows Growth, and "Change plan" opens Shopify's plan page again.

3. SYNC
- The product sync starts by itself after install. If "Set up ProPo" on Home shows a "Sync catalog" button, click it.
Expected: within a minute or two, "Variants synced" on Home shows the number of variants in your store.

4. ADD A SUPPLIER
- Open Suppliers, click "Add supplier", enter a supplier name, currency and contact email, and click "Add supplier".
- On the supplier's page, under "Add products", choose your vendor in "Add every product from a Shopify vendor" and click "Add vendor's products".
- Under "Products", click "Edit" on one product. Enter a supplier SKU, a cost, a minimum order quantity and a pack size, and click "Save terms". Add a price tier with "From quantity" and "Unit cost", then click "Add tier".
Expected: the three products are listed under "Products" with the terms you saved.
- Optional, to test the import: download https://propohq.com/help/sample-stocky-export.zip. On Suppliers, click "Import from Stocky", choose the file, click "Check file", then "Import".
Expected: 2 suppliers and 2 purchase orders are added (STOCKY-9001, received, and STOCKY-9002, still to arrive). Stock in Shopify does not change.

5. SEE WHAT TO REORDER
- Open Replenishment. Under "Products", choose your supplier, then click "Run forecast".
- The table shows a Suggested and an Order quantity for each variant. Click "View" on a row to see the steps behind its number.
- Sales are counted up to yesterday, so today's test orders show as 0 and the suggestions are 0. That is correct on a new store.
- To see a suggestion right away: in "View", type 40 into "Shelf limit", click "Save levels", then "Close". Click "Custom worksheet" at the top of the page, choose "Fill shelves" in "Forecast method" and click "Generate worksheet". The product's Suggested is 40 minus its stock, and "View" shows the steps. Then open Replenishment again.
- Type 10 into "Order" on two rows and tick both rows. Choose your default location in "Deliver to" and click "Create purchase orders for 2 ticked rows".
Expected: a draft purchase order for your supplier, with costs from the supplier's terms.
- Optional, Pro plan: in "View", click "Run Smart Forecast". It is advice beside the suggestion and never changes it. On a new store it says there is not enough sales history yet.

6. PURCHASE ORDER WITH LANDED COST
- Open Purchase orders and open the draft.
- Under "Charges", click "Add charge", keep the type "Shipping" and enter an amount. Click "Add charge" again, choose the type "Duties and customs" and enter an amount. Keep "Spread across lines" ticked, choose how to split them in "Spread charges by", and click "Save charges".
- Click "Mark as sent" at the top of the page.
- Under "Documents", download "Receiving sheet (PDF, no costs)".
Expected: each line shows a landed cost next to its unit cost, and the total includes the charges.
- Optional, Growth and Pro plans: on Purchase orders, click "Settings" at the top of the page (not the one in the menu), tick "Purchase orders need approval before they are sent or ordered" and click "Save settings". A new draft then shows "Needs approval", and a second staff member approves it. Clear the tick afterwards.

7. RECEIVE THE DELIVERY
- Open Receiving, find the order for your supplier and click "Receive". (STOCKY-9002 from the sample file cannot be received, because its products are not in your store.)
- Scan a barcode or type a SKU into "Scan a barcode or type a SKU" and press Enter. Each scan adds one unit to "Receive now". Type a quantity on the other line.
- Click "Receive N units" (N is the total).
- In the confirmation, click "Print labels for these units (ZPL)" to download the label file.
Expected: the order shows the units as received, and stock at the delivery location goes up in Shopify admin by the same number.

8. COUNT STOCK
- Open Stocktakes. Under "Start a count", enter a name, choose your default location and click "Start count".
- Under "Items", enter a counted quantity that differs from "Expected" for one item and click "Save".
- Under "Finish the count", click "Complete and leave them unchanged" (shown while other items have no count) or "Complete count".
Expected: "Difference" shows the change, and "On hand" for that item in Shopify admin matches the count.

9. MOVE STOCK (needs two locations)
- Open Transfers. Under "New transfer", choose "From" and "To" and click "Create draft".
- Under "Add items", enter a barcode or SKU and the units, and click "Add".
- Click "Ship transfer". Then, under "Post the receipt", click "Receive all N units".
Expected: stock leaves the first location when the transfer ships and arrives at the second when it is received.
- If ProPo says that Shopify does not stock the item at the destination, tick that location under Inventory on the product and ship again.

10. REPORTS
- Open Reports, then "ABC analysis", "Dead stock", "Low stock" and "Stock on hand". On "Stock on hand", click "Download CSV".
Expected: the file holds the rows the report shows.
- Sales reports open with the last 30 days, up to yesterday. To see today's test orders, open "Orders", choose "Today" in "Date range" and click "Apply".

11. SHOPIFY POS (optional, Growth and Pro plans)
- In Shopify POS, open the smart grid, tap "Add tile", choose "App", then "ProPo inventory". Tap the "ProPo" tile.
- Tap "Look up stock" and scan or type a SKU. Its stock at this location shows.
- Tap "Receive a delivery" to receive an order whose delivery location is this POS location.
- Open a product: the "ProPo stock" block shows its stock.

12. UNINSTALL
Uninstalling stops all processing and deletes the store's access token at once. The store's data is deleted when Shopify's deletion request arrives, 48 hours later.

GOOD TO KNOW
- English only.
- After install, ProPo imports the last 60 days of orders, then older ones up to two years back, in the background. Once the first 60 days are in, Home shows how far back the history goes.
- The product sync can take a few minutes on a large catalog.
- Labels download as a ZPL file for Zebra printers.
- Printed papers (PDF) show Latin, Greek and Cyrillic letters. A name in another script prints as a mark, with a note on the last page; its SKU and barcode still print. The screens show every script.
```
