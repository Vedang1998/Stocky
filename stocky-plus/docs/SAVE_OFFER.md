# Save offer

What a store that is about to cancel is offered to stay, and how the credits are paid. Owner decisions: 2026-12-18 (amounts, limit per store) and 2026-12-23 (an automatic app credit, no manual review; the 25% offer also covers 3 monthly bills).

Off by default: `FEATURE_SAVE_OFFER`.

## The offer

| Time | Store gets | On |
|---|---|---|
| First | 50% back | its next 3 monthly bills |
| Second | 25% back | its next 3 monthly bills |
| Third and later | nothing | |

- It is shown on **Plans & Billing > Cancel plan**, above the **Cancel plan** button on the same page. Declining takes no extra step. Uninstalling, and changing the plan on Shopify's own page, are not touched.
- The count is per `myshopify.com` address. It survives an uninstall, a reinstall and the erasure of the store's data.
- No offer on a free trial, a yearly plan, a plan that is already ending, or a plan without a readable flat price: there is no monthly bill to give part of back.

## Why credits follow bills

Shopify App Pricing has no API that lets an app discount a plan. An app credit (`appCreditCreate`, Partner API) is the only automatic way. Each credit is sent after the bill it belongs to, never up front, so that a store only gets back part of what it was billed.

This also decides the abuse cases. Nothing is paid for accepting, so a store that accepts and cancels gets nothing.

| Case | What happens |
|---|---|
| The same offer claimed twice, or by many requests at once | One row per store and offer, and one running offer per store: unique indexes in the database. The other requests find the offer already accepted. |
| Accept, then cancel, or move to yearly billing | No further credits, and a refused one is not tried again. The bill paid before accepting is never credited. |
| Cancel, come back, cancel again | A running offer continues with the bills it has left. The next offer comes only after it has ended: all bills covered, or 150 days after acceptance. |
| Switching plans, which starts a new bill at once | Bills less than 28 days apart count as one. |
| Accept, then move to a dearer plan the same day | The first credit is part of the dearer plan's price, sent at once. The store pays that plan for the whole cycle, because a move back down waits until the cycle ends, so the loss is small. |
| Uninstall, erasure, reinstall | The erasure ends the offer and keeps the record that it was taken. |
| Two workers | An offer is leased to one worker (`FOR UPDATE SKIP LOCKED`), and one credit row per bill is committed before Shopify is asked. |
| Shopify refuses the credit, or turns the request away (no permission, too many requests, an invalid query) | Tried again once a day, 25 times at most, each time after looking the last one up in the app's events. |
| Shopify's answer is lost | `appCreditCreate` has no idempotency key. A day later the credit is looked up in the app's events, by the reference in its description. It is sent again only if Shopify shows no such credit, and only once. Only a timeout, a server error or an answer that explains nothing counts as lost. |
| Shopify's events cannot be read | Nothing is sent; checked again an hour later. |

One gap is accepted: ProPo cannot see whether a bill was paid, so a store that never pays this month's bill can still get the credit for it. Shopify freezes a store whose bill stays unpaid, so this should not repeat.

The most one store can ever get is 3 credits of 50% and 3 of 25%.

A credit that is given up is logged as an error (`[save offer] credit … is given up`), with its row kept as `ABANDONED`. The store then got less than it was promised, so that log line needs an alert.

## Cancelling

**Cancel plan** calls `appSubscriptionCancel` with `deferCancellation: true`: the plan runs to the end of the period already paid and does not renew. The plan is read from Shopify again afterwards, so an answer lost on the way does not leave the merchant guessing.

ProPo cannot read a staff member's Shopify permissions, so anyone who can open ProPo in the admin can press **Cancel plan**. It takes effect at the end of the period and can be undone until then by choosing a plan again.

## What is stored

`SaveOffer`: store address, which offer, the terms, the date accepted, the date it ended, and Shopify's number for the store. `SaveOfferCredit`: one row per bill, with amount and status.

Both tables belong to the control plane, like `PrivacyRequest`: they outlive the store, so they cannot sit behind its tenant policy. The Billing pages reach them only through `app/billing/save-offer.server.ts`, where every statement names the address of the authenticated store.

When the store is erased, the credits and Shopify's store number are deleted. The store address, which offer it was and the dates stay, because without them every reinstall would start again at 50%. Whether that may be kept, and for how long, is a question for counsel (`app-store/PRIVACY_POLICY_DRAFT.md`). Do not turn the flag on before it is answered and the policy says so.

## Turning it on

1. Counsel's answer on the stored record is in the published privacy policy.
2. The owner gives the Partner API client the **View financials** permission, next to **Manage apps** (Partner Dashboard > Settings > Partner API clients). Without it the credit and the cancellation are refused.
3. The worker service gets the same three `SHOPIFY_PARTNER_*` / `SHOPIFY_APP_GID` values as the web service.
4. `FEATURE_SAVE_OFFER=true` on both services. On the web service alone, stores accept offers and no credit is sent.

Turning it off again stops all credits, the ones already promised too. Bills that pass meanwhile are not made up for later.

Outside production every credit is a Shopify test credit.

## Not yet confirmed on Shopify

No credit has been created and no plan cancelled through these calls. To check on the first run with the permission, on the test store:

- the store's number is the same in `gid://partners/Shop/…` and `gid://shopify/Shop/…`, and the app's likewise;
- a credit's events carry the description it was created with. If they do not, a credit of the same amount since the attempt is taken for it, so nothing is paid twice;
- how a cancellation during a free trial is reported;
- how large a credit may be. Shopify's current page, [Award app credits](https://shopify.dev/docs/apps/launch/billing/award-app-credits), limits all credits together to the pending payouts in the Partner account. The rule this was built on, that a credit cannot be larger than what the store paid in the last 30 days, is not on the current pages. If the payout rule is the whole rule, a credit can go out before its bill is paid, and with few paying stores one can be refused right after a payout. It is then tried again daily, for 25 days.
