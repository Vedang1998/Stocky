# Inventory write ledger and executor

Status: implemented behind kill switches that are off by default. Nothing in
this module can change Shopify inventory until the relevant
`FEATURE_*_WRITES` flag is enabled for the environment.

Code: `app/services/inventory-writes/`. Tables: `InventoryOperation`,
`InventoryOperationLine` (migration `20261110220000_inventory_operation_ledger`).

## What it is for

Every app-initiated change to Shopify inventory (manual adjustment, stocktake
completion, purchase-order receipt, transfer movement, reversal) goes through
the same two steps:

1. `recordInventoryOperation(db, draft)` writes the intended change to the
   ledger. Nothing is sent to Shopify.
2. `executeInventoryOperation(db, admin, operationId)` sends the recorded lines
   to `inventoryAdjustQuantities` and records what Shopify answered, line by
   line.

Callers never call `inventoryAdjustQuantities` directly. That is what makes
"complete" and "receive" safe to retry: the second attempt finds the recorded
operation instead of adjusting again.

## Guarantees

| Requirement (AGENTS.md, inventory-write safety) | How it is met                                                                                                                                                                                                   |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stable operation ID                             | `InventoryOperation.id`; unique `(shopId, idempotencyKey)` chosen by the caller per business action                                                                                                             |
| Authenticated shop and actor                    | Rows are written through `TenantDb` under RLS; the actor is the staff user from the verified session token (`requireInventoryActorContext`)                                                                     |
| Location check                                  | Every location must be a live, active location fact of the shop and every inventory item a live item fact of the shop before anything is recorded                                                               |
| Idempotency                                     | Same key and same payload returns the existing operation; same key with a different payload is rejected. Each Shopify request carries its own `@idempotent` key, stored on the lines before the request is sent |
| Line-level results                              | Each line ends `APPLIED`, `FAILED` or `CONFLICT` with Shopify's error code and message, the adjustment group GID and the resulting quantity                                                                     |
| Partial-failure handling                        | The operation ends `APPLIED` only when every line is; otherwise `PARTIALLY_APPLIED` or `FAILED`. A caller must not mark its document complete on anything but `APPLIED`                                         |
| Audit                                           | The recorded request, actor, note and terminal outcome are immutable (database trigger `stocky_inventory_operation_guard`)                                                                                      |
| Recovery                                        | Unknown outcomes are resent with the same key and identical changes; an executor that died is resumed after its lease expires                                                                                   |
| Reversal                                        | `recordInventoryReversal` records the exact opposite of the applied lines, once per operation                                                                                                                   |
| Kill switch                                     | Checked before the first request and again before every batch                                                                                                                                                   |

## Operation states

```
PENDING ──▶ APPLYING ──▶ APPLIED | PARTIALLY_APPLIED | FAILED      (terminal)
   │            │
   │            └──▶ RETRY_PENDING ──▶ APPLYING …                  (call execute again)
   └──▶ BLOCKED (kill switch off; nothing sent) ──▶ APPLYING …
```

Line states: `PENDING → IN_FLIGHT → APPLIED | FAILED | CONFLICT`. A line is
`IN_FLIGHT` from the moment its batch key is written until Shopify's answer is
recorded. `CONFLICT` means Shopify's quantity no longer matched
`changeFromQuantity` (compare-and-swap); the caller decides whether to recount
and record a new operation.

## How Shopify answers are handled

| Answer                                                                                                                                           | Effect                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Adjustment group returned                                                                                                                        | Batch lines `APPLIED`                                                                                                                                   |
| `userErrors` naming a change (`input.changes.N`)                                                                                                 | That line `FAILED`, or `CONFLICT` for `CHANGE_FROM_QUANTITY_STALE`. Shopify applied nothing, so the other lines are sent again under a new key          |
| `userErrors` naming no change                                                                                                                    | Whole batch `FAILED`                                                                                                                                    |
| `IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED`                                                                                                            | Nothing was applied under that key; the batch is re-keyed and sent again                                                                                |
| `IDEMPOTENCY_KEY_PARAMETER_MISMATCH`                                                                                                             | Batch `FAILED` for review. An in-flight batch is always resent unchanged, so this means the ledger and Shopify disagree and resending could apply twice |
| Throttle, 5xx, timeout, dropped connection, unreadable body, `IDEMPOTENCY_CONCURRENT_REQUEST`, `SERVICE_UNAVAILABLE`, `ADJUST_QUANTITIES_FAILED` | Outcome unknown. Lines stay `IN_FLIGHT`, operation `RETRY_PENDING`; the next call resends the same key                                                  |
| HTTP 400/403/404, GraphQL validation or access error                                                                                             | Not executed; batch `FAILED`                                                                                                                            |

## Changes left unfinished

Nothing resends a change by itself: a person finishes it on the page of its
receipt, count, transfer or adjustment. So that support hears of one that was
left, the worker looks at every shop every ten minutes
(`app/jobs/workers/unfinished-stock-changes.ts`,
`STOCKY_UNFINISHED_STOCK_CHECK_INTERVAL_MS`, `0` turns it off) and logs one
line per shop with a stock change nothing has happened to for 15 minutes:

- an operation that is not in a terminal state;
- a purchase order receipt that is `PENDING` or `REVERSING`;
- an open count that already changed stock;
- a draft or in-transit transfer that its own page would show as unfinished
  (`transferAttention`).

A line names the shop, the documents and their states. It holds no names,
notes or products. The same change is logged again only after a day. The check
reads and never resumes, resends or closes anything.

## Using it from a module

A one-off change (a manual adjustment) records and executes one operation:

```ts
const { db, admin, actor } = await requireInventoryActorContext({
  request,
  params,
});

const { operation } = await recordInventoryOperation(db, {
  kind: "ADJUSTMENT",
  idempotencyKey: `adjustment:${submissionId}`,
  source: { type: "InventoryAdjustment", id: submissionId },
  reason: "correction",
  quantityName: "available",
  referenceDocumentUri: null,
  actor,
  note,
  lines, // { inventoryItemId, variantId, locationId, delta, changeFromQuantity }
});

const result = await executeInventoryOperation(db, admin, operation.id);
```

- The capability (kill switch) is derived from `kind`; callers do not pass it.
- `executeInventoryOperation` runs for at most 20 seconds per call. A
  `RETRY_PENDING` or `BLOCKED` result means "call again later"; the page must
  show it as unfinished, not as done.
