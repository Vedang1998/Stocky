# Purchasing ledger

How suppliers and purchase orders are stored, priced and moved through their
lifecycle. Code lives in `app/lib/purchasing` (pure rules and arithmetic) and
`app/services/purchasing` (database commands and read models). Routes call the
services; they do not write purchasing tables themselves.

Stock reaches Shopify only through the inventory operation ledger
(`docs/phases/phase-5/INVENTORY_WRITE_LEDGER.md`), behind the receipt-write
kill switch `FEATURE_RECEIPT_WRITES`, which is off by default.

## Records

| Record | Purpose |
| --- | --- |
| `Supplier` | Profile, default terms (currency, payment and shipping terms, tax rate, lead time), `ACTIVE` or `ARCHIVED`. One active supplier per name in a shop, whatever the case: the app checks first, and the partial unique index `Supplier_shopId_active_name_key` (migration `20261218220000_supplier_active_name_unique`) refuses a duplicate that two requests at once would otherwise both create. |
| `SupplierSkuMapping` | One supplier's terms for one variant: supplier SKU, cost, minimum order quantity, pack size, order unit, lead-time override, preferred flag. Unique per shop, supplier and variant. |
| `VolumePriceTier` | Quantity-break cost for a supplier and variant. Ranges for the same supplier and variant never overlap. |
| `PurchaseOrder` | Header, lifecycle status, `version`, per-shop number. |
| `POLineItem` | Ordered, received and cancelled quantities, unit cost, discount and tax percent, and a snapshot of the product (titles, SKU, barcode, weight, retail price) taken when the line is added. |
| `PurchaseOrderCharge` | Header charge: shipping, duty, fee, discount or other, with an `allocate` flag. |
| `PurchaseOrderReceipt` | One delivery received against a purchase order: number within the order, destination, who received it, status, and the inventory operations that carried it and its reversal. |
| `PurchaseOrderReceiptLine` | Per purchase-order line on that delivery: accepted and rejected units, the units Shopify confirmed (`postedQty`), and the units reversed. |
| `PurchasingEvent` | Append-only history, keyed by subject id with no foreign key, so the history of a deleted draft survives. |

Product snapshots mean a purchase order stays readable after the product is
renamed or deleted in Shopify.

## Creating a purchase order

`createPurchaseOrderDraft` is the only creation path. A purchase order typed in
by hand, one built from replenishment suggestions and a duplicate all go
through the same pricing and allocation code.

- **Number.** `PO-<sequence>`, per shop, starting at `PO-1001`. The sequence is
  the highest existing one plus one; a unique index rejects a collision and the
  whole transaction is retried. A deleted draft's number can be issued again,
  because a draft has never been sent to a supplier.
- **Creation key.** A caller that may retry (replenishment, imports) passes a
  `creationKey`. The same key in the same shop returns the purchase order that
  already exists instead of creating a second one.
