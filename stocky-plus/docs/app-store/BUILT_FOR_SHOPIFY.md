# Built for Shopify — check of `main`

**Checked:** 2026-12-18, against `main` at `34b09cf`; rows 2.1.2, 3.1.1, 3.1.4, 4.1.1, 4.1.2, 4.1.6, 4.2.3 and 4.3.2 re-checked 2026-12-22 against `main` at `2ddc129`, using the [Built for Shopify requirements](https://shopify.dev/docs/apps/launch/built-for-shopify/requirements) as published that day.

**What this means for launch:** the badge cannot be applied for at launch. Requirement 1.2 needs at least 50 net installs from shops on paid plans, five reviews, and a minimum rating; performance (2.1) needs 100 measured page loads in 28 days. This check is for building the app so it qualifies once those exist. Nothing below blocks App Store submission.

Status key: **Meets**, meaning it is checked in the code; **Gap**, meaning code work with no owner decision; **After deploy**, meaning it can only be measured on the live app; **Owner**, meaning it needs an owner decision or account step; **N/A**, meaning it does not apply to ProPo.

## 1. Prerequisites

| # | Requirement | Status | Evidence |
|---|---|---|---|
| 1.1.1 | Meet App Store requirements | In progress | `APP_STORE_READINESS.md` |
| 1.1.2 | Good Partner standing | Owner | Partner account |
| 1.2.1–1.2.3 | 50 net paid installs, 5 reviews, minimum rating | After launch | No public installs yet. Reviews may only be asked for through Shopify's neutral prompt; rewards for reviews are banned (4.3.2). |

## 2. Performance

| # | Requirement | Status | Evidence |
|---|---|---|---|
| 2.1.1 | LCP ≤ 2.5 s at p75 (enforcement paused) | After deploy | Read in the Dev Dashboard once the app has real traffic. |
| 2.1.2 | CLS ≤ 0.1 at p75 | After deploy | No layout-shifting patterns were found in the code: no images without sizes, and loading states use Polaris components. One possible source to watch: Home refreshes itself while the catalog sync runs (`useRevalidateWhile` in `app/routes/app._index.tsx`). When the sync finishes, the setup guide and **Low stock** content change size, and so can **Overdue orders**, **Good news this week** and **Your last 30 days**. |
| 2.1.3 | INP ≤ 200 ms at p75 | After deploy | The heaviest interaction is the replenishment worksheet with many rows. Check it in the Dev Dashboard first. |
| 2.2.1 | Storefront speed (Lighthouse drop ≤ 10) | N/A | ProPo has no storefront code, theme app extension or script tag. |
| 2.3.1 | Checkout speed | N/A | No checkout extension. |

Web Vitals are collected only when the latest App Bridge loads. `AppProvider embedded` (`app/routes/app.tsx`, from `@shopify/shopify-app-react-router`) adds the App Bridge script to every `/app` page. After the first deploy, confirm that the Dev Dashboard shows Web Vitals for the app. If it shows none, move the script into the document head (requirement 3.1.1 asks for the head).

## 3. Integration

| # | Requirement | Status | Evidence |
|---|---|---|---|
| 3.1.1 | Embedded with the latest App Bridge | Uses Shopify's package; confirm after deploy | `AppProvider embedded` in `app/routes/app.tsx`. App Bridge is loaded from Shopify's CDN, so it is always the latest. See the note in section 2 about the head. |
| 3.1.2 | Primary workflows inside Shopify | Meets | Every workflow is an embedded page. Downloads (PDF, CSV, ZPL) open from the admin. |
| 3.1.3 | Sign up with Shopify credentials | Meets | No ProPo account; offline session from install (`app/shopify.server.ts`). |
| 3.1.4 | Monitoring or reporting on the home page | Meets | Home **Overview** (variants synced, sync status, locations), **Low stock**, **Overdue orders**, **Good news this week**, **Your last 30 days** and **Plan**. Reports are all in the admin. |
| 3.1.5 | Third-party connections inside Shopify | N/A | No third-party connections. |
| 3.2.1 | Clean uninstall (theme app extensions) | N/A | No storefront elements. Data deletion after uninstall: `DATA_DELETION.md`. |
| 3.2.2 | No Asset API writes | Meets | No theme or asset calls; no theme scopes. |

## 4. Design

| # | Requirement | Status | Evidence |
|---|---|---|---|
| 4.1.1 | Admin look and feel, WCAG 2.1 AA contrast | Meets | Polaris web components only (no Polaris React). Inline styles are on the root error page (`RouteErrorPage.tsx`), shown outside App Bridge. The one place with its own colors is **Labels** (`app/routes/app.labels.tsx`, two `<style>` blocks, and `LabelSvg.tsx`): the print sheet and label preview are black on white with a grey preview border, because a label has to print that way. Inter font from Shopify's CDN (`app/root.tsx`). |
| 4.1.2 | Mobile-friendly | Meets in code; check on a phone | Layout grids use `auto-fit`/`minmax` or `@container` breakpoints. No raw `<table>`. Exceptions: the worksheet's product column has a 240px minimum width (`WorksheetTable.tsx`), the label preview is capped at 360px, and Labels has a visually-hidden helper with `white-space: nowrap` (an accessibility pattern). **Check on a phone in the Shopify app:** the replenishment worksheet with many columns (start with the 240px product column), the purchase order lines, receiving, and **Labels**. That is a dev-store test for the testing thread. |
| 4.1.3 | App name does not truncate in the nav | Meets | Dev Dashboard name "ProPo". |
| 4.1.4 | Use the nav menu | Meets | `s-app-nav` with `rel="home"` on the Home link (`app/routes/app.tsx`); labels from `app/lib/navigation.ts`, no emojis. |
| 4.1.5 | Contextual save bar on forms | **Gap, PR open** | No form on main uses `data-save-bar` or `ui-save-bar`. PR #258 adds it to supplier details (`SupplierProfileForm.tsx`, new and existing supplier), purchase order details (`PurchaseOrderDetailsForm.tsx`) and replenishment settings (`app.replenishment_.settings.tsx`), and keeps the bar up when the server refuses a save. Not covered yet: purchase order charges (`ChargesEditor.tsx`, rows held in page state, and one bar per page is already used by the details form) and adjustment reasons (`app.adjustments_.reasons.tsx`, inline row edits with their own Save and Cancel). #258 merges only after a dev-store test inside the admin: a bar that stays up after a save would stop merchants leaving the page. |
| 4.1.6 | Modals use `s-modal` | Meets | `ColumnsModal`, `LevelsBulkModal`, `LineDetailModal`, and the delete confirmation in `app/routes/app.replenishment.tsx`. Confirmations are in-page banners with a confirm button. |
| 4.2.1 | Spelling and phrasing | Meets | A unit test refuses developer text on screens (#125). Labels were reviewed in the help-page drafts (#254). |
| 4.2.2 | Helpful onboarding | Meets | Home setup guide (`SetupGuide.tsx`): steps with done or to do, and hidden once every step is done. It doesn't ask for anything unexplained and doesn't require another app. |
| 4.2.3 | Helpful homepage | Meets | Setup state, sync state and attention banner, low stock, overdue orders, good news this week, the last 30 days, plan. No app blocks or embeds, so `app.extensions()` status doesn't apply. |
| 4.2.4 | Helpful errors | Meets | Field errors sit on their fields (`error=` on `s-text-field` and others; supplier form, worksheet settings, PO details). Action errors are red banners that stay until the next action (`ActionFeedback.tsx`). The two toasts (`app.inventory.tsx`, `app.labels.tsx`) say a camera scan was cancelled; that is information, not an error. |
| 4.2.5 | Logical primary action | Meets | One `variant="primary"` per action group on the main flows (**Create draft**, **Receive N units**, **Ship transfer**, **Complete count**). |
| 4.2.6 | Visible previews | N/A | No visual customization. Label printing shows a label preview (`LabelSvg.tsx`). |
| 4.3.1 | No false claims | Meets | No outcome claims in the UI. The listing draft has its own claim table (`LISTING_DRAFT.md`). |
| 4.3.2 | No pressure | Meets | No timers. The one review request uses Shopify's own prompt, after the first receipt that adds stock (#270, see rows 1.2.1–1.2.3). |
| 4.3.3 | No distractions; red only for errors and destructive actions | Meets after PR #259 | Red buttons are delete, cancel, write off and reverse. Red banners are errors. Red badges from status maps are failures (receipt, adjustment or sync failed) and Out of stock on the worksheet, which stops sales now. Decided 2026-12-18 (delegated by Vedang): **Over limit** on Billing stays red because it blocks new work; **Overdue** on purchase orders becomes the warning tone. Decided 2026-12-21: **Cancelled** purchase orders become neutral like Closed, since cancelling is the merchant's own end state, not a failure. All in PR #259, whose `badge-tones.test.ts` keeps red markup badges to Over limit and no purchase order status red. |
| 4.3.4 | Don't overwhelm | Meets in code; check on a phone | Long forms are split into sections (supplier, PO, worksheet setup). Possible stacking on one page: the plan banner (lapsed or over limit), a "switched off" banner and an action banner. They appear together only in rare states. |
| 4.3.5 | Don't impersonate Shopify | Meets | No AI features, no purple, no Shopify-like logo. Logo is owner decision D2 (brand plan). |
| 4.3.6 | Dismissible ads | N/A | No promotions. |
| 4.3.7 | Label and disable premium features | Meets | Smart Forecast is labelled "Smart Forecast (Pro)" in **Columns** (`app/lib/replenishment/worksheet/columns.ts`). Without the Pro plan the column shows the plan message (`status: "PLAN"`, `app/lib/smart-forecast/worksheet.server.ts`), and the server refuses the action. Lapsed or over-limit stores see disabled controls with a banner (#222, #238). |

## 5. Category-specific

None apply. ProPo is an inventory and purchasing app; it is not in an ads, affiliate, analytics, carrier, discount, email, forms, fulfillment-service, invoice, bundles, reviews, returns, SMS or subscriptions category. Category decided 2026-12-18: Orders and shipping › Inventory › Inventory optimization, secondary Inventory - Other (`LISTING_DRAFT.md` section 8); neither adds category rules. The "Invoices and receipts" category would add 5.9.1, an order print action.

## What to do

1. **Gap, code:** the contextual save bar in 4.1.5. PR #258 covers supplier details, purchase order details and replenishment settings, and waits for a dev-store test. Purchase order charges and adjustment reasons are still to do.
2. **After deploy:** read LCP, CLS and INP in the Dev Dashboard once there are 100 page loads. If no Web Vitals appear, move the App Bridge script into the document head.
3. **Dev-store test:** phone layout of the worksheet (start with the 240px product column), PO lines, receiving and Labels (4.1.2, 4.3.4).
4. **Decided 2026-12-18:** category (section 5) and badge tones (4.3.3, PR #259).
5. **After launch:** apply for the badge once 1.2 is met.
