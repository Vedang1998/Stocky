# App Store requirements check

ProPo against every numbered requirement on Shopify's [App Store requirements](https://shopify.dev/docs/apps/launch/shopify-app-store/app-store-requirements) page, read on 2026-12-24 and again on 2026-12-25 (no change). What was judged is what will be submitted: `main` at `bd223a0` joined with the pull requests waiting on that day. #403 and #410 were read on their own, because they change only how fast reports load.

Shopify's own app review skill for Claude did not load in this workspace, so the check follows the page itself. Nothing was submitted, and no setting, scope or switch was changed for it.

**Result: 60 of 69 general requirements are met, 4 are not met yet, and 5 cannot be checked yet.** Of the 60, 22 ask about something ProPo does not have. None of the category requirements in section 5 applies.

"Rehearsal" is the launch rehearsal on the test store of 2026-12-24 ([issue 74](https://github.com/Vedang1998/Stocky/issues/74#issuecomment-8046085760)). It ran `main` on a computer connected to the test store, not the app at `app.propohq.com`.

"Reviewer walk" is the second one, of 2026-12-25: reviewer steps 1 to 10 followed word for word on a local copy of `main` with every launch pull request joined, starting from a store without products. A stand-in took Shopify's place, so it says nothing about the look inside Shopify admin. Stock moved as the steps say, and no page crashed. It found two faults, #520 and #522, and five wordings in the steps (corrected in #427).

## Not met yet

| Requirement | What is missing | What fixes it |
|---|---|---|
| 1.1.1 Works without cookies or browser storage | On `main`, the stock count and transfer pages crash when a browser blocks site data (`app/lib/use-scan-queue.ts`). Everything else already copes. With the launch pull requests joined, 16 pages opened with storage and cookies refused (reviewer walk) | #433 |
| 2.1.2 No minor errors | The rehearsal found R1 to R5. R1 is the important one: a forecast run while the first orders are still arriving suggests too little and does not say so. The reviewer walk found two more: a store without products never finishes its first sync, and Adjustments stands in the menu although its switch stays off | R1: purchasing thread. R2 to R5: lists thread. #520 and #522 |
| 2.1.4 Data matches Shopify | A product deleted in Shopify stays in ProPo's lists (#394). Stock read during a sync can be out of date (#374), and an order import can stop when a worker restarts (#421) | #373 and #422. For deleted products: #398, then #489 items 1 and 2, then the switch with the owner's yes. The switch stays off at the launch release, and is turned on before Submit, so this part stays open until then |
| 4.5.3 Demo screencast | Not recorded | Testing thread, once #419 is on `main`. The owner has a device with Shopify POS and films that shot shortly before Submit |

## Not checkable yet

| Requirement | Why | What makes it checkable |
|---|---|---|
| 1.2.2 Billing works: accept, decline, ask again after a reinstall | No one has approved a plan on Shopify's plan page. In the rehearsal the page opened and showed all three plans at $0. Since 2026-12-25 the plans carry the mark "Free for partners and developers"; the page still asks for a plan, at $0 (seen that day, nothing chosen) | The steps in `PLAN_TEST.md` on the live app after the launch release. The owner agreed on 2026-12-24, as long as every amount is $0.00 |
| 1.2.3 Plans can be changed | Same: "Change plan" opens Shopify's page, but no change has been made there | Same test: choose, move up, move down, cancel |
| 2.1.1 No error that stops the review | No page crashed in the rehearsal (53 pages, two screen sizes). The app a reviewer opens is the one at `app.propohq.com`, which runs older code with receiving, counts and transfers switched off | The launch release, then the reviewer steps once more on the live app |
| 4.1.2 Unique name | `apps.shopify.com/propo` was unused on 2026-12-24. Whether the name is too close to another app or brand is a judgement | The owner chose "ProPo Purchase Orders & Stock" on 2026-12-25. Search the App Store for "ProPo" once more on the day of submission |
| 4.5.6 Emergency developer contact | It is set in the Partner account, which this check did not open | Owner: confirm it is there, with an email and a phone number |

## Every requirement

"Does not apply" counts as met: Shopify asks nothing of an app without that feature.

### 1. Policy

| No. | Requirement | Verdict | Proof |
|---|---|---|---|
| 1.1.1 | Session tokens, no reliance on cookies or storage | **Not met** | See above. Pages sign in with session tokens (`authenticate.admin`), and the app sets no cookies. `app/lib/use-stored-value.ts` falls back when storage is refused. With #433, the count page opens in Chromium with storage refused. An incognito run on the live app is still to do |
| 1.1.2 | Shopify checkout | Does not apply | No checkout or payment code |
| 1.1.3 | No theme downloads | Does not apply | No theme code |
| 1.1.4 | Only factual information | Met | Each listing line in `LISTING_DRAFT.md` was checked against the code (#427). Lines about receiving, counts, transfers and POS are true only with their switches on |
| 1.1.5 | Not a copy of another app of ours | Met | IVYY's first App Store listing |
| 1.1.6 | No marketplace | Does not apply | |
| 1.1.7 | Payment gateway rules | Does not apply | |
| 1.1.8 | Shopify POS only | Met | The only extension is for Shopify POS (`extensions/propo-pos`) |
| 1.1.9 | Buyer consent for charges | Does not apply | Nothing touches the cart or checkout |
| 1.1.10 | Cheapest shipping by default | Does not apply | |
| 1.1.11 | Browser extension optional | Does not apply | |
| 1.1.12 | Web based | Met | Runs in the Shopify admin |
| 1.1.13 | Only authorized product data | Met | Products come only from the merchant's own store |
| 1.1.14 | No agency matching | Does not apply | |
| 1.1.15 | Refunds through the original processor | Does not apply | Refunds are read, never made |
| 1.1.16 | No lending | Does not apply | |
| 1.2.1 | Shopify billing only | Met | Shopify App Pricing (`app/billing/plan-selection.ts`). No other way to charge exists in the code. The cancel offer (off) gives Shopify app credit |
| 1.2.2 | Billing implemented correctly | **Not checkable yet** | See above. In code: a store that never had a plan goes to plan selection (#219), and a reinstalled store starts without one (#159) |
| 1.2.3 | Plan changes without support | **Not checkable yet** | See above |
| 1.3.1 | No incentives for reviews | Met | Only Shopify's own review prompt, after a first receipt, with nothing offered (`app/lib/use-review-request.ts`, #270) |

### 2. Functionality

| No. | Requirement | Verdict | Proof |
|---|---|---|---|
| 2.1.1 | No critical errors | **Not checkable yet** | See above |
| 2.1.2 | No minor errors | **Not met** | See above |
| 2.1.3 | A user interface | Met | Embedded admin app and POS screens |
| 2.1.4 | Accurate sync | **Not met** | See above |
| 2.2.1 | Uses Shopify's APIs | Met | GraphQL Admin API, version 2026-07 (`app/shopify.server.ts`) |
| 2.2.2 | Consistent embedded experience | Met | Every merchant page is inside the admin. Shopify's plan page is the only other place a merchant is sent |
| 2.2.3 | Latest App Bridge, first script | Met | The library's `AppProvider` writes `app-bridge.js` before every other script. Shopify recommends the page head for it but does not require that |
| 2.2.4 | GraphQL only | Met | No REST Admin call in `app/` or `extensions/` |
| 2.2.5 | Admin extensions complete | Does not apply | No admin extensions |
| 2.2.6 | No promotion in admin extensions | Does not apply | |
| 2.2.7 | Max modal only after a click | Does not apply | Not used |
| 2.2.8 | Sidekick extensions match the app | Does not apply | None |
| 2.2.9 | No promotion in Sidekick | Does not apply | |
| 2.3.1 | Install from Shopify only | Met | `auth.login` tells the visitor to open ProPo from Shopify and never asks for a store address |
| 2.3.2 | Sign in at once after install | Met | Shopify's library does it before any page loads. Seen on the test store with the development app |
| 2.3.3 | Land in the app after install | Met | Same. The first page load no longer fails while setup runs (#111, #141) |
| 2.3.4 | Sign in again after a reinstall | Met | #111 and #159, tested on the test store with the development app |

### 3. Security

| No. | Requirement | Verdict | Proof |
|---|---|---|---|
| 3.1.1 | Valid TLS certificate | Met | `https://app.propohq.com`, 2026-12-24: valid certificate, plain http redirects to https |
| 3.1.2 | Expiring offline tokens | Met | `expiringOfflineAccessTokens: true` in `app/shopify.server.ts` |
| 3.1.3 | IP allowlist | Met | On since 2026-12-20. The live server's five outbound addresses are saved in it since 2026-12-25, seen on the settings page that day. That a request from another address is refused has not been tried |
| 3.2.1 | `read_all_orders` only if needed | Met | Needed for sales periods up to two years and "same period last year" (#353). Shopify approved it. The text for the form is in `PROTECTED_CUSTOMER_DATA_ANSWERS.md` |
| 3.2.2 | `write_payment_mandate` | Does not apply | Not requested |
| 3.2.3 | `write_checkout_extensions_apis` | Does not apply | Not requested |
| 3.2.4 | `read_advanced_dom_pixel_events` | Does not apply | Not requested |
| 3.2.5 | `read_checkout_extensions_chat` | Does not apply | Not requested |

The six scopes asked for are `read_products`, `read_inventory`, `write_inventory`, `read_orders`, `read_all_orders` and `read_locations`. Each one is used.

### 4. App Store listing

Judged on the texts and pictures ready to paste (#427). The form itself is empty until the owner fills it in.

| No. | Requirement | Verdict | Proof |
|---|---|---|---|
| 4.1.1 | Similar names in both places | Met | "ProPo" in the app settings, "ProPo Purchase Orders & Stock" on the listing (the owner's choice, 2026-12-25; the text is in #427) |
| 4.1.2 | Unique name | **Not checkable yet** | See above |
| 4.2.1 | Complete pricing | Met | Three plans, monthly and yearly, 14-day trial, equal to `app/billing/plans.ts`. What each plan includes still has to be pasted under Top features |
| 4.2.2 | No prices in images | Met | None in the icon or the four pictures taken |
| 4.2.3 | No prices elsewhere | Met | None outside the pricing section |
| 4.3.1 | Online Store needed or not | Does not apply | Nothing is added to the storefront |
| 4.3.2 | Only supported languages | Met | English only |
| 4.3.3 | No statistics or guarantees in the text | Met | #427 |
| 4.3.4 | No statistics or guarantees in images | Met | The pictures show only the app's screens with made-up products |
| 4.3.5 | Accurate tags | Met | Inventory optimization, and Inventory - Other |
| 4.3.6 | No reviews in images | Met | |
| 4.3.7 | No reviews in the text | Met | |
| 4.3.8 | Geographic limits stated | Does not apply | None |
| 4.4.1 | Clear subtitle | Met | One benefit, no keywords or figures |
| 4.4.2 | Clear app details | Met | 493 of 500 characters, in sentences |
| 4.4.3 | No Shopify marks in graphics | Met | None in the icon or the four pictures |
| 4.4.4 | Images show the app | Met | Four of six are ready at 1600 by 900, without browser or admin frame. Shopify asks for three to six |
| 4.4.5 | Every image different | Met | Forecast, steps behind a number, receiving, stock count |
| 4.5.1 | Sales channels in their category | Does not apply | Not a sales channel |
| 4.5.2 | Regular app if not a sales channel | Met | No sales channel configuration |
| 4.5.3 | Demo screencast | **Not met** | See above |
| 4.5.4 | Test credentials | Met | None are needed. The reviewer steps say so |
| 4.5.5 | Instructions that work without outside sign-in | Met | ProPo has no login of its own. The steps were followed on the test store, except choosing a plan, POS and uninstall |
| 4.5.6 | Emergency contact | **Not checkable yet** | See above |

### 5. Category requirements

None applies. ProPo has no storefront, payment, purchase option, product sourcing, checkout, sales channel, post-purchase, mobile app building, donation or blockchain feature.

## Needed to submit, outside the numbered list

| Item | State |
|---|---|
| Privacy policy and terms, public and linked from the app | Not published. Waits for the lawyer |
| Protected customer data form | Nine drafted answers. The owner answers them |
| Compliance webhooks | Declared and carried out. The live app refuses a wrongly signed one with 401 |
| Shopify's automated checks and `shopify app security check` | Run them on the released version |

## Repeat on the live app after the launch release

1. Install on the test store, uninstall, and install again (2.3.2 to 2.3.4).
2. Open it in an incognito window (1.1.1).
3. Choose, change and cancel a plan (1.2.2, 1.2.3).
4. Follow the reviewer steps from start to finish (2.1.1, 2.1.2).
