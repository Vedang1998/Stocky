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

## Steps

The test store has two active locations that count and about 850 active variants.

### Choose

| # | Do | ProPo and Shopify should show |
|---|---|---|
| 1 | Install ProPo from its install link and approve the permissions | Shopify's plan page for ProPo, with Essentials, Growth and Pro at $0. No page asks for a store address |
| 2 | Without choosing, open ProPo from the Apps menu within two minutes | Home, with "An active ProPo plan is needed to make changes". Purchase orders opens, and a new order cannot be created |
| 3 | On Home's Plan card, click "Manage billing", then "Choose plan". Choose Growth, monthly, and decline or leave on the approval page | No error page. "Plans & Billing" says "This store does not have an active ProPo plan" |
| 4 | Click "Choose plan", choose Growth, monthly. Do the $0 check, then approve | ProPo opens in the admin. Home has no plan banner, and the Plan card says "Growth plan" |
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

Sources, read 2026-12-24: [Shopify App Pricing](https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing) (testing, plan changes, cancellations, reinstall) and [free trials](https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing/subscription-billing/offer-free-trials).
