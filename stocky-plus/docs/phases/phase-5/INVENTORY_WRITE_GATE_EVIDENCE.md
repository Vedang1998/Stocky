# Inventory write gate: evidence for receiving, stock counts and transfers

**What this is.** The inventory write gate in [`06_ROADMAP_AND_RELEASE_GATES.md`](../../product/06_ROADMAP_AND_RELEASE_GATES.md) names eight things that must exist before a write capability is enabled. This page collects the evidence for the three capabilities in the launch listing, and names what is missing.
**What this is not.** It does not approve the gate and turns nothing on. Every `FEATURE_*_WRITES` switch stays off until the gate is accepted and the owner says yes to the release.
**Checked:** 2026-12-24, `main` at `bd223a0`. Written by Claude (Opus 5.6) from the code, the CI logs and the store test records.

## Result

| Gate item | Receiving | Stock counts | Transfers |
|---|---|---|---|
| Idempotency | Evidence complete | Evidence complete | Evidence complete |
| Audit | Evidence complete | Evidence complete | Evidence complete |
| Permission | Evidence complete; access for all staff accepted by the owner (G2) | Same | Same |
| Partial failure | Tests complete; not seen on the store (G4) | Same | Same |
| Reconciliation | Evidence complete per change; overview built, not merged (G3) | Same, and #373 first (G5) | Same |
| Rollback or reversal | Evidence complete | Evidence complete | Evidence complete |
| Staging tests | Local stack against the test store: done. Hosted app: **not done** (G1) | Same | Same |
| Kill switch | Evidence complete locally; hosted **not tried** (G1) | Same | Same |

**The gate is not passed yet for any of the three.** G1 and G7 block all of them. G5 blocks stock counts. G2 was decided on 2026-12-24. G3 is built and waits for its review.

## How a stock change works

All three go through one ledger and one executor (`app/services/inventory-writes/`, described in [`INVENTORY_WRITE_LEDGER.md`](INVENTORY_WRITE_LEDGER.md)). A change is recorded first, sent second, and counted as done only when Shopify confirms it. `shopify-adjust.server.ts` is the only file that calls a Shopify inventory mutation, and only `inventoryAdjustQuantities`. Web requests send the changes; no background job does, so an interrupted change waits until someone opens the document and finishes it.

## Automated tests

