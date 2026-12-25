# Plan test on the test store

Choose, change, cancel and come back to a ProPo plan once, on `stocky-test-store`, the way a merchant does. It closes App Store requirements 1.2.2 and 1.2.3 and risks R-195 and R-207. Nobody has done any of it yet.

**Do not start without the owner's yes**, given for this test. The yes covers approving plans that cost $0.00 on the test store, and nothing else.

## Where to run it

On the live app at `app.propohq.com`, after the launch release, with the test store as the only store. Not on the computer:

- Only the live app has the Partner API settings, which tell it what a store pays for. The local copy asks another part of Shopify that answers differently after a downgrade or a cancellation.
- The first visit can be seen once. A plan chosen earlier from the local copy can stay on the store until its trial ends, and the live app then never shows a new store's first visit.

Before step 1:

1. The release contains `main` with #219 and #426, and #438 for step 14.
2. The live app has `SHOPIFY_PARTNER_ORG_ID`, `SHOPIFY_PARTNER_API_ACCESS_TOKEN`, `SHOPIFY_APP_GID` and `SHOPIFY_APP_HANDLE` set, and no `STOCKY_DEV_PLAN_OVERRIDE`. Check the names, never print the values.
3. The development preview is removed from the test store, and ProPo is not installed.
4. In the store's Settings, Billing shows no ProPo charge or subscription. Take a picture.

## The $0 check, before every approval

Shopify's documentation says that a development store of the same Partner organization can choose every plan at no charge, and that the subscription is then created with prices of $0. Check it each time, on Shopify's approval page, before pressing the button that approves:

1. The address starts with `https://admin.shopify.com/store/stocky-test-store/`.
2. The app is ProPo and the plan is the one just chosen.
3. The price **after the trial** is $0.00, not only the amount due today.
4. No other line, tax or usage charge is above $0.00.
5. The page does not ask for a card or another way to pay.

A normal price that is crossed out beside $0.00 is fine.

**Stop if any amount to pay is above $0.00, now or later ("then $79 every 30 days"), if a card is asked for, or if it is not clear.** Take a picture, leave the page without approving, and report it. Do not try another plan.

Take a picture of every approval page, also when it is right.

## Two possible starts