- Pass `changeFromQuantity` whenever the change was computed from a quantity
  the merchant looked at (set-to adjustments). Pass `null` only for purely
  relative changes such as receipts, transfers and reversals.

## Documents: stocktakes and transfers

A document that can be retried, edited between attempts, or pressed twice does
not pick its own keys. It describes the net change it should have made once it
is fully applied and calls `settleInventoryDocument` (`settle.server.ts`):

```ts
const result = await settleInventoryDocument(db, admin, {
  kind: "STOCKTAKE",
  source: { type: "Stocktake", id: stocktake.id },
  reason: "cycle_count_available",
  quantityName: "available",
  referenceDocumentUri: `gid://propo/Stocktake/${stocktake.id}`,
  desired, // net delta per inventory item and location
  actor,
  note: null,
  holdOpen: (tx) => lockOpenStocktake(tx, stocktake.id),
});
if (result.settled) {
  // close the document under its row lock, re-reading the ledger state
}
```

- The ledger's applied lines for the source are subtracted from `desired`; only
  the difference is recorded, under the key `<type>:<id>:<attempt>`. A second
  press, a concurrent press and a retry after a partial failure therefore send
  only what Shopify has not confirmed. A level that was changed but is no
  longer wanted (a count corrected back, a draft transfer cancelled after a
  partial ship) is put back.
- An unfinished operation is resumed before anything new is recorded.
- A document with more than 5,000 outstanding changes is sent over several
  operations, the first 5,000 at a time, two operations per request. Until
  the last one is confirmed the document stays open and reports how many
  changes remain; pressing again sends the rest and nothing twice.
- `holdOpen` runs in the transaction that records each new operation and locks
  the document row, so nothing is recorded for a document that closed or was
  cancelled in the meantime (`InventoryDocumentClosedError`).
- The document closes in its own transaction: lock the row in the expected
  status, rebuild `desired` from the current lines, and close only when
  `readDocumentLedgerState` shows nothing unfinished and nothing outstanding.

| Document         | Source type        | Change                                     | Reason                  |
| ---------------- | ------------------ | ------------------------------------------ | ----------------------- |
| Stocktake        | `Stocktake`        | counted − expected at the counted location | `cycle_count_available` |
| Transfer ship    | `TransferShipment` | −shipped units at the source               | `movement_created`      |
| Transfer more    | `TransferShipment` | −units of a later shipment at the source   | `movement_created`      |
| Transfer cancel  | `TransferShipment` | puts back whatever a partial ship took out | `movement_canceled`     |
| Transfer close   | `TransferShipment` | +missing units back at the source          | `movement_canceled`     |
| Transfer receive | `TransferReceipt`  | +received units at the destination         | `movement_received`     |

Transfers are app-managed: stock moves with `inventoryAdjustQuantities` under
`write_inventory`, and no Shopify transfer object is created. Units in transit
are therefore in neither location's `available` until the transfer is received.
A transfer that carries a `shopifyTransferId` from the earlier native path is
not received by the app. Using Shopify's native transfer objects needs
transfer scopes the app does not request and is an owner decision. The
workflow is described under [Transfers](#transfers).

## Stocktakes

A stocktake (`app/services/stocktakes/`, pages `/app/stocktakes` and
`/app/stocktakes/<id>`) is a count sheet for one location. Completing it sends
each difference to Shopify through `settleInventoryDocument`.

- **Starting.** A count is for one active, synced location. A full count lists
  every tracked item Shopify stocks there; a partial count starts empty and
  holds only what is scanned or added. Staff count what is physically on the
  shelf, including units already committed to orders, so the expected
  quantity is Shopify's on-hand quantity (`quantityBasis: ON_HAND`). Items
  that have no linked inventory item, or that Shopify does not stock at the
  location, are left off and reported.
- **A count of one vendor, product type, collection or tag.** The new count
  form also offers the shop's vendors, product types and collections (up to
  500 of each, by name, from the synced catalog facts) and a tag typed as it
  is written in Shopify (`stocktake-selection.server.ts`). Such a count is a
  partial count that starts with the items of the selection that a full count
  of the location would list, with the same live read of their on-hand
  quantities; more items can be scanned or added, and items not on the sheet
  are left as they are. Only products and variants still in Shopify are
  taken. The selection itself is not stored: when no name is typed the count
  is named after it ("Count of vendor Acme 2026-12-10"). A selection no
  product has, or none of whose items is stocked at the location, starts no
  count and says which of the two it was. A stocked item without a catalog
  variant cannot be told to belong to a selection and is not reported for
  one. The three lists are read only for the first page of open counts,
  where counts are started; the form on the other pages offers the tag and
  points there, because the lists cost a large catalog most of a second. A
  typed tag must match Shopify's capitals: there is no case-blind match on a
  list of tags without raw SQL, which the tenant layer refuses.
- **Where expected quantities come from.** The synced quantities can trail
  Shopify (an inventory webhook carries only `available`; on-hand is refreshed
  by a sync), and a difference measured from a stale quantity would be sent to
  Shopify as a wrong change (issue #119). Expected quantities are therefore
  read from Shopify itself:
  - A full count of up to 1,000 items reads every on-hand quantity live when
    it starts (`expectedSource: LIVE`). If Shopify cannot be read, the count
    is not started.
  - A larger location starts from the synced quantities
    (`expectedSource: SYNC`) and the page says so. Each line is then read from
    Shopify when it is first counted, and `expectedReadAt` records when.
  - An item scanned or added to a sheet is read live before it is added; if
    Shopify cannot be read, nothing is added.
  - Completion never measures a difference from a quantity that was not read
    from Shopify. Lines still unread are read first (up to 2,000 per press);
    if more remain, completion stops and asks for another press, and nothing
    is sent. If Shopify cannot be read, completion is refused.
- **Counting.** A line is counted by typing a quantity, by scanning (each scan
  of a SKU, barcode or variant ID adds one, or a typed quantity), or by marking
  every uncounted line as zero, which can be undone. Each line records how it
  was counted, when, and by which staff ID. Scanning an item that is not on
  the sheet adds it when Shopify stocks it at the location; otherwise the scan
  is refused with the reason. A pasted list of SKUs, barcodes or variant IDs
  adds up to 500 items at a time, all or none. A count can still be saved
  while Shopify cannot be read; the line stays unread until it can.
- **Blind counts.** The count can hide expected quantities while counting. The
  server withholds them from the page data and the export, not only from the
  screen, until the count is closed or the reviewer opens the differences.
  Until roles exist this is a working aid, not an access control: any staff
  member of the shop can open the differences view.
- **Recounts.** Anyone reviewing an open count can ask for one counted line
  to be counted again (`requestStocktakeRecount`). The line records when it
  was asked, by which staff ID, and the count that is questioned
  (`recountRequestedAt`, `recountRequestedByUserId`, `recountFromQty`). That
  count stays on the line and in the differences until the line is counted
  again, so nothing about the count is lost if the recount never happens.
  While a line waits, the count cannot be completed, also not with uncounted
  lines left unchanged, and nothing is sent to Shopify (blocker `RECOUNT`).
  The page lists the waiting lines under "To recount" and shows their count
  field empty, so the first count is not simply saved again; the printed
  count sheet says "To be counted again" in place of what was entered; and
  marking uncounted lines as zero skips the line. Typing a count answers the
  request, also when it confirms the first count. The first scan of the item
  starts its count again from zero and later scans add to it. Clearing the
  count does not answer the request. The request can be taken back ("Keep the
  count"), after which the line is as if it was never asked about. A line
  that was counted again says what it was first counted as on the page, in
  the CSV report and on the count record. A request made while a completion
  is under way keeps the count open, like a count saved at that moment: the
  counts already sent stay in Shopify and the recount goes out as a further
  change. Until roles exist any staff member of the shop can ask for a recount
  or take one back; there is no separate reviewer.
- **Recount history.** The line holds only the request that is open now, so
  each step is also kept as a row of `StocktakeRecountEvent`, written in the
  same transaction as the step: `REQUESTED` (with the count that is
  questioned), `COUNTED` (with the new count when it was typed; a recount by
  scanning records the first scan only, because later scans add to it) and
  `KEPT` (the request was taken back), each with the staff ID and the time.
  The rows can be added but not changed (`stocktake_recount_event_immutable`),
  a row for another shop's count or for a line that is not on the count is
  refused (`stocktake_recount_event_wrong_shop`,
  `stocktake_recount_event_wrong_line`), and they go when the count or the
  shop's data is deleted. Deleting a row is not refused by the database,
  because the count's cascade and the erasure of a shop need it; the app has
  no code that deletes one, and the runtime role still holds DELETE on this
  table like on every merchant table (narrowing that is a change to the
  enforcement manifest, not made here). Times are the app's clock, the same
  value the line gets, so the history and the line agree; two steps on one
  line within the clock difference of two app servers could list in the
  wrong order. The count page lists the latest 100 steps under
  "Recount history", newest first, and says so when there are more. The PDF
  count sheet and the CSV report do not show the history.
- **Completing.** The difference for a line is counted − expected, sent as a
  relative change to `available` with reason `cycle_count_available`, which
  moves on-hand by the same amount. Completion is refused while lines are
  uncounted unless the staff member chooses to leave them unchanged, and a
  named staff member is required.
- **Stock that moved during the count.** Before anything is sent, the count
  is compared with Shopify's live on-hand quantity, up to 2,000 lines per
  press: unread lines first, then lines with a difference, then the rest.
  Lines beyond that are compared with the synced quantity. A line whose stock
  no longer equals what was read blocks completion until someone says whether
  it was counted before the movement (the difference is still
  counted − expected) or after it (the difference is measured from the
  quantity Shopify shows now). Changing a line's count clears that answer.
  Items this count has already sent are not checked again. The check and the
  send are separate requests: the change goes to `available` while the count
  is measured in on-hand, so Shopify's compare-and-swap cannot guard it, and a
  movement in the seconds between the two is not detected.
- **An item Shopify no longer stocks at the location.** Shopify takes a
  change for an item it does not stock at a location, but makes it to a
  quantity it does not show there, so the count would read as applied where
  the merchant sees no stock (issue 288). After the movement check and
  before anything is recorded, every difference still to be sent is
  therefore checked (`findUnstockedDifferences`). If Shopify does not stock
  one of those items at the location, nothing more is sent for any line, no
  operation is recorded and the count stays open; the message says how many
  items, and up to 50 are named. The merchant stocks the item at the
  location in Shopify, or clears its count and completes leaving it
  unchanged. The check uses what the movement check has just read live and
  reads the remaining items live, up to 2,000 live reads per press in all;
  beyond that an item counts as stocked while its synced level is active.
  Not checked, on purpose: a difference Shopify has already confirmed; an
  operation Shopify has not finished answering, which is resumed as
  recorded (an item of it is left out only when that operation holds its
  whole difference; if the count changed since, the rest is a new change
  and is checked); a line whose count matches or that has no count, which sends
  nothing; and a change that only puts an earlier difference back, which
  restores what Shopify held before the count (as reversing a receipt does)
  and keeps a corrected count from getting stuck. If Shopify cannot be read,
  nothing is sent. The read and the send are separate requests, so an item
  unstocked in the seconds between them is not caught.
- **A count changed while it is being completed.** A request reads the
  lines, compares them with Shopify over the network and only then records
  what to send. The count stays in progress all that time, so its status
  does not stop a request whose read is out of date. Under the count's lock,
  in the transaction that records an operation, the lines are therefore read
  again (`documentToComplete`): if a line waits for a recount or a movement
  review, a line has no count that was not accepted, or the changes the
  count stands for differ from the ones this request worked out, nothing is
  recorded or sent and the count stays open with "A count was saved while
  this stocktake was being completed" (or the recount message, or the
  movement message with its review). Every step
  that changes a line takes the same lock. A change that lands after the
  operation is recorded is caught by the closing step instead: what was sent
  stays in Shopify, the count stays open, and completing again sends only
  the difference to the latest counts.
- **A count that is busy for too long.** Completing reads all of a count's
  lines under its lock up to three times: to save what Shopify now holds,
  before an operation is recorded, and before the count closes. Each of
  those transactions has explicit limits (5 seconds to start, 15 to run:
  `COMPLETION_LIMITS`, the limits the tenant layer gives its own
  transactions; the database client's own are 2 and 5). One that still runs
  out of time, for instance behind another request that holds the lock,
  saves nothing, and the request is answered in words instead of an error
  page: "This count could not be checked in time, so it was not completed
  and stays open" before anything of that step is sent, or "Shopify has the
  counted quantities, but the count could not be closed in time" when only
  the close is missing. The ledger reports the middle case as
  `InventoryDocumentBusyError` (`recordLimits` on a document), only for the
  transaction that records an operation: a transaction refused while an
  operation is being sent stays the executor's to report, because Shopify
  may hold the change. Transfers answer it in words too; see "A transfer
  that is busy for too long" under Transfers.
- **Partial failure.** Lines Shopify accepted stay accepted. The count stays
  in progress, shows which lines were refused and why, and a second press
  sends only what is still outstanding.
- **A count too large for one request.** One request reads at most 2,000
  unread quantities from Shopify and sends at most 10,000 differences (two
  operations of 5,000 lines), so a count of 50,000 items needs about 30
  requests. The merchant presses Complete once. When a request ends only
  because of those limits, its answer carries what is left (`continues`:
  the step, `READ` or `SEND`, and how many remain), and the count page sends
  the next request itself with the same choice for uncounted items, showing
  what is left and a Pause button (`useCarryOnCompleting`,
  `completion-progress.ts`). It stops, and shows the request's message, at
  anything that needs the merchant (stock that moved, a recount, an item not
  stocked, a refusal by Shopify, changes switched off), when a request gets no
  further than the one before in the same step, and after 100 requests of its
  own. Every request is an ordinary completion: nothing new is sent or
  recorded for carrying on. Leaving or reloading the page stops it; pressing
  Complete again picks it up, as after any interruption. Nothing runs in the
  background (issue 359 asks for that; it is not built).
- **Cancelling** is allowed only while the ledger shows nothing applied and
  nothing unfinished for the count.
- **Value of the differences.** The count page, the count record and the
  report say what the differences are worth: units over less units short,
  each at Shopify's unit cost (`InventoryItem.unitCost`, from the synced
  catalog facts; `stocktake-value.server.ts`). While the count is open the
  cost is the one last synced, so the figure follows cost changes. When the
  count is completed, after Shopify has confirmed the changes and before the
  count closes, the cost of every line that changed stock is kept on the
  line (`unitCostAmount`, `unitCostCurrencyCode`), and a completed count is
  valued at those: its record does not move when costs change later. An item
  counts as having no cost when Shopify has none, when the app could not read
  it, or when the item has left the catalog; such differences are counted and
  named ("2 items with a difference have no unit cost in Shopify and are not
  in this figure"), never valued at zero. A count completed before costs were
  kept says its differences had no cost recorded. A cancelled count has no
  value: it changed no stock. The sums are decimals from the database to the
  text and exact to the last digit; only the text on the page is rounded, to
  the currency's own decimals. A blind count shows no value while it is being
  counted, and the costs are not read for it, because the value would give the
  differences away; its review of differences shows it. Costs are visible to
  everyone who can open the count until roles exist.
- **Report.** The count sheet exports as CSV: item, SKU, barcode, expected,
  counted, difference, how and when each line was counted, the staff ID, any
  stock movement found, for a line with a difference the unit cost, the value
  of the difference (exact, not rounded) and the currency, and whether a
  recount was asked for or done. Completed and cancelled counts stay readable
  under closed counts.
- **Count sheet on paper.** The count page prints the count as a PDF
  (`stocktake-count-sheet.server.ts`, route `…/count-sheet`). While the count
  is open it is the sheet to take to the shelves: the items in the order of
  the count page, the expected quantity, a box to write the units found in,
  what is already entered for an item, and lines for the counter and the
  checker to sign. A blind count prints no expected quantities. Once the
  count is completed or cancelled the same address prints the record:
  expected, counted and the difference for every item, a note on a line whose
  difference was measured from the quantity after stock moved or that was
  counted again, and the totals of the count. A count of more than 250 items
  prints in parts of 250, one request per part (`?part=2`), and each request
  reads only the lines of its part; the page offers a button per part, or a
  list of the parts when there are more than four. Times are on the shop's clock. The pages are A4 or US Letter by the
  country of the count's location, by the rule of the transfer papers. Printing reads only; it
  needs no active plan and no write switch. Requests count against the shop's
  allowance for printed documents (see Papers under Transfers).
- **Labels for the units counted.** The count page links to the Labels page
  (`/app/labels?stocktake=<id>`), which opens with one label queued for every
  unit counted (`stocktake-labels.server.ts`): the units counted, never the
  units expected, so a blind count gives nothing away. An item not counted
  yet or counted as zero has none, and the link is offered only once an item
  is counted above zero. An open count queues what is counted so far and the
  page says so; a completed or a cancelled count keeps its labels. The Labels
  page holds 200 items and 5,000 labels in one print run; a larger count is
  cut into runs in the order of the count sheet, each run linking to the next
  (`&from=200`) and reading only its own lines, by the rule of the labels for
  a transfer (`app/lib/labels/print-run.ts` holds it for both). On a count
  that is still being counted a later run can shift by the items counted in
  between. A count of another shop, an unknown one and a link the page never
  gave out are answered alike and queue nothing. Reads only: no plan, no
  write switch, nothing asked of Shopify. The numbers can be changed on the
  Labels page before printing.
- Gated by `FEATURE_STOCKTAKE_INVENTORY_WRITES`. While it is off a count can
  be started and counted but not completed.
- Counts started before this workflow keep the basis they were created with
  (`AVAILABLE`), so their expected quantities and differences still mean what
  they did.

Not built yet: assigning sections of a count to staff, and approval of a
count by a second person.

## Adjustments

A manual adjustment (`app/services/adjustments/`, page `/app/adjustments`) has
no table of its own: it is one ledger operation of kind `ADJUSTMENT` with
source type `InventoryAdjustment`, and the ledger is its history.

- **One form, one adjustment.** The page issues a submission ID with every
  load. It is the operation's source ID and its idempotency key
  (`adjustment:<id>`), so a form submitted twice, or twice at once, is recorded
  and sent once. The second request is answered from the ledger without
  reading or changing anything else.
- **Input.** One item per line: a SKU, barcode or variant ID, then a quantity
  (comma, tab or semicolon separated, so two spreadsheet columns paste as they
  are). Up to 250 items. Every line must match exactly one variant of the
  shop with a linked inventory item; otherwise nothing is recorded and each
  bad line is named.
- **Stocked at the location.** Both modes read Shopify's `available` for
  each item at the location just before recording. An item that is not
  stocked there is refused and nothing is recorded: Shopify would take a
  change for it but keep the units off the available count. If the quantities
  cannot be read, nothing is changed.
- **Add or remove** sends the signed amount as a relative change.
- **Set** records the difference from the quantity just read and sends it
  with `changeFromQuantity`, so a sale made in between makes Shopify refuse
  that line instead of being overwritten. An item that is not stocked is
  never treated as 0. Items already at the target are left out.
- **Reasons.** The built-in reasons are the codes Shopify accepts for
  `available` (correction, recount, damaged, theft or loss, received, returned
  to stock, promotion or donation, other), so the reason also shows in
  Shopify's own inventory history.
- **The shop's own reasons** (feature F-072, page `/app/adjustments/reasons`,
  table `AdjustmentReason`). A shop can add up to 50 reasons of its own. Each
  has a name, unique in the shop whatever its capitals and never the name of a
  built-in reason or "Reversal" (the heading the history gives an undone
  adjustment), and the built-in code it counts as, because Shopify takes
  no reason outside its list. Characters that draw nothing (control
  characters, zero-width spaces, the soft hyphen, direction marks and
  overrides, fillers) are taken out of a name before it is stored, so a name
  cannot be made to look like another one with them (SEC-27). The zero-width
  joiner and non-joiner and the two emoji selectors stay in the stored name,
  because emoji and some scripts are spelled with them, but only where they
  follow something visible (not at the start of a name or after a space),
  and are left out of the comparison (`nameKey`) instead. The comparison
  also leaves no space behind where one of them stood, and reads a letter
  and an accent that had something hidden between them as one letter.
  Letters of another alphabet that look like Latin ones are not caught. The row keeps who added the reason and who
  changed it last (`createdByUserId`, `updatedByUserId`); a removed reason
  leaves no row, and its name stays on the adjustments recorded with it. An adjustment made with one records that code
  in `InventoryOperation.reason` and the name in
  `InventoryOperation.reasonLabel`, both as they read at that moment.
  `reasonLabel` is a request column: the ledger guard refuses any later
  change to it. Renaming or removing a reason therefore changes nothing in
  the history or the report. The name is not part of the payload digest (it
  does not change what Shopify applies). A reason removed while a form was
  open makes that adjustment fail before anything is recorded. Changing the
  list needs an active plan and a named staff member; it does not depend on
  the adjustment kill switch, since it sends nothing to Shopify. The report
  shows the name under "Reason" and the built-in reason under "Shopify
  reason", a column added right after "Reason": every later column of the
  report sits one place further right than before F-072.
- **Reversal** applies the opposite of the applied lines, once per
  adjustment, by a named staff member; a reversal cannot be reversed.
- **Quantity after a change.** Each applied line stores the quantity Shopify
  reports after the change. Shopify does not always report one. A "set" line
  was applied on exactly the quantity it named, so its result is stored either
  way; an add or remove line that Shopify reports nothing for shows "Not
  reported by Shopify" on the page and an empty cell in the report, rather
  than a guess.
- **Two requests at once.** The request that finds the other one still
  sending says so and asks for a reload, because there may be nothing left to
  finish.
- **Report.** The history lists every adjustment and reversal with its
  staff ID, location, note and the result Shopify gave for each line, and
  exports the chosen period as CSV (one row per line). An export refuses a
  period of more than 2,000 adjustments rather than returning part of it.
- Gated by `FEATURE_ADJUSTMENT_WRITES`. While it is off nothing is recorded.

Not built yet: attachments, and approval before an adjustment is applied.

## Transfers

A transfer (`app/services/transfers/`, pages `/app/transfers` and
`/app/transfers/<id>`) moves stock from one active, synced location to another.
It has no tables beyond `TransferOrder` and `TransferLineItem`; the two ledger
documents above are the record of what moved.

- **Two documents, each a net change.** `TransferShipment:<id>` is what the
  transfer has taken out of the source: the shipped units, less the units put
  back when it is closed short. `TransferReceipt:<id>` is what it has added at
  the destination: every unit received so far, plus the units counted in for
  the receipt being posted. Each step rebuilds its document from the current
  lines and settles it, so a second press, two presses at once and a retry
  after a partial failure send only what Shopify has not confirmed.
- **A request with an out-of-date read moves nothing.** A request reads the
  transfer, builds its document and only then records an operation. The
  transfer's status alone does not stop a request whose read is out of date:
  a draft stays a draft while its lines are edited, and a transfer stays in
  transit across receipts and shipments. Settling an older document would
  move stock towards numbers the transfer no longer has, in either direction
  (a close returning units that were received meanwhile, a shipment sending
  a quantity that was lowered). So every step that settles a document built
  from line quantities (ship, next shipment, post receipt, close) passes
  `asRead` to `settleTransferDocument`: in the transaction that records an
  operation, under the transfer's lock, the lines must still have the
  numbers the document was built from (`SHIPMENT_NUMBERS`, `RECEIPT_NUMBERS`,
  or all of them for a close) and the transfer the same way of shipping.
  Otherwise nothing is recorded or sent and the request answers "This
  transfer was changed while its stock was being moved". Every step that
  changes those numbers takes the same lock. An operation that is already
  recorded is resumed without the check; it passed it when it was recorded.
  Cancelling settles the empty document, which no line number enters.
- **A transfer that is busy for too long.** Every step that changes a
  transfer takes its lock, so a step can wait behind another request and run
  out of time (the database client's own limits: 2 seconds to start, 5 to
  run). A statement that is already waiting for the lock is not cut off at
  those five seconds: it returns when the holder lets go, and the refusal
  comes at the transaction's next statement or its commit. Its transaction
  is refused and saves nothing. The step is answered
  in words instead of an error page: "This step did not finish in time, most
  often because the transfer was busy with another change. Reload to see
  where the transfer stands, then try again. Nothing is sent to Shopify
  twice." `settleTransferDocument` answers it for the transaction that
  records an operation (`InventoryDocumentBusyError`: nothing was recorded
  or sent). The transfer page's action and the POS receiving endpoint answer
  it for every other step (`isTransferBusy`), POS with the sheet as the
  transfer now stands. A step refused after its stock movement was sent, for
  instance the one that marks the transfer shipped, leaves the transfer as
  any interrupted step does: pressing again finishes it and sends nothing
  twice. Each busy answer writes one line to the server log
  (`warnTransferBusy`: the transfer, the step, the first line of the cause),
  because the database client reports "no connection in time" with the same
  code, and an exhausted pool must not show only as busy transfers. Any
  other failure is still an error. Transfers keep the default
  limits: their lock is held for short writes, not for reads of every line
  as a count's is. `recordLimits` on the service options exists for tests.
- **Draft.** Items are added by scanning or typing a SKU, barcode or variant
  ID, or by pasting a list with an optional quantity per row (comma, tab or
  semicolon separated, up to 250 items, all or none, each refused row named).
  An item must be tracked in Shopify and have a linked inventory item. A
  variant has one line; adding it again adds to that line. A line's quantity
  can be changed or the line removed. A line ships its quantity unless a
  smaller picked quantity is saved for it. Up to 1,000 lines of up to
  1,000,000 units.
- **Suggested transfers** (feature F-083, PRD 3.12 "replenishment and
  balancing suggestions"; page `/app/transfers/suggestions`,
  `app/services/transfers/transfer-suggestions.ts` and
  `transfer-suggestions.server.ts`). For one location the page lists the
  items below the Minimum set for them there on the replenishment levels page
  (`ReplenishmentVariantRule` with that location as its scope; a shop-wide
  Minimum says nothing about one location and is not used). An item is short
  when its synced `available` plus the units already coming is below the
  Minimum; it is then filled to its shelf limit, or to the Minimum when it
  has no shelf limit above it. "Already coming" is every unit on a draft to
  the location, and on a transfer in transit the units shipped and not yet
  in stock (received, rejected and returned ones excluded) plus the ones
  still to ship. The units are taken from the one other active location that
  can spare the most: its `available`, minus its own Minimum for the item,
  minus what drafts and unshipped parts already take from it. One source per
  item; a source that cannot cover the need gives what it can spare, and an
  item no location can spare is listed apart as a candidate for a purchase
  order. The merchant can also name the one location to take stock from; the
  list is then everything that location can give, also for items another
  location has more of. "Start a draft transfer" works the list out again on
  the server and creates an ordinary draft from that source with up to 250
  items; nothing the browser sends decides a quantity, and a line never asks
  for more than the 1,000,000 units a line holds. The draft and its lines are
  created by variant ID in one transaction (`createTransferWithItems`), so a
  draft either exists with every line or not at all, and an item whose SKU
  or barcode happens to equal another item's variant ID is not in the way.
  The draft counts as coming from then on, so the same units are not
  suggested twice. The page reads only: no stock changes and nothing is asked
  of Shopify. Every read is held to a fixed number of rows, whatever the size
  of the shop: 1,000 items with a Minimum at the location; the newest 2,000
  open transfers and 20,000 of their lines for those items, read a hundred
  transfers at a time until that budget is spent; and stock and Minimums at
  up to 20 other locations, for the short items only. The page says so when
  items or open transfers were left unread, and a shop with more than 20
  other active locations names the one location to take from. Items that
  cannot be judged (gone from the catalog, not tracked, no stock figure
  synced for the location) are counted and left out. Starting a draft needs
  an active plan and a named staff member, like creating any transfer.
- **Shipping** needs a named staff member. Shopify's live `available` is read
  first at both locations. An item Shopify does not stock at the source or at
  the destination stops the shipment. A source with fewer units than the
  transfer takes stops it until the staff member confirms that the source may
  go below zero. If the quantities cannot be read, nothing is sent. After a
  partial failure only the units that have not left yet are checked again.
  When every change is confirmed the transfer goes in transit and each line's
  shipped quantity is frozen in `shippedQty` (and, as before, in `pickedQty`
  unless the transfer stays open for more shipments).
- **Several shipments** (PRD 3.12, "multiple shipments"). A draft can be set
  to ship in several shipments (`TransferOrder.shipsInParts`). Then only the
  units entered as picked leave with a shipment, a line with none entered
  sends nothing, and a shipment with no units at all is refused. After the
  first shipment the transfer is in transit and stays open for the rest:
  staff enter the units of the next shipment per line (never more than what
  has not shipped) and ship them, as often as needed. Each shipment settles
  the same `TransferShipment:<id>` document, now built from the shipped units
  plus the units picked for the shipment being sent, so a second press, two
  presses at once and a retry send only what Shopify has not confirmed, and
  the source is checked only for the units of that shipment. The lines move
  on (`shippedQty` grows, `pickedQty` returns to 0) only when the ledger
  shows the whole shipment out. When the last unit has shipped, or the
  transfer is closed, `shipsInParts` is cleared and `pickedQty` holds the
  shipped units again, so a finished transfer reads the same whichever way it
  shipped. Units that never shipped stay in stock at the source when the
  transfer is closed; nothing is sent to Shopify for them. There is no
  shipment table: the shipments are the ledger operations of the shipment
  document, listed in the transfer's history. A transfer that ships in one go
  behaves exactly as before.
  **Rolling back** to code from before this feature, with or without
  dropping the two columns, needs one check first: no transfer in transit
  may still be open for shipments
  (`SELECT "id" FROM "TransferOrder" WHERE "shipsInParts" AND "status" = 'IN_TRANSIT'`
  returns no row). The earlier code reads a line between two shipments as
  shipped whole and would receive, return or write off units that never left
  the source. In the other direction the code protects itself: a transfer in
  transit whose lines do not say what they shipped (`shippedQty` null) was
  shipped whole by earlier code and is read as shipped in one go, whatever
  its flag says (`transferShipsInParts`), so its shipped units are never
  taken for units picked for a next shipment.
- **Cancelling** is for drafts. If an interrupted shipment already took stock
  out, cancelling puts it back first; the transfer is cancelled only when the
  ledger shows the source whole again.
- **Receiving.** Units are counted in at the destination by scanning (one unit
  per scan, or a typed number) or by typing a number per line, which changes
  nothing in Shopify. A barcode shared by two catalog items is taken as the
  one on the transfer. Posting the receipt adds the counted-in units at the
  destination and needs a named staff member; a transfer takes as many
  receipts as it needs. Units counted in while a receipt is being posted are
  kept for the next one. The transfer finishes when every shipped unit is
  received or rejected and, on a transfer that ships in several shipments,
  nothing is left to ship. Nothing is added at the destination unless the
  ledger shows exactly the shipped units out of the source.
- **Rejects.** Units that arrived and are not fit for sale are recorded on
  their line with a reason. They enter stock at neither location and no change
  is sent to Shopify for them.
- **Closing short.** When shipped units will not arrive, the transfer is closed
  and the staff member chooses: put the missing units back into stock at the
  source (the shipment document shrinks by them, so the ledger sends the
  difference back) or write them off (nothing is sent; they stay out of stock
  at both locations). Units counted in and not posted must be posted or
  cleared first. While a return is partly applied the transfer stays in
  transit and takes no receipt; closing again finishes it.
- **Status.** The stored status stays `DRAFT`, `IN_TRANSIT`, `RECEIVED` or
  `CANCELLED`. "Partly received", "Received with rejects" and "Closed short"
  are derived from the line quantities (`transfer-display.ts`).
- **Unfinished steps.** The transfer page compares the lines with the ledger
  (`transferAttention`) and says which step did not finish: a shipment partly
  sent, a cancelled transfer whose stock is not all back, a receipt partly
  posted, a return partly applied, a later shipment that took stock out
  without the transfer showing it as shipped (ship again to finish it, or
  close the transfer to put that stock back; nothing is received meanwhile),
  or a transfer in transit that the ledger never saw leave the source. For
  the last one the app moves no stock at all.
- **History and report.** The page lists the transfer's ledger operations:
  what left, arrived and went back, who did it, and whether Shopify confirmed
  or refused it. The transfer report exports one row per item as CSV with
  requested, shipped, received, counted-in, rejected, returned, written-off
  and outstanding units, the units not shipped yet and, as the last columns,
  each item's units in transit with their unit cost, value and currency.
- **Value in transit.** A transfer in transit says what its stock on the way
  is worth (`transfer-value.server.ts`): "Value in transit: $1,240.00 for 62
  units not yet in stock at the destination, at Shopify's unit cost as last
  synced." A unit is in transit from the moment it leaves the source until it
  is in stock at the destination, rejected there or put back at the source
  (`transferInTransitQuantity`); units counted in and not posted are still in
  transit, units that have not shipped yet are not. The cost is Shopify's
  unit cost as last synced (`InventoryItem.unitCost`); none is kept on the
  transfer, so the figure follows the cost. Units of an item without a
  readable unit cost are left out and counted in the sentence, and the
  arithmetic is exact decimals, as for the value of a count's differences.
  The list of open transfers adds up every transfer in transit ("In transit:
  62 units on 3 transfers, worth …"), read 2,000 lines at a time; past 10,000
  lines in transit it says the value is not added up there, and when the
  figure cannot be read the list opens without it and says so. A transfer
  Shopify moves itself has no figure: the app does not know how much of it
  has arrived. It only reads: nothing is posted to Shopify, and the
  figure is no accounting record.
- **Papers.** Two PDFs print from the transfer page
  (`transfer-documents.server.ts`, routes `…/document` and `…/pick-list`).
  The pick list exists while the transfer is a draft: the items in SKU order
  with the units to pick, a box to write the units picked in, and how many
  are already entered as picked. The transfer document goes with the stock: while the transfer is a
  draft or in transit it lists what is sent with blank boxes for the units
  received and damaged and lines for the packer and receiver to sign; once the
  transfer is received or cancelled it is the record, with asked, sent,
  received, rejected, returned and written-off units and their totals. Both
  name the two locations with their addresses as Shopify gave them, and show
  times on the shop's clock, or in UTC and marked as such when Shopify does
  not answer with the shop's time zone. A transfer of more than 250 items
  prints in parts of 250, one request per part (`?part=2`): the PDF library
  needs about 11 ms of processor time per row and holds the server's event
  loop while it works, so one part costs about 3 seconds and a whole
  1,000-item transfer in one request cost over 20. Printing reads only; it
  needs no active plan and no write switch. The pages are A4 or US Letter by
  the country of the location the stock leaves from (the destination's when
  the source has none): US Letter in the countries Unicode CLDR lists for it
  (`app/lib/pdf/paper-size.ts`: US, Canada, Mexico, the Philippines and ten
  more in the Americas), A4 everywhere else, and US Letter as before when
  no country is synced for either location. Nothing is asked of Shopify for
  it; the country is the one the location sync stores.
- **How often papers can be asked for.** A shop may ask for 12 printed
  documents a minute (`app/lib/pdf/paper-rate-limit.server.ts`). The transfer
  document, the pick list, the count sheet and both purchase-order PDFs count
  against the same allowance, one for each request, so one for each part. The
  request over the limit is answered with 429, a `Retry-After` header and a
  sentence saying in how many seconds to try again, before anything is read
  or laid out. The reason is the event loop above: six parts asked for at
  once held the server for 8.7 seconds, and another shop's page waited 2.9
  seconds behind them. With the limit one shop can take about half of one
  server process's time at the worst. Documents are also laid out one at a
  time (`renderPdf` in `app/lib/pdf/document.server.ts`): the first part of
  layout does not give the event loop back, and twelve documents asked for
  together ran that part back to back, so another request waited 9.9 seconds
  in a local measurement; queued, it waited about a second, the layout of
  one document. The count is kept in Redis per shop,
  keyed by the shop of the verified session. If Redis cannot be reached the
  request is allowed and the outage is logged at most once a minute: the
  routes are signed-in admin routes, and a Redis outage should not stop a
  shop printing. A count of more than 3,000 items has more than 12 parts and
  cannot be printed whole within one minute; the refusal says when to go on.
- **Labels for the items.** The transfer page links to the Labels page
  (`/app/labels?transfer=<id>`), which opens with the transfer's items
  queued: one label for every unit asked for while the transfer is a draft,
  and for every unit that left the source once it has shipped, so an item
  that has not shipped yet has none (`transfer-labels.server.ts`). An item on
  two lines is queued once. A cancelled transfer has no labels and no link.
  The Labels page holds 200 items and 5,000 labels in one print run; a larger
  transfer is cut into runs in the order its items were added, each run
  linking to the next (`&from=200`), and an item with more units than a run
  holds gets a run of its own, cut at the limit and named as such. A transfer
  of another shop, an unknown one and a link the page never gave out are
  answered alike and queue nothing. Reads only: no plan, no write switch,
  nothing asked of Shopify. The numbers can be changed on the Labels page
  before printing, as for any other queue.
- Gated by `FEATURE_TRANSFER_WRITES`. While it is off a transfer can be
  drafted and edited, units counted in and rejects recorded, and a transfer
  with nothing left to move can be finished or written off; nothing that
  changes stock in Shopify is sent.

Receiving from Shopify POS (`app/lib/pos/transfer-receiving-api.server.ts`)
uses the same receiving steps. Its sheet lists only what the destination can
act on now: lines with shipped units nobody has accounted for, or units
counted in (the "receivable" selection of `getTransferLines`; the admin
page's "open" selection also keeps lines with units still to ship, which the
source acts on). On a transfer sent in several shipments the list and the
sheet say how many units have not left the source (`toShipUnits`), and a
scan of an item whose remaining units have not shipped is refused with "No
more … can be received yet: N units have not left the source". A transfer
whose shipped units are all received stays on the POS list while more is to
ship. It is listed after the transfers with units to receive or counted in,
so it never takes the place of one of them on the list, on the first 20 rows
or after "Show more transfers". The list is put in order from the 100
transfers sent last (`POS_TRANSFER_SCAN_SIZE`); their line quantities are
read 20 transfers at a time and folded into totals (`transferListTotals`),
and no further once the list is full of transfers with units to receive.
When the device shows all 100 and more are in transit, it says that only the
100 sent last are shown and that an older one can be received from Transfers
in ProPo on the web, where the list pages through every transfer.

Not built yet: approval before a transfer ships, and a paper size the
merchant picks (the size follows the location's country, see Papers).
In-transit units are not shown as incoming at the destination in Shopify,
because no Shopify transfer object exists.

## Times on the shop's clock

The stocktake, adjustment and transfer pages, their CSV reports and the
transfer papers give every time on the shop's clock (`shop-time.ts`).

- **Which zone.** The pages and reports read the IANA time zone stored for
  the shop at its last sync (`readShopTimeZone` in `shop-clock.server.ts`),
  which costs no Shopify call. The transfer papers ask Shopify for it together
  with the shop's name and addresses. Until a zone is known (a shop whose
  first sync has not finished), or when the server does not know the zone
  Shopify named, times are given in UTC and marked "UTC". No zone is guessed.
- **Pages** read "Nov 10, 2026, 3:45 PM EST": the zone's short name follows
  the time, so a time read from a screenshot is not ambiguous.
- **CSV reports** write `2026-11-10 15:45` and name the zone in the column
  heading, "Shipped at (America/Toronto)". Without a zone the heading says
  "(UTC)" and the cell is the full ISO time, as it was before. A report's file
  name carries the shop's day.
- **Adjustment history dates.** "From" and "To" are whole days on the shop's
  clock, including the 23-hour and 25-hour days when the clocks change; the
  report downloaded from the page covers the same days. Without a zone they
  are UTC days and the fields say so.

Times are stored in UTC and nothing stored changes. A shop that changes its
time zone in Shopify sees earlier documents on the new clock after the next
sync.

## Plan gate

Every action of the Stocktakes, Adjustments and Transfers pages asks the plan
rule before it does anything: `requirePlanFor(step, db, admin)`
(`plan-access.server.ts`) on the transfer page, the count page and the
Adjustments page, `requireActivePlanSnapshot` on the pages that only start
something (the two lists, transfer suggestions, adjustment reasons). The pages
and their CSV reports stay readable: the loaders ask `readPlanAccess`, show a
banner that links to Billing, and disable every button that needs a plan. The
ledger itself does not check the plan; the routes do.

A shop without an active plan can start nothing new, and can still finish
what is already under way (owner decision 2026-12-11, decision 5). Which
steps count as finishing is one list per page in
`app/services/inventory-writes/plan-steps.ts`, named by the `intent` the form
sends. The action reads it to choose the rule and the page reads it to leave
those buttons open, so the two cannot disagree:

- **Transfer page:** counting units in (`scan`, `countIn`, `reject`,
  `countInAll`), posting the receipt (`postReceipt`, `receiveAll`), closing a
  transfer short (`close`, returned or written off), and `cancel`, which ends
  a draft and puts back whatever an interrupted shipment took out. Adding or
  changing lines, picking, shipping and shipping the next part need a plan.
- **Count page:** every step, since a count exists only once it is started:
  counting, adding items, recounts, the review of stock that moved, completing
  and cancelling. Starting a count is on the list page and needs a plan.
- **Adjustments page:** "Finish applying" (`resume`), which sends only the
  changes of a recorded adjustment that Shopify has not confirmed. A new
  adjustment and a reversal need a plan.
- **Purchase order page:** finishing a receipt Shopify has not confirmed
  (`resumeReceipt`), approving an order (`approve`; one raised after it was
  placed is not received until someone does), closing a received order short
  (`close`) and `cancel` (only while nothing was received). Receiving a delivery, on its own page,
  is always a finishing step. Editing, sending, ordering, duplicating,
  archiving and reversing a receipt need a plan.
- **POS:** counting a count already started, receiving a transfer in transit
  and receiving a purchase order call `requirePosPlanFor("finish", db)`.
  Their lists and sheets only read, and ask no plan, as the admin pages do.

A step is a finishing step only when its name is exactly on the list; a
missing or misspelled name needs a plan. The list does not decide whether a
document is under way: each service still refuses a transfer that is not in
transit, a count that is not open, or an adjustment with nothing left to
send, and the staff, location and write-switch checks apply as before. Each
finishing step taken without a plan is logged (`[billing] finishing a document
without an active plan`, with the shop). `plan-steps.test.ts` pins the lists
and every place in `app/` that lets a finishing step through.

Receiving a purchase order accepts only an order that is sent, ordered or
partly received and not archived (`receivingDenial`), so a draft cannot be
received without a plan. Accepting more units than the order still expects
(`allowOverReceipt`) is new stock nobody ordered, so it needs a plan
(`receiptPlanStep`, R237-1); without one the admin form does not offer it. The log line names the document (`purchase order
receipt`, `purchase order`) where the caller passes one.

## Staff identity

Every action of the Stocktakes, Adjustments and Transfers pages needs a named
staff member: the user ID in the session token Shopify signed for the request
(`readAdminActor`, `actor.server.ts`). A request without one is answered with
"Inventory changes need a signed-in Shopify staff member…" before anything is
saved. That holds for steps that move no stock as well, such as starting a
draft, editing its items, counting, counting units in and cancelling. A
refusal hands back what was entered: the fields of a new transfer or count,
and a pasted list of items.

What is recorded with the staff member: who started a transfer or a count,
who counted a line, who asked for a recount, who completed or cancelled the
document, and every request that changes stock in Shopify (the ledger always
requires an actor), and who took a recount request back (in the recount
history). Edits to a draft's items, zero fill and the review of moved stock
are refused without a staff member but are not yet stored with one. The
check is made in the routes, after the plan gate; the draft and counting
services still take an optional actor in their signatures.

## Limits and known gaps

- 5,000 lines per operation, 250 changes per Shopify request (default batch
  100).
- There is no background sweeper yet. An unfinished operation is resumed when
  its module calls `executeInventoryOperation` again.
- Staff display names are not recorded: the session token carries only the
  user ID, and reading staff names needs a scope the app does not request.
- Per-role permissions are not checked here. Role enforcement arrives with the
  audit/roles work; until then every authenticated staff member of the shop
  can record an operation, and the kill switches gate execution.
- Not yet exercised against a live Shopify store. The response handling is
  covered by unit tests and a database-backed double of Shopify's idempotency
  and compare-and-swap behaviour.
