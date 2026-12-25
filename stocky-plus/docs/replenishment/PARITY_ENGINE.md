# Replenishment: Stocky Parity engine

The engine, stock health and planning inputs. The screens that use them are
described in [WORKSHEET.md](WORKSHEET.md).

Source of the formulas: [PRD §3.4](../product/02_FULL_STOCKY_PARITY_PRD.md).
Code: `app/lib/replenishment/`.

## What a suggestion is

One pure function, `computeSuggestion`, turns a method, a sales window and
one variant's numbers into a quantity, the steps that produced it and any
warnings. It does no I/O and has no clock, so the same inputs always give the
same answer.

| Method                        | Need before rounding up                                       |
| ----------------------------- | ------------------------------------------------------------- |
| Last X days                   | `net units ÷ sample days × suggest days − stock`              |
| Custom range                  | same, over the chosen dates                                   |
| Same period last year         | `last year's net units for the window − stock` (not rescaled) |
| Fill shelves                  | `shelf limit − stock`                                         |
| Fill shelves if below minimum | `shelf limit − stock`, only when `stock < minimum`            |
| Target stock level            | `target − stock`                                              |

`stock` is available plus incoming. The suggestion is the need rounded up to a
whole unit, never below zero.

Arithmetic is exact (integer fractions) until the final round-up, so
`1 ÷ 3 × 3` is 1 and not 0.9999. Displayed velocities and forecasts are
rounded for reading only.

### Sales windows

- **Last X days** is the X complete days ending yesterday in the shop's
  timezone. Today is left out because a part day understates the daily rate.
- **Custom range** is inclusive at both ends and cannot end in the future.
- **Same period last year** starts one year before today and runs for the
  suggest period. 29 February maps to 28 February.

### When there is no suggestion

The engine returns no quantity, with the reason, when:

- Shopify isn't tracking the variant's inventory;
- available stock is unknown;
- a sales method has no stored order history for its window. Missing history
  is never treated as zero sales;
- a stock-level method is missing its shelf limit or minimum.

Partly covered history, unknown incoming stock (counted as 0), negative
available stock, more returns than sales, and untrusted unit records each
produce a quantity with a warning.

### Supplier minimum order and pack size

Off unless the merchant turns them on for a run. When on, the minimum order
quantity applies first and pack rounding second. The unrounded parity quantity
is always kept and shown beside the adjusted one. A zero suggestion is never
raised to a minimum order.

## Stock health

`computeStockHealth` gives days of stock, the expected sell-out date, the
reorder point and whether a variant is low.

- Days of stock = `available ÷ units per day`. No sales means no sell-out date.
- Reorder point = the merchant's manual value when set, otherwise
  `units per day × lead time + safety stock`, rounded up. Safety stock is zero
  unless set. Without a lead time there is no automatic reorder point.
- Low when `available + incoming` is at or below a reorder point above zero,
  or below the variant's minimum.
- Lead time comes from the first of: the variant's rule, the supplier's value
  for that variant, the supplier's default, the shop default.

## Planning inputs

Two tenant-owned tables, both under row-level security:

- `ReplenishmentSettings`: one row per shop with the method, periods, incoming
  source, default lead time and rounding switches a new worksheet opens with.
  A shop with no row gets last 30 days, suggest 30 days, open ProPo purchase
  orders as incoming stock, no lead time, rounding off. Another setting saved
  first creates the row with the same incoming source.
- `ReplenishmentVariantRule`: minimum, shelf limit, manual reorder point,
  safety stock and lead time for one variant in one stock scope. The scope is
  either the whole shop or one location. Quantities never carry from one scope
  to another. Lead time alone falls back from a location to the shop.

Database checks mirror the form limits, so a bad value cannot be stored by any
code path.

## Decisions made here that the owner should confirm

These were open in `OPEN_QUESTIONS.md` or unspecified in the PRD. Each is
isolated so changing it is a small edit.

1. **Incoming stock (Q-004).** The merchant chooses one source per run:
   open purchase orders in this app (default), Shopify's incoming quantity, or
   none. The default was Shopify's until 25 December 2026: orders made in ProPo
   or imported from Stocky are not in that figure, so a forecast suggested
   ordering them again. The two sources are never added together, because an
   order imported from Stocky can be in both: Stocky wrote its ordered purchase
   orders to Shopify's incoming, and Shopify tells shops that leave Stocky to
   enter what is still to come again in Shopify. The worksheet names the source
   it counted and, beside it, the units on their way that it did not count: the
   other source, and ProPo transfers, which no source holds.
2. **Whose sales one location counts (Q-014).** All locations together counts
   every sale. For one location the merchant chooses: only sales made at that
   location (the start), those and sales without a store location, or the whole
   store's. A sale belongs to the order's `retailLocation`, where an in-person
   order was made; returns follow the order. Online orders have none, nor do
   draft orders marked as paid in the admin. Where an order was shipped from is
   not stored, so it plays no part. Units left out are always named: on the
   forecast in total, in "Why this number?" for the variant. A run without the
   choice, made before it existed, counted the whole store. A shop with one
   active location counts every sale. ABC/U classes, Smart Forecast and the
   sales reports stay shop-wide.
3. **Last X days excludes today.**
4. **Reorder point and low-stock rule** as written above. Shopify's help page
   for Stocky's low-stock report could not be retrieved, so this follows the
   PRD wording and standard practice rather than a confirmed Stocky formula.
5. **No history means no suggestion**, not zero.

Net units sold (returns, cancellations, test orders, gift cards) are defined
and computed by the reporting module in `app/lib/analytics/`. This engine
takes that number as an input and does not recount it.

## Not done yet

- A low-stock screen of its own. The worksheet has a low or out of stock
  filter.
- Smart Forecast. Nothing here calls a model or changes parity results.
- End-to-end run on the development store.