All suites below passed on `bd223a0` in [CI run 51518182864](https://github.com/Vedang1998/Stocky/actions/runs/51518182864) (9 of 9 jobs). The database suites ran on PostgreSQL 16 and on 18, with the restricted runtime role and row security.

| Suite | Tests | Covers |
|---|---|---|
| `scripts/tenant-enforcement/tests/inventory-operation-ledger.test.ts` | 36 | The shared ledger and executor |
| `app/tenant/__tests__/db-isolation/purchasing-receiving.test.ts` | 59 | Receiving and reversing, average cost |
| `app/tenant/__tests__/db-isolation/pos-receiving.test.ts` | 19 | Receiving at POS |
| `scripts/tenant-enforcement/tests/stocktake-workflow.test.ts` | 175 | Stock counts |
| `scripts/tenant-enforcement/tests/pos-stocktake-count.test.ts` | 14 | Counting at POS |
| `scripts/tenant-enforcement/tests/transfer-workflow.test.ts` | 93 | Transfers |
| `scripts/tenant-enforcement/tests/pos-transfer-receive.test.ts` | 33 | Receiving a transfer at POS |
| `scripts/tenant-enforcement/tests/stocktake-transfer-ledger.test.ts` | 17 | Counts and transfers on the ledger |
| `scripts/tenant-enforcement/tests/stocktake-transfer-ledger-race.test.ts` | 17 | Simultaneous presses, partly accepted moves |

### Which test proves which item

| Gate item | Receiving | Stock counts | Transfers |
|---|---|---|---|
| Idempotency | "answers every one of ten identical submissions that arrive at once, and receives once"; "refuses a reused key that carries different quantities" | "applies the variance once when complete is pressed twice at the same time"; "resends the same request after a lost response instead of adjusting twice" | "ships once when ship is pressed twice at the same time"; "adds stock once when a receipt is posted twice at the same time" |
| Audit | "freezes the recorded request and terminal outcomes, even for the table owner" (all three) | "applies each variance once, closes the count and records who did it"; recount history "cannot be rewritten" | "records who created, shipped and cancelled a transfer"; "reads a transfer's history from the ledger" |
| Permission | "needs a signed-in staff member"; "hides one shop's purchase orders and receipts from another"; POS: "refuses an order that is delivered to another location" | "another shop … has no way to see, count, complete or cancel the count"; POS: "refuses a count at another location" | "gives another shop no way to change, ship, receive or cancel it"; POS: "needs a signed-in staff member and changes nothing without one" |
| Partial failure | "counts only the lines Shopify accepted and leaves the rest to be received again"; "keeps a delivery pending when the answer is lost, then counts it exactly once" | "stays open after a partial failure and the retry sends only the refused line" | "stays a draft after a partial failure; the retry sends only what is missing"; "a half-accepted receipt stays in transit and closed to changes, and receiving again adds only the rest" |
| Reconciliation | "weighs a second receipt in a row with the stock the first one left, read live"; "records Shopify's confirmation on every line and never sends again" (all three) | "stops for review when stock moved during the count, and sends nothing"; "starts from Shopify's quantity when the synced quantity is behind, so Shopify ends at what was counted" | "stops when the source has fewer units than the transfer takes, until that is confirmed"; "points at a transfer in transit that the ledger never saw leave" |
| Rollback or reversal | "takes the stock back out and reopens the order"; "reverses exactly once" after a lost answer | "puts an applied variance back when the count is corrected after a partial failure" | "puts stock back at the source when a partly shipped draft is cancelled"; "puts missing units back into stock at the source" |
| Kill switch | "records nothing while receiving is switched off"; "holds a pending delivery while receiving is switched off and posts it once it is back on" | "records and sends nothing while the kill switch is off" | "sends nothing and keeps the counted units while the kill switch is off"; "returns nothing to the source while the kill switch is off" |

The executor checks the switch before the first request and again before every batch ("stops between batches when the kill switch flips and resumes later").

## Reversal policy

| Capability | How a merchant undoes it | Limit |
|---|---|---|
| Receiving | **Reverse receipt** on the order, with a reason. The units leave stock, the order reopens, and the average cost goes back | Once per receipt. Lines Shopify refuses to take back still count as received, and the page says so |
| Stock count | Before it closes: correct the count, and an already applied difference is put back. After it closes: count the item again, or make an adjustment | A closed count is a record and is not edited |
| Transfer | Draft: cancel. In transit: close it and put the missing units back at the source, or write them off. Received: a new transfer the other way | A received transfer is a record and is not edited |

## Tests against Shopify

All on `stocky-test-store.myshopify.com` with synthetic data, from the local app on the testing Mac, with the switches on only there. Quantities were compared with Shopify's own adjustment history.

| What was done | Result | Record |
|---|---|---|
| Counts and transfers, switches off: refused, nothing sent | PASSED | [PR 91](https://github.com/Vedang1998/Stocky/pull/91#issuecomment-6865697864) |
| Counts and transfers, switches on: double presses and three simultaneous requests, each change in Shopify exactly once | PASSED | Same |
| Receiving: switch off refused; double press received once; reversal pressed twice took the stock back once | PASSED | [PR 101](https://github.com/Vedang1998/Stocky/pull/101#issuecomment-6868882279) |
| Partial delivery with a damaged unit; more units than expected refused; second delivery completes the order | PASSED | [Issue 74](https://github.com/Vedang1998/Stocky/issues/74#issuecomment-7578729895) |
| Receiving an item the location does not stock: refused with the reason, then received once stocked | PASSED | [PR 296](https://github.com/Vedang1998/Stocky/pull/296#issuecomment-7959146840) |
| Two receipts in a row and a reversal give the right average cost | PASSED | [PR 255](https://github.com/Vedang1998/Stocky/pull/255#issuecomment-7932993595) |
| Transfer in several shipments, received in parts, closed short with units put back | PASSED | [Issue 74](https://github.com/Vedang1998/Stocky/issues/74#issuecomment-7574642625), [PR 176](https://github.com/Vedang1998/Stocky/pull/176#issuecomment-7588960640) |
| Two tabs on one transfer: never more units than the last save | PASSED | [PR 165](https://github.com/Vedang1998/Stocky/pull/165#issuecomment-7579112740) |
| Count with a recount; count of an item that stopped being stocked is refused | PASSED | [Issue 74](https://github.com/Vedang1998/Stocky/issues/74#issuecomment-7574642625), [PR 375](https://github.com/Vedang1998/Stocky/pull/375#issuecomment-7988735454) |
| An item sold while a count was open: the count asks before it completes | PASSED | [Issue 74](https://github.com/Vedang1998/Stocky/issues/74#issuecomment-7960989411) |
| Count of 831 items over several requests, paused and continued, nothing sent twice | PASSED with lowered limits | [PR 380](https://github.com/Vedang1998/Stocky/pull/380#issuecomment-7992459900) |
| POS endpoints for receiving a transfer, called without a device | PASSED | [PR 176](https://github.com/Vedang1998/Stocky/pull/176#issuecomment-7588960640) |

## What is missing

| # | Gap | Blocks | What closes it |
|---|---|---|---|
| G1 | **The hosted app has never made a stock change.** No signed-in session has run on it yet, all switches there are off, and turning one off again has not been tried. | All three | After the next release and with the owner's yes: switch one capability on, on the test store only, repeat the double-press, reversal and switch-off checks, then the next capability. The steps are written in [`HOSTED_STOCK_TEST.md`](HOSTED_STOCK_TEST.md). |
| G2 | **Any staff member who can open ProPo can receive, count and move stock.** ProPo checks the shop, the staff identity and the plan, and has no roles of its own; who can open the app is set in Shopify. Each change records who made it. | Nothing: decided | The owner accepted this for launch on 2026-12-24 ([`DECISIONS.md`](../../DECISIONS.md)). Roles are considered later. |
| G3 | **No single place lists changes that Shopify has not confirmed.** Each order, count or transfer shows its own and can finish it, but nobody is told if a merchant leaves one behind. | Nothing, recommended before launch | [PR 431](https://github.com/Vedang1998/Stocky/pull/431): a read-only check in the worker that logs changes left unfinished for more than 15 minutes, so support sees them. |
| G4 | **A refusal of part of a change, and a lost answer, were never seen with the real Shopify.** They cannot be caused on purpose on the test store. | Nothing | Covered by the database tests above. Stated here so nobody reads it as tested. |
| G5 | **A long count can ask for a review although nothing moved,** because the synced on-hand number can be old ([issue 374](https://github.com/Vedang1998/Stocky/issues/374)). It sends nothing wrong. | Stock counts | PR 373, tested on the store and waiting for its last review. |
| G6 | **Not run on a device or at full size:** Shopify POS on a real till or phone, a count of 2,500 or more items with the real limits, and two real staff accounts. | POS wording in the listing | A POS device signed in to the test store. The other two stay stated limits. |
| G7 | **No reader has judged the gate as a whole.** Every part was reviewed in its own pull request. | All three | One security reading of this page against the code. |

## Order for switching on

1. G7 read, PR 373 on `main`.
2. Release to the hosted app with every switch still `false`, then the signed-in check.
3. The owner says yes. Receiving first, then stock counts, then transfers, each with the G1 checks before the next one. Only `web` reads these three switches, so a change needs a restart of `web` and not of `worker`. How a switch is changed on the running app, and changed back, is in [`HOSTED_STOCK_TEST.md`](HOSTED_STOCK_TEST.md).
4. To stop: set the same variable to `false` and restart `web`. Work that is already recorded stays pending and can be finished later.

`FEATURE_ADJUSTMENT_WRITES` and `FEATURE_COST_SYNC` are not in the launch listing and are not covered here.
