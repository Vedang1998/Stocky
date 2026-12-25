# ProPo — Shopify App Store listing draft

**Status:** Draft for owner review. Nothing here has been entered in the listing form.
**Prepared:** 2026-11-10. **Rechecked in full:** 2026-12-24, against `main` at `bd223a0` and the official pages of that day.
**Sources:** Shopify [App Store requirements](https://shopify.dev/docs/apps/launch/shopify-app-store/app-store-requirements) (sections 1–4), [listing best practices](https://shopify.dev/docs/apps/launch/shopify-app-store/best-practices), [app listing categories](https://shopify.dev/docs/apps/launch/app-store-review/app-listing-categories), [Shopify App Pricing](https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing), and the repository code.

Requirement numbers in square brackets (for example [4.3.3]) refer to the App Store requirements page. "BP" means the best-practices page.

Lines marked `OWNER TO FILL` or `OWNER TO CONFIRM` need something only the owner can give. Lines marked **Gated** describe a feature that exists in the code but is switched off by default (`app/lib/feature-flags.server.ts`). Shopify requires the app to deliver what the listing describes [2] and to work without errors during review [2.1.1, 2.1.2], so a gated feature must either be switched on in the build that is reviewed or be removed from every field below.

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

**Decided 2026-12-18 (D4, owner delegated the call):** the listing may name Stocky in plain descriptive words, and only to say where a merchant is coming from. Approved wording: "Switch from Stocky", "imports your Stocky export". The import (#251) is on `main`, so sections 5 and 6 name it. Rules for every Stocky mention, checked against the requirements and best practices on 2026-12-18:

- **Allowed:** App introduction, App details and Features text, as a descriptive reference with ProPo's own name leading the listing (best practices "show compatibility without implying affiliation").
- **Never in:** the app name or the TOML name [4.1.2], the app card subtitle (benefit text only, no keywords [4.4.1]), search terms, the icon, the feature image or screenshots [4.4.3]. Screenshots of the import screen must not show a Stocky logo.
- **Never say or imply:** "official", "by Shopify", "Stocky 2", "replaces Stocky", "Stocky++", partnership or endorsement. Don't use any Stocky or Shopify logo or artwork (`docs/product/00_READ_ME_FIRST.md`).
- Recheck these lines against the listing requirements again on the day of submission.

---

## 2. App name

```
ProPo Purchase Orders & Stock
```

29 characters (limit 30, BP 5.A.1). Leads with the brand [4.1.2]. The short form "ProPo" is acceptable in the Dev Dashboard because both names share the distinctive word [4.1.1].

- **Decided 2026-12-25 (owner):** this is the listing name. The app is called "ProPo" in the Dev Dashboard.
- `OWNER TO CONFIRM:` search the App Store for "ProPo" and check that no app or developer already uses it [4.1.2]. On 2026-12-24 no app used the address `apps.shopify.com/propo`.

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
ProPo plans purchasing from your Shopify products, stock and sales. Run a forecast to see each product's stock, incoming units, daily sales and suggested order, with the steps behind every number. Turn it into draft purchase orders priced from your suppliers' terms, and spread freight and duties into a landed unit cost. Then receive deliveries by barcode, count stock and move it between locations. Coming from Stocky? Import your export file to bring suppliers and purchase orders with you.
```

493 characters (limit 500, BP 5.B.5). Every sentence maps to code on `main` (checked 2026-12-24 at `bd223a0`):

| Claim | Where it is |
|---|---|
| Forecast with stock, incoming units, daily sales, suggested order, and the steps behind it | **Replenishment** → **Run forecast** opens the live table (`app/routes/app.replenishment_.live.$forecastId.tsx`); **View** opens the steps |
| Draft purchase orders priced from supplier terms | **Create purchase orders for N ticked rows**; line costs from the supplier's terms and price tiers |
| Freight and duties spread into a landed unit cost | Purchase order **Charges**: Shipping, Duties and customs, **Spread charges by** |
| Receive by barcode, count and move stock | Receiving, Stocktakes and Transfers. **Gated**: each needs its switch on in the reviewed build (section 6); drop that part of the sentence if any is off |
| Import from Stocky | **Suppliers** → **Import from Stocky** (`app/routes/app.stocky-import.tsx`, `docs/purchasing/STOCKY_IMPORT.md`) |

Do not add "replaces Stocky", "AI" or "seasonal" wording (Stocky may be named only as in "Naming Stocky" above). Name Smart Forecast only in the Pro plan text (section 7).

## 6. Feature list

Up to 80 characters each (BP 5.B.6). Describe what the merchant does, not how it is built. In this order:

```
Suggested reorder quantities from your sales, stock and incoming units
Turn suggestions into purchase orders priced from supplier price breaks
Receive deliveries by barcode scan and print labels for what arrived
Stock counts that compare counted to expected before updating Shopify
Spread freight and duties across order lines as a landed unit cost
Move stock between locations with tracked pick, ship and receive steps
Supplier records with vendor SKUs, minimum order quantities and price breaks
Inventory value, dead stock and low-stock reports with CSV export
Look up stock, receive deliveries and count stock from Shopify POS
Imports your Stocky export: suppliers, levels, costs and purchase orders
```

- Lines 3, 4, 6 and 9 are **Gated** and in the launch listing by owner decision (2026-12-11). Their switches are off by default and each goes on only after its inventory write release gate has passed: `FEATURE_RECEIPT_WRITES` (3), `FEATURE_STOCKTAKE_INVENTORY_WRITES` (4), `FEATURE_TRANSFER_WRITES` (6). A line whose switch is off in the reviewed build comes out.
- Line 6 needs no extra scope: the app manages transfers itself and moves stock with `inventoryAdjustQuantities` (`write_inventory`).
- Line 9 is the ProPo POS tile (`extensions/propo-pos`), a Growth and Pro feature (decided 2026-12-23): the app refuses POS on Essentials (`app/lib/pos/pos-access.server.ts`), so the plan text names it with Growth. Receiving, counting and receiving transfers at POS need the same switches as lines 3, 4 and 6; stock lookup needs none.
- The pages checked do not say how many lines the form accepts. If it takes fewer, keep them in this order.

## 7. Pricing section

Pricing appears here only [4.2.3]. It must list every option, including trial length and how charges work [4.2.1]. Billing is Shopify App Pricing [1.2.1]: plans are set up in the Partner Dashboard and Shopify hosts the plan selection page. Plan prices are set in USD; Shopify converts for merchants billed in a local currency.

The prices and limits below are the ones the app shows and enforces (`app/billing/plans.ts`). `OWNER TO CONFIRM:` the three plans in the Partner Dashboard match them. Their names and feature lines are saved in the draft listing since 2026-12-25, and Shopify's plan page already shows them, before anything is submitted. If a feature is off when the app is submitted, take its line out there too. The plans carry the mark "Free for partners and developers" since 2026-12-25, which the review does not need (`REVIEWER_TEST_INSTRUCTIONS.md`, Part A, item 3).

Billing method: Recurring charge. Free trial: 14 days. Shopify gives the trial on a store's first plan and counts trial days already used in the last 180 days, including on another ProPo plan or before a reinstall, so say "14-day free trial" and never "on every plan change".

**Decided 2026-12-18 (owner delegated the call):** 14-day trial, no free plan, Essentials at $29 with all four workflows (suppliers and purchase orders, replenishment worksheets, receiving, stock counts and transfers). The Stocky import is free on every plan. **Migration help** (decided 2026-12-18): offered on request only. Listing text, if used: "Free migration help is available. Just reach out." No step-by-step offer.

| Plan | Monthly | Yearly | Plan text for the listing |
|---|---|---|---|
| Essentials | $29 | $290 | 1 location. Up to 2,500 active variants. Unlimited purchase orders. Suppliers, replenishment, receiving, stock counts and reports. Landed and average cost. Stocky import. Transfers need a second location. |
| Growth (recommended) | $79 | $790 | Everything in Essentials. Up to 5 locations. Up to 15,000 active variants. ProPo in Shopify POS. Purchase order approvals. |
| Pro | $149 | $1,490 | Everything in Growth. Up to 15 locations. Up to 50,000 active variants. Smart Forecast. |

### Top features, to paste

The plan page that Shopify shows after install lists what each plan includes only when **Top features** is filled in. On 2026-12-24 it showed names and prices alone. Where: Partner Dashboard, App distribution, ProPo, Distribution, **Manage listing**, **Edit** beside English, then **Pricing content** and the plan. Enter the **Display name** and one feature per line. The same text appears on the listing. Shopify's page states no length limit for a line; the longest line here has 33 characters.

Essentials:

```
1 location
Up to 2,500 active variants
Unlimited purchase orders
Suppliers and reorder suggestions
Receiving and stock counts
Landed and average cost
Reports with CSV export
Import from Stocky
```

Growth:

```
Everything in Essentials
Up to 5 locations
Transfers between locations
Up to 15,000 active variants
ProPo in Shopify POS
Purchase order approvals
```

Pro:

```
Everything in Growth
Up to 15 locations
Up to 50,000 active variants
Smart Forecast
```

Transfers stand under Growth because they need two locations and Essentials includes one; no plan switches them off. "Receiving and stock counts" and "Transfers between locations" come out if their switches are off in the reviewed build.

**Description of additional charges:** none. No Enterprise line: the app recognizes only Essentials, Growth and Pro, and any other plan resolves to "Subscription not recognized" (`findSelfServePlan`), so a custom plan needs code before it can be offered (decided 2026-12-21 by the coordinator).

Notes for the owner:

- **Every plan has the core workflows** (strategy §2.1). A transfer needs two locations and Essentials includes one, so the Essentials text says so. Three extras are built and refused by the server on a smaller plan: ProPo in POS (`pos.receiving`) and purchase order approvals (`workflow.approvals`) from Growth, and Smart Forecast (`forecast.smart`) on Pro. Shopify Flow, AI credits and accounting export are not built, so they are left out [2], [4.2.1].
- **Landed and average cost are on every plan today.** The plan catalog also holds a `cost.landed` key under Growth that no screen checks. If that check is ever added, this text and the pricing page change with it.
- **Users per plan are left out.** The proposal caps users (3 / 10 / unlimited), but ProPo uses offline access tokens only and has no staff accounts or roles, so it cannot count or enforce users.
- **Months of reporting history are left out** (owner decision 2026-12-11). The app imports the last 60 days of orders at install, fills in older orders up to two years back, and keeps facts from then on; it enforces no history limit per plan.
- **Limits must be enforced before they are published.** Locations and active variants are enforced (#228): a store over either cannot start new work until it is back within its plan. Purchase orders have no limit on any plan (owner decision 2026-12-23).
- **Yearly prices are listed** because the plans were set up with them and the listing has to name every option [4.2.1].
- **Enterprise by contract** could later be offered as a private plan (Shopify App Pricing allows up to eight public plans and unlimited private plans), but only after the app recognizes it.
- Public pricing page (BP 5.C, item 8): `https://propohq.com/pricing/`.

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

## 9. Integrations

**Leave empty.** BP 5.B.7 says not to list Shopify itself or apps ProPo does not directly connect to. ProPo connects to no other platform today. The label download is a ZPL text file that Zebra printers accept (`app/routes/app.warehouse_.labels.tsx`); that is a file format, not an integration, and it sits behind the receiving switch.

## 10. Languages

**English only.** The UI has no translation layer and every string is English [4.3.2].

Do not promise printed papers in every language. With PR 471 the PDF papers show Latin (Polish, Turkish, Czech and Vietnamese included), Greek and Cyrillic letters. Japanese, Chinese, Korean and Arabic names on papers come after launch (issue 472); the screens show them.

## 11. Install requirements

- **Sales channel requirements:** none. Do not tick "Merchant must have online store"; ProPo adds nothing to the storefront [4.3.1].
- **Geographic requirements:** none. No feature depends on the merchant's country, currency or shipping region [4.3.8].
- **API permissions:** none beyond the standard Admin API scopes; no Shopify Plus-only API is used [4.3.8].
- **Sales channel app:** no. Submit as a regular app [4.5.2].

## 12. Links and contacts

- Privacy policy URL (required, BP 5.E): `OWNER TO FILL` — publish `PRIVACY_POLICY_DRAFT.md` after legal review.
- Developer website: `https://propohq.com`
- Support email: `support@propohq.com` (`OWNER TO CONFIRM` the mailbox receives mail; must not contain the word "Shopify", per the submission page)
- FAQ / help docs: `https://propohq.com/help/`
- Terms of service URL (optional, shown in the install modal): `OWNER TO FILL`
- App submission contact email (where review emails go): the owner's work email, entered at submission. Add `noreply@shopify.com` to its allowed senders.
- Demo store URL (optional, BP 5.B.2): leave empty.

App URLs and the API contact email must not contain "Shopify" or "Example" (submission page, Configuration setup). The production app address is `https://app.propohq.com`.

## 13. Visual assets

**App icon:** 1200 × 1200 px, JPEG or PNG (submission page). No Shopify bag or wordmark [4.4.3], no price [4.2.2], not just text. The icon is ready at that size in the project's brand folder (`propo-app-icon-1200.png`).

**Feature media (optional):** a 1600 × 900 image with one focal point and alt text, or a 2–3 minute video with no more than 25% screen recording (BP 5.B.1). No Shopify logos, and do not repeat the subtitle in the image.

### Screenshot shot list

3–6 desktop screenshots, 1600 × 900 (16:9), each with alt text (BP 5.B.3). Capture the app UI only: crop out the browser window and the Shopify admin frame, including its logo and navigation [4.4.3], [4.4.4]. Use a development store with made-up products and suppliers; no real names, emails or phone numbers. No overlaid captions with figures, prices, ratings or quotes [4.2.2], [4.3.4], [4.3.6]. Each shot shows a different screen [4.4.5].

| # | Screen and state | Alt text |
|---|---|---|
| 1 | Replenishment table after a forecast, 8–12 rows with some items low | Replenishment table showing each product's stock, incoming units, daily sales, suggested quantity and order quantity |
| 2 | **View** on one row, with the steps behind its number | How one product's suggested quantity was worked out, step by step |
| 3 | A sent purchase order with Shipping and Duties and customs added (after PR #419) | Purchase order lines with quantities, unit cost and landed cost after freight and duties |
| 4 | **Gated:** Receive page mid-delivery, a few lines counted | Receiving a delivery by barcode scan against a purchase order |
| 5 | **Gated:** Stocktake with Expected, counted and Difference filled in | Stock count comparing expected and counted quantities |
| 6 | ProPo on Shopify POS, **Look up stock** | Looking up a product's stock in ProPo on Shopify POS |

Shopify asks for a point-of-sale or mobile screenshot from apps that work there, so number 6 replaces the supplier page of the older plan. Screens 4 and 5 come out if their switches are off in the reviewed build. Check every banner in a shot before capturing.

State on 2026-12-24: 1, 2, 4 and 5 are taken on the test store at 1600 × 900 (launch rehearsal, issue 74). Number 3 waits for PR #419 and number 6 for the owner's POS device.

## 14. Demo screencast: shot list and captions

Nothing is recorded yet. Record it once the launch build is live with the three stock switches on. Each shot is numbered after the step it shows in `REVIEWER_TEST_INSTRUCTIONS.md` Part B and ends on that step's expected outcome, so a reviewer can follow both side by side. About seven minutes, silent, with captions in the picture.

### Shopify's rules for the video (checked 2026-12-25)

- **Requirement 4.5.3:** show the app's onboarding and the features described in the listing, as clear step-by-step setup of the core features, in English or with English subtitles. ([App Store requirements](https://shopify.dev/docs/apps/launch/shopify-app-store/app-store-requirements))
- **Best practice 5.G:** show the setup process and functionality, and the expected outcome of each test case. ([Best practices](https://shopify.dev/docs/apps/launch/shopify-app-store/best-practices))
- **Pass app review:** "a short screencast of how your app should work" goes with the testing instructions. ([Pass app review](https://shopify.dev/docs/apps/launch/app-store-review/pass-app-review))
- Shopify publishes no length, file format or hosting rule. An unlisted YouTube, Vimeo or Loom link is what developers report using (forum posts, not Shopify docs). Paste the link where the submission form asks for the screencast, and put the same link at the top of the testing instructions.

### Before recording

| Needed | For shots | Who |
|---|---|---|
| A fresh, free development store with no ProPo: two locations, three products with SKU, barcode, tracked stock of 20 at both locations, one vendor | 1 to 3 | The owner creates it in the Partner Dashboard (free) |
| The test store with ProPo on Growth: realistic daily sales for at least 30 days up to yesterday, two locations, a supplier with a contact email and products with barcodes | 4 to 13 | Already set up; check the sales history first |
| The sample file https://propohq.com/help/sample-stocky-export.zip | 4 | Online now |
| A phone or tablet with Shopify POS signed in to the test store, at a location that has an order on its way | 11 | The owner has a POS device and films this shot shortly before Submit |
| Receiving, stock count and transfer switches on in the recorded build | 7 to 9 | Only once each release gate has passed |
| 1600 × 900 or 1920 × 1080 browser window, one tab, no bookmarks bar, no account menu or email in view, made-up names only | all | Whoever records |

Record silent and burn in the captions. Show each caption for at least 4 seconds. A slash below separates one caption from the next.

Record shots 1 to 3 on the live server. The test store already has ProPo installed, and removing it only for the video would start the deletion of its data. Do not install ProPo on the second store while the hosted stock test runs: the switches count for every store, and that test needs the test store to be the only one.

### Shot list

| # | Reviewer step | Time | On screen | Captions | Data |
|---|---|---|---|---|---|
| 1 | 2 | 0:00 | Install link, Shopify's permission screen, approve. Shopify's plan page opens. Choose **Growth**, approve. ProPo's **Home** opens. | ProPo plans purchases and manages stock inside Shopify admin. / Install it and approve the permissions. No separate account or password. / Choose a plan on Shopify's plan page. It is free on test stores. / **Result:** ProPo opens on Home. No screen asks for a store address. | Fresh development store |
| 2 | 2 | 0:40 | **Settings**, then **Plans and billing**: **Current plan** shows Growth. | **Result:** see or change your plan any time under Settings, Plans and billing. | Fresh store |
| 3 | 3 | 0:55 | **Home** while **Variants synced** fills in. | Products, stock and locations sync by themselves. / Past orders follow in the background, up to two years back. / **Result:** Variants synced shows the store's variants. | Fresh store, three products |
| 4 | 4 | 1:20 | Switch to the test store (caption it). **Suppliers**, **Add supplier** (name, currency, email). On its page **Add vendor's products**. **Edit** one product, enter supplier SKU, cost, minimum order, pack size, **Save terms**, then **Add tier**. Then **Import from Stocky**, choose the sample file, **Check file**, **Import**, wait for **Import finished**, open **Purchase orders**. | Now on a test store with a month of sales. / Add a supplier and all products from one vendor in one step. / Save the supplier's SKU, cost, minimum order, pack size and price breaks. / Coming from Stocky? Check the export first, then import it. / **Result:** 2 suppliers and 2 orders added: STOCKY-9001 received, STOCKY-9002 still to arrive. Stock in Shopify does not change. | Test store, sample ZIP |
| 5 | 5 | 2:20 | **Replenishment**, choose the supplier under **Products**, **Run forecast**. **View** on one row: the steps behind the number. Type quantities in **Order** on two rows, tick both, choose **Deliver to**, **Create purchase orders for 2 ticked rows**. | Run a forecast to see what to reorder. / Open a row to see each step behind its number. / Change any quantity, then create the orders. / **Result:** one draft purchase order per supplier, priced from the supplier's terms. | Test store with 30+ days of sales; at least two products below need |
| 6 | 6 | 3:05 | Open the draft. **Add charge**: Shipping. **Add charge**: Duties and customs. **Save charges**. **Mark as sent**. Under **Documents**, **Receiving sheet (PDF, no costs)**. Then Purchase orders **Settings** (top of the page), tick the approval box, **Save settings**: a new draft shows **Needs approval**. Clear the tick. | Add freight and duties. ProPo spreads them across the lines. / Mark the order as sent and download a receiving sheet. / **Result:** each line shows its landed cost; the total includes the charges. / On Growth and Pro, orders can need a colleague's approval before they are sent. | The draft from shot 5 |
| 7 | 7 | 4:00 | **Receiving**, **Receive** on the order. Scan a barcode or type a SKU into **Scan a barcode or type a SKU**, type a quantity on the second line, **Receive N units**, **Print labels for these units (ZPL)**. Then the product in Shopify admin. Back on the order, **Close order**: the question appears; click **Keep it**. | Receive a delivery by scanning barcodes. / Print labels for what arrived. / **Result:** stock goes up in Shopify by the same number. / Closing an order asks first, because a closed order can't be reopened. | The sent order from shot 6, products with barcodes |
| 8 | 8 | 4:50 | **Stocktakes**, **Start count** at the default location. Enter one count that differs from **Expected**, **Save**, **Complete count**. Then the product in Shopify admin. | Count stock at a location. / See expected, counted and the difference. / **Result:** On hand in Shopify matches the count. | Test store |
| 9 | 9 | 5:30 | **Transfers**, **Create draft** from one location to the other, add an item, **Ship transfer**, then **Receive all N units**. | Move stock between two locations. / **Result:** it leaves the first location when it ships and arrives at the second when it is received. | Two locations; item stocked at both |
| 10 | 10 | 6:05 | **Reports**: ABC analysis, Dead stock, Low stock, Stock on hand, **Download CSV**. | See what sells, what doesn't and what runs low. / **Result:** any report downloads as a CSV with the rows on screen. | Test store with sales |
| 11 | 11 | 6:30 | **Shopify POS on a phone or tablet:** smart grid, **Add tile**, **App**, **ProPo inventory**, the **ProPo** tile, **Look up stock**, **Receive a delivery**, then the **ProPo stock** block on a product. | On Growth and Pro, ProPo works in Shopify POS too. / Look up stock and receive deliveries at the counter. / **Result:** stock at this location shows on the product. | **Needs a POS device**, an order on its way to that location |
| 12 | 5 (Pro) | 6:55 | **Settings**, **Plans and billing**, **Change plan**, choose **Pro**, approve. **Replenishment**, **View** on a row, **Run Smart Forecast**. | On the Pro plan, Smart Forecast adds a second opinion. / **Result:** it shows beside the standard suggestion and never changes it. | Test store with sales |
| 13 | last | 7:15 | **Home**. | Help: propohq.com/help. Support: support@propohq.com. | none |

### Leave out together

If a feature is switched off in the reviewed build, cut its shot, its line in the listing and its step in the testing instructions at the same time. POS (shot 11) may be recorded separately and joined in, as long as the captions say it is the same test store.