All three plans carry the mark "Free for partners and developers" since 2026-12-25 (the owner's yes; prices unchanged). Shopify describes it in two ways:

- **The store still chooses a plan, at $0.** Shopify's documentation says so, and so does a member of its App Pricing team ([9 July 2026](https://community.shopify.dev/t/app-pricing-update-more-plans-no-charge-plan-testing-and-expanded-app-events/35932)): the plans appear on the plan page at $0, choosing one creates a subscription at $0, and a store of the app's own Partner organization needs no mark at all. This is what to expect.
- **The store is not asked at all.** The box in the Partner Dashboard reads "Lets them test your app on development stores without subscribing".

**Seen on 2026-12-25 with the mark on: Shopify still asks (start A).** The testing thread opened the plan page from the development app on the test store and chose nothing ([comment](https://github.com/Vedang1998/Stocky/pull/434#issuecomment-8075389618)). Under "Select a plan" and "Free to test", all three plans show $0 with the normal price crossed out, "14 trial days" and the button "Test with this plan". The page opens on "Pay yearly", so click "Pay monthly" first for a monthly plan.

Step 1 checks it once more on the live app. Start B stays here in case Shopify changes this, or treats a new install differently.

### Start A: Shopify asks for a plan

Shopify's plan page lists Essentials, Growth and Pro, each with $0 to pay. Follow the steps below as they are written. The mark can stay on, during the test and afterwards.

### Start B: Shopify does not ask

Shopify's page offers nothing to choose, or sends the store straight back to ProPo. Then open Billing in ProPo. It reads the plan from Shopify on every visit, so it shows which of two cases this is.

**Billing names a plan.** Shopify made a subscription by itself. Write down the plan and the price, go on with step 5, and compare with that plan's limits. Steps 1 to 4 are NOT RUN.

**Billing says "This store does not have an active ProPo plan".** ProPo has no exception for development stores: without a subscription it treats them like any store that never chose a plan.

| Where | What ProPo shows |
|---|---|
| Opening ProPo | It sends the store to Shopify's plan page, at most once in two minutes. In between, Home opens |
| Home | The banner "An active ProPo plan is needed to make changes", and on the Plan card "No active plan. An active plan is needed to make changes." |
| Billing | "This store does not have an active ProPo plan. Choose a plan to get started", with the button "Choose plan" |
| Other pages | They open, and records can be read and exported. Forms are closed, and starting anything new is refused with "An active ProPo plan is required for this feature. You can choose a plan from Billing." |

A store in this state cannot use ProPo. That is a **FAILED** result and matters beyond this test, because reviewers and other Partners could end up in the same place. Take pictures, stop, and report it the same day.

### When the mark has to go off again

Only in the last case, no plan offered and no subscription. The owner says yes first, because it is a setting in the Partner Dashboard:

1. Take the mark off all three plans, and change nothing else there.
2. Uninstall ProPo from the test store, install it again and start with step 1. Shopify decides whether a plan is free when it is approved, so do this before any plan is approved.
3. Leave the mark off for Submit as well. Reviewers can choose any plan at no charge without it ([changelog, 9 July 2026](https://shopify.dev/changelog/posts/app-pricing-more-plans-no-charge-plan-testing-and-negative-and-fractional-app-events)), and step 2 of the reviewer instructions needs the plan page.
4. Put it back only after ProPo itself lets development stores in without a subscription. That is a change to billing code, with its own security reading.

If the plans show their normal prices instead of $0, the mark is not the reason: the stop rule above applies.

**Not covered by this test:** what a development store of another Partner sees. Shopify's own words on the page, "Regular pricing applies when the store goes live", are not tested either. The test store belongs to our own organization.

## Steps

The test store has two active locations that count and about 850 active variants.

### Choose

| # | Do | ProPo and Shopify should show |
|---|---|---|
| 1 | Install ProPo from its install link and approve the permissions | Shopify's plan page for ProPo, with Essentials, Growth and Pro at $0. No page asks for a store address. If no plan is offered, go to "Start B" above |
| 2 | Without choosing, open ProPo from the Apps menu within two minutes | Home, with "An active ProPo plan is needed to make changes". Purchase orders opens, and a new order cannot be created |
| 3 | On Home's Plan card, click "Manage billing", then "Choose plan". Choose Growth, monthly, and decline or leave on the approval page | No error page. "Plans & Billing" says "This store does not have an active ProPo plan" |
| 4 | Click "Choose plan", then "Pay monthly", then "Test with this plan" under Growth. Do the $0 check, then approve | ProPo opens in the admin. Home has no plan banner, and the Plan card says "Growth plan" |
| 5 | Open "Manage billing" | "Growth" with the badge "Free trial", "$0.00 every 30 days", "Free trial ends on" a date 14 days away, and Locations "2 of 5 in use" |
| 6 | Open the purchase order settings, and "View" on a row of a forecast | Approvals can be switched on (Growth). Smart Forecast is not offered (Pro) |

### Change

| # | Do | ProPo and Shopify should show |
|---|---|---|
| 7 | "Change plan", choose Pro, monthly, $0 check, approve. Open Home first, not Billing | "Pro plan" on Home. Billing: Pro, "$0.00 every 30 days", Locations "2 of 15 in use", the same trial end as in step 5 if both are done on one day. Smart Forecast is offered |
| 8 | "Change plan", choose Growth, yearly, $0 check, approve | Billing: Growth, "$0.00 every year" |
| 9 | "Change plan", choose Essentials, monthly, $0 check, approve | Billing: Essentials, Locations "2 of 1 in use" with "Over limit". Home: "This store is over its ProPo plan's limits" and "Over the Essentials plan: 2 active locations (1 included)". A new purchase order is refused, and existing ones still open |
| 10 | "Change plan", choose Growth, monthly, $0 check, approve | The over-limit banner is gone, and a new draft purchase order can be created. Delete the draft |
| 11 | In the store's Settings, Billing, look at the charges for ProPo | Every change is listed, and every amount is $0.00 |
| 12 | In the live app's log, look for `app_subscriptions/update` | Shopify's messages after steps 4 and 7 to 10 arrived and were answered with 200 |

On a development store, and during a trial, Shopify makes every change at once. For a paying store a move to a smaller plan waits for the end of the billing period. That cannot be seen here: **NOT RUN**, covered by unit tests only.

### Cancel

ProPo has no "Cancel plan" button today, because it belongs to the cancel offer, which is switched off. Shopify's pages do not say clearly whether a merchant can cancel without uninstalling, so step 13 finds out.

| # | Do | ProPo and Shopify should show |
|---|---|---|
| 13 | Look for a way to cancel on Shopify's plan page, then in Settings, Billing and Settings, Apps. Write down what is there, and use it if there is one | Either result is a finding, not a failure. If there is none, go to step 15 |
| 14 | Open Home, then "Manage billing" | If the plan runs on: "Free trial ends on" a date and "Ends on" the same date "and will not renew", and everything still works. If it stopped at once: "This store does not have an active ProPo plan", Home says "Your ProPo plan has ended", records open and changes are refused. It must agree with what Shopify's Billing page says |
| 15 | Uninstall ProPo in Settings, Apps | The live app's log shows `app/uninstalled` answered with 200. Shopify's Billing page shows no amount above $0.00 |

### Come back

| # | Do | ProPo and Shopify should show |
|---|---|---|
| 16 | Install ProPo again from the same link | Home, with no error and no question for a store address. If Shopify let the plan run on, Billing shows Growth with its end date. If not, Home says "Your ProPo plan has ended" |
| 17 | "Choose plan" or "Change plan", choose Growth, monthly, $0 check, approve | Billing: Growth, "$0.00 every 30 days", with no end date and at most 14 trial days. A trial that has already used days does not start again |
| 18 | Open a purchase order and a report from before | The earlier records are still there, and a new draft can be created |

Leave the store on Growth. The hosted stock test (`docs/phases/phase-5/HOSTED_STOCK_TEST.md`, #428) needs a plan.

## Result

Write PASSED, FAILED or NOT RUN with a picture for each step on issue 74. Judge each step as it is written here. Then update 1.2.2 and 1.2.3 in `APP_STORE_REQUIREMENTS_CHECK.md`, R-195 and R-207 in the risk register, and step 2 of the reviewer instructions if a screen reads differently.

Sources, read 2026-12-24 and 2026-12-25: [Shopify App Pricing](https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing) (testing, plan changes, cancellations, reinstall) and [free trials](https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing/subscription-billing/offer-free-trials).
