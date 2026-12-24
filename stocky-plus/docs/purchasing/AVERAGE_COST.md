# Average unit cost

Owner decision of 2026-12-18 (Q-005, `docs/DECISIONS.md`): ProPo keeps a
running average unit cost per variant, worked out the way Stocky did. Code:
`app/lib/purchasing/average-cost.ts` (arithmetic),
`app/services/purchasing/average-cost.server.ts` (recording),
`app/routes/app.average-costs.tsx` (page).

## What moves the average

Only receiving. When Shopify confirms a receipt line's units, the variant's
average becomes

```text
((average × stock) + (landed unit cost × units received)) / (stock + units received)
```

- **Stock** is the variant's available quantity across all locations just
  before the delivery. The receiving location's figure is the quantity after
  the change, less the change. That quantity is Shopify's own answer to the
  stock change when it gives one; Shopify usually leaves it out of a relative
  change, so the app then reads the location's available quantity live right
  after the change. The other locations come from the stored inventory facts,
  as does the receiving location if the live read fails (the receipt still
  settles; the app logs the failed read).
- **Landed unit cost** is the purchase-order line's net unit cost (after its
  discount) plus its share of the allocated charges, the same figure the
  purchase order shows, converted to shop currency with the order's frozen
  exchange rate. Tax is not part of it.
- Averages are stored to six decimal places, rounded half away from zero.

Reversing a receipt takes the same units back out at the landed cost recorded
when they arrived, so charges added to the order afterwards do not change it.
When nothing moved the variant's average since that receipt, the reversal
puts back the average from before it instead (`RESTORED`), so a delivery
received by mistake leaves no trace, even one that set the first average or
reset it after negative stock. Stocky's "stock would go below zero" and "no
stock left" cases still keep the average as it is.

Stocktakes, adjustments, transfers and sales never move the average.

## Stocky's exceptions, and what ProPo adds

| Situation | Result | Recorded as |
|---|---|---|
| Stock was below zero when the delivery arrived | Average = the delivery's landed cost | `NEGATIVE_STOCK_RESET` (Stocky) |
| Taking units out would leave stock below zero | Average unchanged | `KEPT_STOCK_WOULD_BE_NEGATIVE` (Stocky) |
| Taking units out leaves no stock | Average unchanged (nothing to divide by) | `KEPT_NO_STOCK_LEFT` |
| Taking units out would make the average negative | Average unchanged | `KEPT_COST_WOULD_BE_NEGATIVE` |
| Imported from a Stocky export, for a variant with no average yet | Stocky's average cost becomes the starting average | `OPENING` (source `stocky_import`) |
| No average yet, and Shopify has a cost per item above zero in shop currency | That cost becomes the starting average, then the delivery is weighed with it | `OPENING` (source `shopify_cost`), then `WEIGHTED` |
| No average yet and no usable cost per item | Average = the delivery's landed cost | `FIRST_COST` |
| Units taken out of a variant with no average | Nothing recorded | — |
| The shop's currency is not synced yet, or the order is in another currency with no exchange rate | Nothing recorded for those lines; the receipt's history entry counts them as `averageCostSkippedLines` | — |
| A line's landed cost is below zero (an allocated discount larger than the line) | Nothing recorded for that line; counted in `averageCostSkippedLines` | — |
| A reversal of the receipt that last moved the average | The average from before that receipt; none if it had none | `RESTORED` |

A free line (unit cost 0) counts as a real cost of 0, as on purchase orders.

## Records

- `VariantAverageCost`: one row per variant, its current average, currency and
  the event that set it. A receipt locks the rows of its variants (creating
  empty ones first) in variant order, so receipts that share variants queue.
- `AverageCostEvent`: one row per change, written once. A database trigger
  refuses every UPDATE and the app role has no DELETE. Each receipt line moves
  the average once: the settling transaction claims the receipt first, and
  (shop, receipt line, kind) is unique.

- The average cost step runs inside the transaction that settles the
  receipt and must never fail it: unusable lines are left out and counted,
  the events go in one statement, and the settle transaction allows 60
  seconds so a receipt of 1,000 lines fits. A Shopify starting cost is
  recorded only together with a delivery weighed against it.

Receipts posted before this feature existed move no average.

## Page

Purchase orders → Average costs lists every variant with an average, the most
recently received first, 50 a page. A variant's page shows each change: when,
what (linked to the purchase order), units, landed unit cost, stock before,
average before and after, and the rule that applied.

## Sending averages to Shopify

Off by default (Q-005). Code: `app/services/purchasing/average-cost-sync.server.ts`.

- Available only where `FEATURE_COST_SYNC` is on. Turning it on outside local
  development is the owner's call. Without it the page shows nothing about
  Shopify and nothing is sent.
- The shop then switches it on itself on the Average costs page
  (`ReplenishmentSettings.syncAverageCostToShopify`). The page says that
  sending overwrites Shopify's cost per item and cannot be undone. Switching
  it on, or sending now, needs an active plan; switching it off never does.
- A receipt or reversal that moves an average marks the variant pending. A
  starting average from the Stocky import does not: Shopify's cost stays as it
  is until a delivery moves the average.
  Right after it settles, its variants are sent with `inventoryItemUpdate`
  (cost rounded to the cent, or to a whole amount in a currency without cents, `write_inventory` scope), one request each,
  within ten seconds.
- A send that works stores the cost sent and when, and clears the mark. One
  that fails keeps the mark and stores Shopify's reason. A failed send never
  fails the receipt. The page shows how many are waiting and how many failed,
  and "Send waiting costs now" sends up to 50 at a time.
- An average in another currency than the shop's is not sent.
- A send only clears the mark if the average is still the one it read. When
  a receipt moved the average while an older figure was on its way, the row
  stores the older figure as what Shopify holds and stays marked, so the
  current average is sent next.
- A reversal back to "no average yet" clears the mark and sends nothing;
  Shopify keeps the cost it last received.

## Not yet built

- Starting averages from a CSV (the Stocky export is covered by the
  [Stocky import](STOCKY_IMPORT.md)).
- Average cost in reports and exports.

## Deploy

Migration `20261218200000_average_cost` adds both tables and the switch column. After it, run
`npm run tenant:enforcement:apply` and `npm run sync:roles:provision` before
serving, so the new tables get tenant RLS and runtime grants.