- **Destination.** Must be an active location of the shop.
- **Supplier.** Must be active. Payment terms, shipping terms and the default
  tax rate are copied onto the order, and the expected date defaults to today
  (in the shop's time zone) plus the supplier's default lead time.

### Unit cost

When no cost is entered for a line, the first of these that applies is used:

1. the volume tier whose range contains the line quantity;
2. the supplier's cost for the variant;
3. the unit cost recorded in Shopify, converted with the order's exchange rate
   when the currencies differ.

Steps 1 and 2 apply only while the order is in the supplier's currency. If
nothing applies the line is added at zero and reported to the caller as
missing a cost; it is never guessed. A cost typed by the merchant is marked as
a manual override and is not re-priced when the quantity changes. A typed cost
equal to the automatic one is not an override, except a 0 typed on a line with
no cost: that records a free item as a manual cost of zero. On the order page
a line with no cost shows "No cost" in the margin column; a manual cost of
zero is a real cost: the margin uses the landed unit cost, so it is 100% with
no freight or duties spread onto the line, lower with them, and a dash when the
product has no retail price. A supplier cost or price tier of
0 reads as no cost until the merchant types 0 on the line. Once stock has been
received on a line its cost is fixed: changing the quantity keeps the cost,
even across a supplier price tier, as adding more of the product does. Minimum
order quantity and pack size are shown to the buyer but never applied
automatically.

## Arithmetic

All money is `Decimal`; nothing passes through floating point.

- Effective quantity = ordered − cancelled.
- Line gross = unit cost × effective quantity, rounded to cents half away from
  zero.
- Line net = unit cost × effective quantity × (1 − discount %), rounded to
  cents.
- Line tax = line net × tax %, rounded to cents. Tax is part of the order
  total and is not part of landed cost.
- Charges total = sum of charges, with `DISCOUNT` charges negative.
- Order total = sum of line net + sum of line tax + charges total.

### Landed cost

Charges flagged `allocate` are spread across lines by the order's method:
cost (line net), quantity, weight or volume. The spread is done in whole cents
with the largest-remainder rule, ties going to the earlier line, so line
shares always add up to the charge total exactly. If every line has a zero
basis for the chosen method (for example no weights), quantity is used
instead and the result records which method was actually applied.

Each line stores its share (`allocatedChargesTotal`) and the per-unit figure
(`allocatedLandedCost`, four decimal places), and they are recalculated in the
same transaction as any change to lines or charges. Landed unit cost = net
unit cost + per-unit share.

Purchase orders created before charge rows existed carry `freightCost` and
`customsCost` on the header. They are read as a shipping and a duty charge
until the order's charges are edited, at which point they are converted to
rows and the columns are cleared.

## Lifecycle

```
DRAFT → SENT → ORDERED → PARTIAL → RECEIVED → CLOSED
   └──────┴────────┴──→ CANCELLED
```

| Action | Allowed from | Effect |
| --- | --- | --- |
| Mark sent | Draft, Sent, Ordered, Partial | Draft becomes Sent; otherwise a re-send that keeps the status. Records the version sent. |
| Mark ordered | Draft, Sent | Ordered. |
| Cancel | Draft, Sent, Ordered, with nothing received | Cancelled. |
| Close | Partial, Received | Closed; the unreceived remainder stops counting as incoming. |
| Archive / unarchive | Received, Closed, Cancelled | Hides the order; an archived order is read-only. |
| Delete | Draft | Removes the order and its lines; history is kept. |

Only receipt postings move an order to Partial or Received. A cancelled order
cannot be reopened, and an order with received stock cannot be cancelled.
While a receipt or reversal is waiting for Shopify, the order cannot be
cancelled, closed or archived, and no line can be reduced or part-cancelled.

Editing rules:

- Destination, currency, exchange rate and charges are fixed once any stock is
  received.
- Lines can be added or changed until the order is received in full. A line's
  quantity cannot go below what is already received or cancelled, and its cost,
  discount and tax are fixed once stock is received against it.
- Lines are removed only from drafts. Later, the remainder is cancelled so the
  line and its history stay.
- A sent or ordered order needs at least one line with quantity to order.

### Approvals

Off by default. Under Purchase orders → Settings a shop can require approval
before an order is sent or marked as ordered, for every order or only for
orders whose total is at or above a minimum in shop currency. With a minimum,
an order in another currency always needs approval: the exchange rate is typed
by whoever makes the order, so it does not decide who looks at it. Turning
approvals on needs a plan with `workflow.approvals` (Growth and up); changing
the minimum later or turning them off is always allowed.

| Rule | Detail |
| --- | --- |
| Who approves | A signed-in staff member who is not behind what is being approved (`orderAuthors`, read from the order's history). On a draft: neither its creator nor anyone who changed it since it was last approved. On an order raised after it was sent or ordered: nobody who raised it since the approval was asked for; earlier changes and changes that did not raise the spend do not count, unless the order was already waiting for an approval when it was raised: then its creator and everyone who raised it count. A draft with no recorded creator cannot be approved; duplicate it. Shopify staff IDs only: ProPo has no roles yet. |
| What is approved | The order's current `version` (`approvedVersion`, `approvedAt`, `approvedByUserId`). |
| Changing a draft | Any change that increments `version`, or a higher exchange rate, needs approving again. |
| Changing a sent or ordered order | A change that raises a line's open quantity or cost, the total or the exchange rate, adds a line, or changes the currency needs approval if the new total is covered by the setting. Bringing cancelled units back counts. Any other change, such as cancelling units or moving a date, carries the approval to the new version. |
| What waits | Mark sent and Mark ordered on a Draft or Sent order (`transitionPurchaseOrder`); for an order raised after it was placed also receiving (`receivingBlockedReason`) and sending the update. `PurchaseOrder.approvalRequired` holds that state: it is set by the raise and cleared by the approval, whatever the total becomes in between. |
| Orders already placed | An order placed before approvals were turned on, or under the minimum, is received as before until its spend is raised. |
| History | `purchase_order.approved` with the version. Each change of the setting is an `approvals.changed` event (subject `SETTINGS` / `purchase_order_approvals`) with the staff ID and the old and new values; the settings page shows the last one. |

Until an order is marked as ordered, its page shows "Needs approval" or
"Approved"; after that, only "Needs approval" while a raise waits. Until the
current version is approved it hides Mark sent, Mark ordered and the link that emails
the supplier. The PDF stays available for whoever checks the order.

If everyone who could approve a draft has changed it, duplicate it (the copy's
only author is whoever duplicated it). If everyone has raised an order that is
already placed, approvals have to be turned off to receive it. Both are
recorded.

## Receiving

`app/services/purchasing/receiving.server.ts`. A line's `receivedQty` changes
only here, and only by what Shopify confirmed.

`postPurchaseOrderReceipt(db, admin, actor, input)` receives one delivery
against a Sent, Ordered or Partial order that is not archived:

1. The receipt and its lines are recorded as `PENDING` under the purchase
   order's row lock. Each line carries accepted units (to be stocked) and
   rejected units (recorded, never stocked, still owed by the supplier).
2. The accepted units are recorded in the inventory ledger as one `RECEIPT`
   operation (`po-receipt:<receiptId>`, reason `received`, quantity
   `available`, at the order's destination) and sent to Shopify. Lines for the
   same inventory item go as one change.
3. When the ledger operation finishes, the lines Shopify applied are counted:
   `postedQty` on the receipt line, `receivedQty` on the order line, and the
   order moves to Partial or Received. Lines Shopify refused are not counted
   and keep Shopify's message.

| Receipt status | Meaning |
| --- | --- |
| `PENDING` | Recorded; Shopify has not confirmed. Nothing is counted. Finish it with `resumePurchaseOrderReceipt`. |
| `POSTED` | Every accepted unit is in Shopify and counted. |
| `PARTIALLY_POSTED` | Some lines are in Shopify and counted; the refused lines can be received again on a new receipt. |
| `FAILED` | Nothing reached Shopify and nothing is counted. |
| `REVERSING` | A reversal is recorded; Shopify has not confirmed. The receipt still counts. |
| `REVERSED` | Every posted unit is back out of stock and off the order. |
| `PARTIALLY_REVERSED` | Shopify would not take some lines back; those still count. |
| `REVERSAL_FAILED` | Nothing was taken back; the receipt still counts. |

Rules:

- **Idempotency.** The screen picks an `idempotencyKey` per submission. The
  same key with the same quantities returns the receipt already recorded;
  with different quantities it is refused.
- **Open quantity.** A line accepts at most ordered − cancelled − received,
  less what unconfirmed receipts already hold, unless the receiver confirms
  the extra units (`allowOverReceipt`). Over-received units are counted on the
  line; the ordered quantity and the order total do not change.
- **Switched off.** With the kill switch off nothing is recorded and the
  caller is told so. A receipt that was already pending stays pending.
- **Destination.** Stock is put away at the order's location, which must
  still be active in Shopify.
- **Stocked at the destination.** Before a new delivery is recorded,
  Shopify's live `available` is read for the accepted lines' items at the
  order's location. An item Shopify does not stock there stops the whole
  delivery with a message on that line: Shopify would take the units but keep
  them off the available count, so they could be neither sold nor moved. If
  the quantities cannot be read, nothing is received. A line with only
  rejected units is not checked, and neither is a delivery that is already
  recorded (a repeat of the same submission, a resume, a reversal).
- **Reversal.** `reversePurchaseOrderReceipt` records the ledger's reversal of
  the receipt's operation, once. The order reopens to Partial, Ordered or Sent
  as its quantities imply. Receipts on closed or cancelled orders are not
  reversed.
- **Lead time.** When an order becomes fully received, the days since it was
  ordered (or sent) are stored for the supplier and its 90-day average is
  refreshed; a reversal that reopens the order removes them.

`getReceivingWorksheet` gives a receiving screen each line's open, pending and
rejected quantities; `listPurchaseOrderReceipts` lists an order's receipts.

Settling a receipt or its reversal also moves the variants' average unit
costs in the same transaction; see `AVERAGE_COST.md`.

Not covered yet: receipt sessions that are saved and resumed across scans, and resolving a barcode that is not on the
order. Stock marked received before the receipt tables existed has no receipt
and cannot be reversed here. There is no background job that finishes pending
receipts; they are finished when someone retries them.

### Versions and concurrent edits

Every command names the `version` it was looking at. If the order has moved on,
the command is rejected with a message asking the user to reload, and nothing
is written. `version` goes up whenever something printed on the supplier
document changes (lines, charges, dates, terms, addresses, notes to supplier).
Internal notes, references, invoice and payment dates, the exchange rate, a
line's note and receipts do not change it. The details form and the line
editor post back a token of the ones they showed (`shownInternal`,
`shownNote`), and a save from an older copy is
rejected in the same way. A receipt takes the order's row lock instead of
naming a version. `sentVersion` records what the
supplier last received.

Changes to a supplier (profile, archive, restore, delete, its products and
price tiers) and every new or duplicated purchase order take the supplier's
row lock (`lockSupplier`) first. Nothing that holds it goes on to lock an
existing purchase order; keep it that way, because a receipt takes the locks
in the other order (the order's, then the supplier's when it records the lead
time). Two supplier changes at once run one after the other, so the second gets a plain answer: a
supplier deleted while an order was being created is "not found" for the
order, an order created first stops the delete, and a price tier added while
its product is removed is refused instead of being left behind. A change that
waits longer than its transaction may run, for instance behind a large price
list import, saves nothing and asks the merchant to try again.

## Documents and exports

`app/services/purchasing/documents.server.ts` renders every document from the
order's view model (`getPurchaseOrderView`), so a document shows the same exact
amounts as the order page.

| Route | Document |
| --- | --- |
| `/app/purchase-orders/:id/pdf` | The purchase order for the supplier: lines with supplier SKU, quantity (ordered less cancelled), unit cost, discount, tax and amount; charges; total; terms, dates, ship-to and bill-to; notes to supplier. Named `<PO number>-v<version>.pdf`. |
| `/app/purchase-orders/:id/receiver` | The receiving sheet: ordered, received and still-expected units per line, barcode or SKU, retail price and a box to write the count. No costs. |
| `/app/purchase-orders/:id/csv` | The order's lines with every amount as an exact decimal. |
| `/app/purchase-orders/export?view=&q=` | The orders of a list view and search, newest first, at most 5,000, read 250 at a time. |
| `/app/suppliers/export` | Every supplier, active and archived, with their details and terms. |
| `/app/suppliers/export?file=products&supplier=` | The products of one supplier, or of all, in the columns the catalog import reads. Price tiers are not in it. |

The two supplier files (`app/services/purchasing/supplier-export.server.ts`)
hold at most 50,000 rows; a cut file sets `X-Report-Truncated`, and the page
says so. Like every download they need no plan.

Lines can be imported into an order whose lines are editable from a CSV file
(`app/services/purchasing/line-import.server.ts`, intent `importLines`): a
Quantity column and a Variant ID, Barcode or SKU column (looked up in that
order, exact match, live variants of this shop only), with an optional Unit
cost. A column named only "Variant" counts as the ID when the file has no SKU
or Barcode column, or when most of its filled cells are Shopify variant IDs;
a cell that is not one is then named as a mistake. The file is at most 1 MB and 1,000 rows, saved as UTF-8,
with columns separated by commas, semicolons or tabs (its header line decides).
Costs use a decimal point or a decimal comma. `1,234` is refused, since it can
mean 1.234 or 1234; so is `1.234` in a file with semicolons or with a decimal
comma in another cost. The supplier price list and purchase orders imports
read files the same way. All three refuse what a spreadsheet can spoil without
showing it: a row with more values than headings (an unquoted `3,50`), two
columns for one meaning with different values, a cost whose Currency column is
not the order's or supplier's, codes in one row that belong to different
products, a stray quote mark that runs rows together, and stored text such as
`1E+05` or `#N/A`. A file without a Cost column but with another price column
is imported, and the result says that the price was not read. Every row is
checked first;
if any row is malformed, unknown or matches several products, nothing is added
and the first ten problems are listed by row. Rows go through
`addPurchaseOrderLines` at the version the page showed, so a product already
on the order has its quantity raised. The lines CSV export can be imported;
its discount, tax and note columns are not read, and the result names the ones
that had something in them. The imports take off the apostrophe that our
exports put before text such as `-ABC`. The catalog import refuses a file whose
Supplier column names more than one supplier.

"Email to supplier" on the order page opens the merchant's own mail app with
the order summarised (lines are cut short to keep the link under 1,800
characters of body) and asks them to attach the PDF. The app sends nothing;
"Mark as sent" records that it went and which version.

The PDFs use the built-in Helvetica font, which prints Latin-1 text only.
Product names in other scripts need an embedded Unicode font, not added yet.

Both PDFs are laid out for the standard paper of the country of the location
the order is for, by the rule of the transfer papers
(`app/lib/pdf/paper-size.ts`): US Letter in the United States, Canada, Mexico,
the Philippines and ten more countries of the Americas, A4 everywhere else,
and US Letter as before when the location has no country or is no longer a
location of the shop. The supplier's copy follows the same location, so the
shop prints both on the paper it has.

An order of more than 250 printed lines (lines with units still ordered)
prints both PDFs in parts of 250 lines, one request per part
(`/pdf?part=2`), and the order page offers a link for each part. Every part
of the supplier PDF carries the supplier, the addresses and the terms; the
totals, charges and notes are on the last part, and the earlier parts say so.
Files are named with the part (`PO-1001-v2-part-2-of-3.pdf`), and the email
draft tells the supplier how many parts are attached. The reason is server
time: the PDF library holds the event loop while it lays out pages, and a
1,000-line order in one request took 17 seconds for the supplier PDF and 24
for the receiving sheet, during which the server answered little else. One
part of 250 lines takes 2.4 and 3.0 seconds. The part arithmetic is shared
with the transfer papers (`app/lib/pdf/parts.ts`).

Both PDF routes count against the shop's allowance of 12 printed documents a
minute, shared with the transfer papers and the count sheet
(`app/lib/pdf/paper-rate-limit.server.ts`). A request over it is answered
with 429 and `Retry-After` before the order is read. These two routes are
the only places a purchase-order PDF is laid out.

The warehouse page (`/app/warehouse`) lists Sent, Ordered and Partial orders
that are not archived, filtered by destination and search, each linked to its
receiving page.

## Figures for other modules

`app/services/purchasing/planning.server.ts`:

- `getIncomingQuantities(db, { variantGids?, locationGid? })` returns units on
  order and not yet received per variant: the remainder
  (ordered − received − cancelled, never below zero) of every line on Sent,
  Ordered and Partial orders that are not archived.
- `getSupplierTerms(db, { variantGids })` returns each variant's terms from
  active suppliers, the preferred supplier (flagged, or the only one), and the
  lead time in use with its source: variant override, then the supplier's
  default, then the supplier's measured average rounded up.

## Plan gate

The actions of the supplier, purchase-order and receiving pages call
`requireActivePlanSnapshot` (`app/billing/entitlements.server.ts`) right
after they resolve the tenant and before they read the form. A shop without
an active plan gets a 403 and nothing is recorded. The pages, the documents
and the exports stay readable; the pages that hold a form read
`readPlanAccess` and show a notice that links to Billing. The replenishment
worksheet carries its own plan checks.

## Tenant isolation

Every query goes through the tenant database wrapper. Supplier terms are
upserted through the shop-bearing unique key, new tables carry a required
`shopId` with row-level security and composite foreign keys to their parent,
and `app/tenant/__tests__/db-isolation/purchasing-ledger.test.ts` exercises
the services against PostgreSQL as two shops.
