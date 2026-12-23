# ProPo — Shopify App Store listing draft

**Status:** Draft for owner review. Nothing here has been entered in the Partner Dashboard.
**Prepared:** 2026-11-10, against `main` at `2685081` (PR #72). **Sections 5, 6, 7 (notes), 13 and 14 refreshed:** 2026-12-18, against `main` at `34b09cf`.
**Sources:** Shopify [App Store requirements](https://shopify.dev/docs/apps/launch/shopify-app-store/app-store-requirements) (sections 1–4), [listing best practices](https://shopify.dev/docs/apps/launch/shopify-app-store/best-practices), [app listing categories](https://shopify.dev/docs/apps/launch/app-store-review/app-listing-categories), [Shopify App Pricing](https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing), and the repository code.

Requirement numbers in square brackets (for example [4.3.3]) refer to the App Store requirements page. "BP" means the best-practices page.

Lines marked `OWNER TO FILL` need a fact only the owner has. Lines marked **Gated** describe a feature that exists in the code but is switched off by default (`app/lib/feature-flags.server.ts`). Shopify requires the app to deliver what the listing describes [2] and to work without errors during review [2.1.1, 2.1.2], so a gated feature must either be switched on in the build that is reviewed or be removed from every field below.

---

## 1. Rules applied to every field

| Rule | Source |
|---|---|
| No statistics, percentages, guarantees, or "the first / the best / the only" | [4.3.3], [4.3.4] |
| No reviews or testimonials | [4.3.6], [4.3.7] |
| Prices appear in the Pricing section only, never in text elsewhere, images or the icon | [4.2.2], [4.2.3] |
| No Shopify trademarks in the icon, feature image or screenshots | [4.4.3] |
| Describe only features the reviewed build delivers | [2], [4.3] |
| Do not mention our other apps or services | [4.4] |
| App name must match or be similar to the name in the Dev Dashboard / `shopify.app.toml` | [4.1.1] |

### Naming Stocky

Section 4 of the requirements does not say whether a listing may name another app for comparison. It does say the name must not be confusingly similar to a Shopify product [4.1.2], and that Shopify trademarks may only be used to show compatibility [4.4.3]. Stocky is a Shopify-owned app, and the repository rules already forbid using its name in public branding (`docs/product/00_READ_ME_FIRST.md`).

**Decided 2026-12-18 (D4, owner delegated the call):** the listing may name Stocky in plain descriptive words, and only to say where a merchant is coming from. Approved wording: "Switch from Stocky", "imports your Stocky export". The line is written once the Stocky import (#251) is merged and live in the reviewed build. Rules for every Stocky mention, checked against the requirements and best practices on 2026-12-18:

- **Allowed:** App introduction, App details and Features text, as a descriptive reference with ProPo's own name leading the listing (best practices "show compatibility without implying affiliation").
- **Never in:** the app name or the TOML name [4.1.2], the app card subtitle (benefit text only, no keywords [4.4.1]), search terms, the icon, the feature image or screenshots [4.4.3]. Screenshots of the import screen must not show a Stocky logo.
- **Never say or imply:** "official", "by Shopify", "Stocky 2", "replaces Stocky", "Stocky++", partnership or endorsement. Don't use any Stocky or Shopify logo or artwork (`docs/product/00_READ_ME_FIRST.md`).
- Recheck these lines against the listing requirements again on the day of submission.

---

## 2. App name

```
ProPo Inventory & Purchasing
```

28 characters (limit 30, BP 5.A.1). Leads with the brand [4.1.2]. The short form "ProPo" is acceptable in the Dev Dashboard because both names share the distinctive word [4.1.1].

- `OWNER TO FILL:` confirm the final listing name and set the same or a similar name in the Dev Dashboard. `shopify.app.toml` currently has no `name` and an empty `client_id`, and its header still calls the name a "working title".
- `OWNER TO FILL:` search the App Store for "ProPo" and confirm no app or developer already uses it [4.1.2].

## 3. App card subtitle

```
Know what to reorder, then order and receive it from suppliers
```

62 characters. Benefit-led, no keywords added for search, no figures [4.4.1]. The official pages checked on 2026-11-10 do not state a character limit for this field; the submission form enforces one. If the form rejects it, use the shorter option:

```
Plan reorders from sales history and track supplier orders
```

(58 characters.) If receiving stays switched off in the reviewed build, use the shorter option, because the first one promises receiving.

## 4. App introduction

```
Reorder suggestions for each supplier become draft purchase orders, helping you avoid running out.
```

98 characters (limit 100, BP 5.B.4). Complete sentence, a benefit, no data claim [4.3.3].

## 5. App details

```
ProPo plans purchasing from your Shopify products, stock and sales. Add suppliers with their SKUs, minimum order quantities, pack sizes and price breaks. A replenishment worksheet shows each product's stock, incoming units, daily sales, reorder point and suggested quantity, and why. Turn it into draft purchase orders priced from your suppliers' terms, add freight and duties to spread into a landed unit cost, then receive, count and move stock.
```

Under 500 characters (BP 5.B.5). Every sentence maps to code on `main` (checked 2026-12-18 at `34b09cf`):

| Claim | Where it is |
|---|---|
| Supplier SKUs, MOQ, pack size, price breaks | `app/routes/app.suppliers_.$id.tsx` (Supplier SKU, Minimum order quantity, Pack size, price tiers) |
| Stock, incoming, daily sales, reorder point, suggested quantity, and why | `app/routes/app.replenishment_.$worksheetId.tsx` and `app/components/replenishment/` (columns Available, Incoming, Per day, Reorder point; **View** opens the steps behind a suggestion) |
| Draft purchase orders priced from supplier terms | Worksheet **Create draft** per supplier (`OrderPanel.tsx`); line costs from the supplier's terms and price tiers |
| Freight and duties spread into a landed unit cost | Purchase order **Charges** (`app/routes/app.purchase-orders_.$id.tsx`): Shipping, Duties and customs, **Spread charges by**; **Landed unit cost** per line |
| Receive, count and move stock | Receiving, Stocktakes and Transfers. **Gated**: each needs its switch on in the reviewed build (section 6); drop the last clause if any is off |

Do not add "replaces Stocky", "AI" or "seasonal" wording (Stocky may be named only as in "Naming Stocky" above). Smart Forecast exists on the Pro plan and is labelled separately from the standard suggestion (`app/routes/app.replenishment_.smart-forecast.tsx`); name it only in the Pro plan text, and only if it is switched on and tested in the reviewed build.

## 6. Feature list

Up to 80 characters each (BP 5.B.6). Describe what the merchant does, not how it is built.

Supported by the current build:

1. `Suggested reorder quantities by supplier, from sales, stock and incoming units` (78)
2. `Turn suggestions into purchase orders priced from supplier price breaks` (71)
3. `Supplier records with vendor SKUs, minimum order quantities and price breaks` (76)
4. `Spread freight and duties across order lines as a landed unit cost` (66)
5. `Inventory value, dead stock and low-stock reports with CSV export` (65)

Included in the launch listing (owner decision 2026-12-11). Their switches are off by default (**Gated**), so each must be switched on and tested in the reviewed build:

6. `Receive deliveries by barcode scan and print labels for what arrived` (68) — needs `FEATURE_RECEIPT_WRITES`.
7. `Stocktakes that compare counted to expected stock before updating Shopify` (73) — needs `FEATURE_STOCKTAKE_INVENTORY_WRITES`.
8. `Move stock between locations with tracked pick, ship and receive steps` (70) — needs `FEATURE_TRANSFER_WRITES`. No extra scope: transfers are managed by the app and move stock with `inventoryAdjustQuantities` (`write_inventory`).

9. `Look up stock, receive deliveries and count stock from Shopify POS` (68) — the ProPo POS tile (`extensions/propo-pos`). The POS tile is a Growth and Pro feature (decided 2026-12-21 by the coordinator, following `11_PRICING_AND_PACKAGING_STRATEGY.md`; the app does not gate it yet, owner decision pending). Receiving, counting and receiving transfers at POS need the same switches as lines 6, 7 and 8.

`OWNER TO FILL:` the number of feature lines the submission form accepts. If it is fewer than the lines above, keep 1, 2 and 4 first.

## 7. Pricing section

Pricing appears here only [4.2.3]. It must list every option, including trial length and how charges work [4.2.1]. Billing is Shopify App Pricing [1.2.1]: plans are set up in the Partner Dashboard and Shopify hosts the plan selection page. Plan prices are set in USD; Shopify converts for merchants billed in a local currency.

**All figures below are the current proposal** from `docs/product/11_PRICING_AND_PACKAGING_STRATEGY.md`, which marks prices and limits as provisional (Q-007). `OWNER TO FILL:` confirm each price and limit before entering them.

Billing method: Recurring charge. Free trial: 14 days. Shopify gives the trial on a store's first plan and counts trial days already used in the last 180 days, including on another ProPo plan or before a reinstall, so say "14-day free trial" and never "on every plan change".

**Decided 2026-12-18 (owner delegated the call):** 14-day trial, no free plan, Essentials at $29 with all four workflows (suppliers and purchase orders, replenishment worksheets, receiving, stock counts and transfers). The Stocky import is free on every plan; add it to the plan text once #251 is merged. **Migration help** (decided 2026-12-18): offered on request only. Listing text, if used: "Free migration help is available. Just reach out." No step-by-step offer.

| Plan | Price (proposal) | Plan text for the listing |
|---|---|---|
| Essentials | $29 / month | 1 location · Up to 2,500 active variants · 50 purchase orders a month · Suppliers and purchase orders · Replenishment worksheets · Receiving and stock counts · Transfers (need a second location) · Reports with CSV export |
| Growth (recommended) | $79 / month | Up to 5 locations · Up to 15,000 active variants · Unlimited purchase orders · Shopify POS tile · Everything in Essentials |
| Pro | $149 / month | Up to 15 locations · Up to 50,000 active variants · Everything in Growth |

**Description of additional charges:** none. No Enterprise line: the app recognizes only Essentials, Growth and Pro, and any other plan resolves to "Subscription not recognized" (`findSelfServePlan`), so a custom plan needs code before it can be offered (decided 2026-12-21 by the coordinator).

Notes for the owner:

- **Plans list limits, not different features.** The strategy puts all core workflows in every plan (§2.1). A transfer needs two locations and Essentials includes one, so the Essentials text says so. The POS tile is listed with Growth, as the strategy places it (owner to confirm; the app does not gate it today). Of the Growth and Pro extras it describes, only Smart Forecast (Pro) is built; Shopify Flow, approvals, AI credits and accounting export are not, so they are left out [2], [4.2.1]. `OWNER TO FILL:` whether the Pro plan text names Smart Forecast.
- **Users per plan are left out.** The proposal caps users (3 / 10 / unlimited), but ProPo uses offline access tokens only and has no staff accounts or roles, so it cannot count or enforce users.
- **Months of reporting history are left out** (owner decision 2026-12-11). The app imports the last 60 days of orders at install, fills in older orders up to two years back, and keeps facts from then on; it enforces no history limit per plan.
- **Limits must be enforced before they are published.** Locations and active variants are enforced (#228): a store over either cannot start new work until it is back within its plan. Essentials' 50 purchase orders per billing month is enforced today when a worksheet creates orders, and Billing shows it, so the plan text states it (decided 2026-12-21 by the coordinator). `OWNER TO CONFIRM` the limit stays: if it is dropped, remove "50 purchase orders a month" and "Unlimited purchase orders" from the table, and the code limit first.
- **Annual billing** ($290 / $790 / $1,490 a year in the proposal) is optional; Shopify App Pricing supports monthly plans with a yearly discount. Leave it out unless the owner wants it at launch.
- **Enterprise by contract** could later be offered as a private plan (Shopify App Pricing allows up to eight public plans and unlimited private plans), but only after the app recognizes it.
- `OWNER TO FILL:` link to a public pricing page, if there is one (BP 5.C, item 8).

## 8. Category and tags

The review team confirms classification [4.3.5]. **Decided 2026-12-18** (Vedang delegated the choice; checked against Shopify's [category list](https://shopify.dev/docs/apps/launch/app-store-review/app-listing-categories) that day, where Inventory sits under Orders and shipping, not Store management):

- **Primary:** Orders and shipping › Inventory › **Inventory optimization** ("apps that help optimize stock and inventory levels").
- **Secondary:** Orders and shipping › Inventory › **Inventory - Other** (purchase orders, receiving and counts).
- Structured features per category: pick only those that match shipped features; up to 25 per category.

**Search terms** (up to five, complete words, one idea each, BP 5.E):

1. `purchase orders`
2. `reorder`
3. `inventory forecasting`
4. `low stock`
5. `suppliers`

Add `stocktake` or `receiving` in place of one of these only if that gated feature is switched on.

## 9. Integrations

**Leave empty.** BP 5.B.7 says not to list Shopify itself or apps ProPo does not directly connect to. ProPo connects to no other platform today. The label download is a ZPL text file that Zebra printers accept (`app/routes/app.warehouse_.labels.tsx`); that is a file format, not an integration, and it sits behind the receiving switch.

## 10. Languages

**English only.** The UI has no translation layer and every string is English [4.3.2].

## 11. Install requirements

- **Sales channel requirements:** none. Do not tick "Merchant must have online store"; ProPo adds nothing to the storefront [4.3.1].
- **Geographic requirements:** none. No feature depends on the merchant's country, currency or shipping region [4.3.8].
- **API permissions:** none beyond the standard Admin API scopes; no Shopify Plus-only API is used [4.3.8].
- **Sales channel app:** no. Submit as a regular app [4.5.2].

## 12. Links and contacts

- Privacy policy URL (required, BP 5.E): `OWNER TO FILL` — publish `PRIVACY_POLICY_DRAFT.md` after legal review.
- Developer website: `OWNER TO FILL`
- Support email: `support@propohq.com` (`OWNER TO CONFIRM` the mailbox receives mail; must not contain the word "Shopify", per the submission page)
- FAQ / help docs: `OWNER TO FILL` (optional; link a dedicated page, not a landing page or shared cloud document)
- Terms of service URL (optional, shown in the install modal): `OWNER TO FILL`
- App submission contact email (where review emails go): the owner's work email, entered at submission. Add `noreply@shopify.com` to its allowed senders.
- Demo store URL (optional, BP 5.B.2): `OWNER TO FILL` or leave empty.

App URLs and the API contact email must not contain "Shopify" or "Example" (submission page, Configuration setup). `OWNER TO FILL:` production app URL.

## 13. Visual assets

**App icon:** 1200 × 1200 px, JPEG or PNG (submission page). No Shopify bag or wordmark [4.4.3], no price [4.2.2], not just text. `OWNER TO FILL:` icon file.

**Feature media (optional):** a 1600 × 900 image with one focal point and alt text, or a 2–3 minute video with no more than 25% screen recording (BP 5.B.1). No Shopify logos, and do not repeat the subtitle in the image.

### Screenshot shot list

3–6 desktop screenshots, 1600 × 900 (16:9), each with alt text (BP 5.B.3). Capture the app UI only: crop out the browser window and the Shopify admin frame, including its logo and navigation [4.4.3], [4.4.4]. Use a development store with made-up products and suppliers; no real names, emails or phone numbers. No overlaid captions with figures, prices, ratings or quotes [4.2.2], [4.3.4], [4.3.6]. Each shot shows a different screen [4.4.5].

| # | Screen and state | Alt text |
|---|---|---|
| 1 | Replenishment worksheet for one supplier, 8–12 rows with mixed ABC classes and non-zero Order values, columns Available, Incoming, Per day and Reorder point shown | Replenishment worksheet showing stock, incoming units, daily sales, reorder point and suggested quantity per product |
| 2 | A worksheet row's **View** detail with the steps behind its suggestion | How one product's suggested quantity was worked out, step by step |
| 3 | Purchase order after **Mark as sent**, with a Shipping and a Duties and customs charge and the Landed unit cost column visible | Purchase order lines with quantities, unit cost and landed unit cost after freight and duties |
| 4 | Supplier page with three products' terms and two price tiers | Supplier record with supplier SKUs, minimum order quantities, pack sizes and price breaks |
| 5 | **Gated:** Receive page mid-delivery, a few lines scanned into **Receive now** | Receiving a delivery by barcode scan against a purchase order |
| 6 | **Gated:** Stocktake with Expected, counted and Difference filled in | Stock count comparing expected and counted quantities |

Screens 5 and 6 come out if their switches are off in the reviewed build. The POS tile cannot be captured inside Shopify admin; leave it to the screencast. Merchant screens carry no developer wording on `main` (#125); still check every banner in a shot before capturing.

## 14. Demo screencast outline

Required [4.5.3]. English narration or English subtitles. Show setup step by step and the expected result of each step (BP 5.G). Record on a development store with made-up data. Target length 6–8 minutes.

1. **Install (0:00–0:45).** Start from the install link, show the permission screen listing the scopes, approve. Shopify's plan selection page for ProPo opens. Say that no separate account or password is needed.
2. **Choose a plan (0:45–1:30).** Choose Growth, approve, land on ProPo's Home. Say the 14-day trial applies. Open **Billing** to show **Current plan** and **Change plan**.
3. **Catalog sync (1:30–2:00).** Home: the sync starts by itself after install; show **Variants synced** filling in. Mention that orders are imported too: the last 60 days first, then up to two years.
4. **Supplier setup (2:00–3:00).** **Suppliers** → **Add supplier**. On the supplier page, **Add vendor's products**, then **Edit** one product: Supplier SKU, Cost, Minimum order quantity, Pack size, **Save terms**; add one price tier.
5. **Replenishment worksheet (3:00–4:15).** **Replenishment** → choose the supplier, tick the minimum order and full pack options, **Generate worksheet**. Explain the columns, open **View** on one row, change one **Order** value, then **Create draft** on the supplier's row.
6. **Purchase order with landed cost (4:15–5:15).** Open the draft. Under **Charges**, add Shipping and Duties and customs, choose **Spread charges by**, **Save charges**. **Mark as sent**, show the **Landed unit cost** column, download the **Receiving sheet (PDF, no costs)**.
7. **Gated — Receiving (5:15–6:00).** **Receiving** → **Receive** on the order, scan or type two barcodes, **Receive N units**, download the labels file. Show the updated quantity in Shopify admin.
8. **Gated — Stocktake and transfer (6:00–6:45).** Start a count, enter counts, complete, show the change in Shopify. Create a transfer, pick, ship, receive.
9. **POS (6:45–7:15).** On Shopify POS, open the **ProPo** tile: **Look up stock**, then **Receive a delivery** (gated, like step 7). Show the **ProPo stock** block on a product.
10. **Reports (7:15–7:45).** **Reports** → ABC analysis, Dead stock, Stock on hand; **Download CSV**.
11. **Close (7:45–8:00).** Billing shows the active plan and where to change it.

Drop steps 7 and 8 (and the receiving part of step 9) if those features are not switched on in the reviewed build, and drop them from the listing at the same time.
