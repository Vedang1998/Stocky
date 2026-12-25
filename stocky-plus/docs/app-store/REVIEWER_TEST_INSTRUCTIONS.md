# ProPo — testing instructions for Shopify App Review

**Status:** Draft for owner review. Not submitted.
**Prepared:** 2026-11-10, against `main` at `2685081`. **Labels rechecked:** 2026-12-16, against `main` at `c59dd5c`, with steps 2 and 3 as they work since #219 (plan selection on first open, on `main` through #406). **Test data, POS step and known limitations updated:** 2026-12-18, against `main` at `34b09cf`.
**Sources:** App Store requirements 1.2, 2.1, 2.3 and 4.5 ([link](https://shopify.dev/docs/apps/launch/shopify-app-store/app-store-requirements)); [Pass app review](https://shopify.dev/docs/apps/launch/app-store-review/pass-app-review); [Shopify App Pricing — Testing](https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing#testing).

Part A is for the owner and is not pasted anywhere. Part B is the text for the **Testing instructions** field of the submission form. Button and field names in Part B are copied from the UI code on `main`; update them if the UI changes before submission.

---

## Part A — before pasting (owner only)

These instructions only work if all of the following are true on the build Shopify reviews. Each item is a failure reason Shopify lists in [Common app review problems](https://shopify.dev/docs/apps/launch/app-store-review/pass-app-review#common-app-review-problems).

1. **Install lands in the app with no shop-domain prompt** [2.3.1–2.3.4]. Done in PR #76: the template landing page and the shop-domain field are gone.
2. **Billing uses Shopify App Pricing** [1.2.1–1.2.3]. The billing page now sends plan changes to Shopify's hosted plan page and no longer calls the Billing API. Still needed: the plans themselves in the Partner Dashboard, with handles `essentials`, `growth` and `pro`; `SHOPIFY_APP_HANDLE` set on the server; and the Partner API settings `SHOPIFY_PARTNER_ORG_ID`, `SHOPIFY_PARTNER_API_ACCESS_TOKEN` and `SHOPIFY_APP_GID`. Without the Partner API settings the app reads the plan from the Admin API, which likely lists no App Pricing plan (R-195). It then never sends a shop to plan selection (steps 2 and 3 fail), and Billing may show no plan after one is chosen.
3. **Plans can be tested by the reviewer at no charge.** The review store belongs to Shopify, not to our Partner organization, so only free plans and paid plans marked "free for partners and developers" are available to it at no charge. Mark Essentials, Growth and Pro that way in the plan settings.
4. **Every feature named in the listing works without an error** [2.1.1, 2.1.2]. On `main`, these actions stop with an error unless their switch is on: receiving a purchase order on its **Receive** page (`FEATURE_RECEIPT_WRITES`); completing a stocktake so Shopify is updated (`FEATURE_STOCKTAKE_INVENTORY_WRITES`); shipping and receiving a transfer (`FEATURE_TRANSFER_WRITES`). The merchant sees "… is switched off in this app for now." Transfers need no extra scope: the app moves the stock with `inventoryAdjustQuantities` under `write_inventory`. The owner decided on 2026-12-11 that the launch listing includes receiving, stocktakes and transfers, so all three switches go on in the reviewed build once each feature's inventory write release gate has passed (`docs/product/06_ROADMAP_AND_RELEASE_GATES.md`; `app/lib/feature-flags.server.ts`). That decision did not waive the gates. A feature whose gate has not passed by submission stays switched off and comes out of the listing and Part B.
5. **No developer text in the UI.** Done in PR #125 (issue #80); a unit test refuses developer commands, environment variable names and internal phrases on the app's screens.
6. **The background worker and Redis run in production**, so catalog sync and order webhooks are processed.
7. **The protected customer data request is approved** (see `PROTECTED_CUSTOMER_DATA_ANSWERS.md`). Without it, order data will not reach the app on the review store.
8. **Emergency developer contact is set** in the Partner Dashboard (email and phone) [4.5.6].
9. **A demo screencast is attached** [4.5.3] (outline in `LISTING_DRAFT.md` §14).

---

## Part B — text for the Testing instructions field

### Overview

ProPo helps merchants decide what to reorder from each supplier, turn that into purchase orders, and track stock through receiving. It runs inside Shopify admin. There is no separate ProPo account, so no login or password is needed.

### Test credentials

None. ProPo signs in with the Shopify store it is installed on. `OWNER TO FILL: if a pre-loaded demo store is offered, give its URL and staff access here, with no two-factor or one-time-code step (4.5.5).`

### 1. Prepare test data (about 5 minutes)

If your test store is empty:

1. Create three products, each with a SKU and a barcode, tracked inventory and a quantity of 20 at your default location. Use the same vendor for all three.
2. If you will test transfers, add a second location.
3. In Shopify admin, create two or three draft orders for these products and mark them as paid. Orders can be placed before or after installing: ProPo imports the last 60 days of orders at install, then older ones up to two years back, and picks up new ones as they are placed.

### 2. Install

1. Install ProPo from the link provided. Shopify shows the permission screen.
2. Approve. The store has no ProPo plan yet, so Shopify's plan selection page for ProPo opens.

Expected: no screen asks for a store address.

### 3. Choose a plan

1. On Shopify's plan page, choose **Growth** and approve. The plan is free on test stores.
2. You return to ProPo's **Home** page, inside Shopify admin.
3. Open **Billing** in the ProPo menu. **Current plan** shows Growth. **Change plan** opens the same Shopify page.

Upgrading or downgrading works from the same page without contacting support.

### 4. Sync the catalog

1. On **Home**, the catalog sync starts by itself after install. If **Set up ProPo** shows a **Sync catalog** button, click it.
2. Wait one to two minutes. The page updates on its own while the sync runs.

Expected: under **Overview**, **Variants synced** shows the number of variants in your store, and **Check your locations** lists your locations.

### 5. Add a supplier

1. Open **Suppliers** and click **Add supplier**. Enter a **Supplier name**, **Currency** and **Contact email**, then click **Add supplier**.
2. On the supplier's page, under **Add products**, choose your vendor in **Add every product from a Shopify vendor** and click **Add vendor's products**.
3. Under **Products**, click **Edit** on one product. Enter a **Supplier SKU**, a **Cost**, a **Minimum order quantity** and a **Pack size**, then click **Save terms**.
4. On the same product, add a price tier: enter **From quantity** and **Unit cost**, then click **Add tier**. Click **Done**.

Expected: the three products appear under **Products**, and the tier appears on the product you edited.

### 6. Replenishment worksheet

1. Open **Replenishment**. Under **New worksheet**, choose your supplier under **Supplier**, tick **Raise suggestions to the supplier's minimum order quantity** and **Round suggestions up to full packs**, and click **Generate worksheet**.
2. Each row shows a **Suggested** and an **Order** quantity. Click **View** on a row to see the numbers behind its suggestion. **Columns** adds columns such as **Available**, **Incoming**, **Per day**, **Reorder point** and **ABC**.
3. Change one **Order** value. Under **Purchase orders**, choose **Deliver to** and click **Create draft** on your supplier's row.

Expected: a draft purchase order appears in **Purchase orders**, with each line's cost taken from the supplier's terms and price tiers. Products with no orders yet have no sales and get no suggestion from sales; that is correct for a new install.

### 7. Purchase order with landed cost

1. Open **Purchase orders** and click **Create purchase order**. Choose the **Supplier** and **Deliver to**, then click **Create draft**.
2. Under **Add products**, search with **Find a product**, enter a **Quantity** (and a **Unit cost** if the supplier has none for it) and click **Add**. Add a second product.
3. Under **Charges**, click **Add charge**, choose **Shipping** as the **Type** and enter an **Amount**. Add a second charge of type **Duties and customs**. Keep **Spread across lines** ticked, choose how to split them under **Spread charges by** (By line cost, By quantity, By weight or By volume), and click **Save charges**.
4. Under **Actions**, click **Mark as sent**.
5. Under **Documents**, click **Receiving sheet (PDF, no costs)** to download the receiving sheet.

Expected: under **Products**, each line's **Landed unit cost** includes its share of the shipping and duties, and **Total** shows the charges.

`Steps 8–10 are in the launch listing (owner decision 2026-12-11); their switches go on in the reviewed build once each feature's release gate has passed.`

### 8. Receive stock

1. Open **Receiving**. Find the purchase order from step 7 and click **Receive**.
2. Scan a product barcode, or type its SKU, into **Scan a barcode or type a SKU** and press Enter (or click **Count 1**). Each scan adds one unit to that line's **Receive now**. Type a quantity into **Receive now** on the other line.
3. Click **Receive N units** (N is the total). Check the product's inventory in Shopify admin.
4. In the banner that confirms the receipt, click **Print labels for these units (ZPL)** to download the label file.

Expected: the purchase order's **Received** column and Shopify inventory at the **Deliver to** location go up by the units received.

### 9. Stocktake

1. Open **Stocktakes**. Under **Start a count**, enter a **Name**, choose a **Location**, leave **What to count** as **Everything stocked at the location**, and click **Start count**.
2. Under **Items**, enter a counted quantity for one item that differs from its **Expected** quantity, and click **Save**.
3. Under **Finish the count**, click **Complete and leave them unchanged** (shown while other items have no count), or **Complete count** once every item is counted.

Expected: the **Difference** column shows the difference, and Shopify inventory matches the count afterwards.

### 10. Transfer

1. Open **Transfers**. Under **New transfer**, choose **From** and **To**, then click **Create draft**.
2. Under **Add items**, add a product with **Add to transfer**. Enter a quantity under **Picked to ship** and click **Save**, then click **Ship transfer**. Under **Receive items**, click **Receive all**.

Expected: stock moves between the two locations in Shopify.

### 11. Reports

1. Open **Reports**. Open **ABC analysis**, then **Dead stock**, then **Stock on hand**.
2. On **Stock on hand**, click **Download CSV**.

Expected: the CSV downloads with the rows the report shows.

### 12. Shopify POS (optional)

ProPo in Shopify POS comes with the Growth and Pro plans. On Essentials, POS shows a message naming those plans; choose Growth or Pro in **Billing** first.

1. On Shopify POS for the test store, add the **ProPo** tile to the home screen if it is not there, and tap it.
2. Tap **Look up stock** and scan or enter a barcode or SKU. The product's stock at this POS location shows.
3. Tap **Receive a delivery**, choose the purchase order from step 7 (POS lists orders for this POS location, so use the same location as **Deliver to**), enter what arrived and receive it. This needs the same receiving switch as step 8.
4. Open a product's details: the **ProPo stock** block shows its stock.

Expected: the receipt shows on the purchase order in Shopify admin, as in step 8. **Count stock** and **Receive a transfer** work the same way for steps 9 and 10.

### 13. Uninstall

Uninstalling stops all ProPo processing for the store and deletes its access token at once. Shopify's data deletion request follows 48 hours later.

### Known limitations

- English only.
- Sales history covers the last 60 days before install, imported in the background after install (a few minutes on most stores), and every order from then on. Older orders, up to two years back, are filled in after that; **Home → Shopify sync** says how far back the history goes.
- Catalog sync runs in the background and can take a few minutes on large catalogs.
- Suggested quantities come from the method chosen for the worksheet (Last X days, Custom date range, Same period last year, or a shelf or target stock level). Same period last year needs a year of sales history, which a new install does not have.
- Labels download as a ZPL file for Zebra label printers.
- `OWNER TO FILL: any feature from steps 8–10 that is not available, with the reason.`

### Contact during review

- Emergency developer contact (also set in the Partner Dashboard): `OWNER TO FILL: name, email, phone`
- App submission contact email: `OWNER TO FILL`
