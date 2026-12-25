# Hosted stock test: receiving, stock counts and transfers

**What this is.** The exact test that closes gap G1 in [`INVENTORY_WRITE_GATE_EVIDENCE.md`](INVENTORY_WRITE_GATE_EVIDENCE.md): the hosted app has never made a stock change. It turns one switch on at a time, changes a few units on the test store, checks each change against Shopify's own history, and turns the switch off again.
**What this is not.** It is not permission. No switch goes on before the owner says yes to this test. Leaving a switch on afterwards, for the App Store review or for merchants, is a second, separate yes.
**Status:** written 2026-12-24 from `main` at `bd223a0`. NOT RUN.

## Three facts to keep in mind

- **A switch counts for every store on the hosted app,** not for one store. So the test runs only while the test store is the only store that has ProPo installed.
- **Only `web` reads these switches.** `worker` never sends a stock change, so it is not touched. It must not be restarted in passing (see "One worker" in [`RAILWAY_DEPLOYMENT.md`](../../operations/RAILWAY_DEPLOYMENT.md)).
- **A switch stops new changes, it does not undo old ones.** Undoing is done in ProPo, with the steps below.

| Part | Switch on `web` |
|---|---|
| A. Receiving | `FEATURE_RECEIPT_WRITES` |
| B. Stock counts | `FEATURE_STOCKTAKE_INVENTORY_WRITES` |
| C. Transfers | `FEATURE_TRANSFER_WRITES` |

`FEATURE_ADJUSTMENT_WRITES` and `FEATURE_COST_SYNC` stay `false` throughout.

## Who does what

- **Owner:** says yes.
- **Hosting thread:** changes the switch and confirms the restart. Nobody else changes a variable.
- **Testing thread:** does the steps in the browser on `stocky-test-store.myshopify.com` and records the results.

They work in turn. The tester starts a part only after the hosting thread has confirmed the switch, and the hosting thread turns a switch off only after the tester has said that nothing is still being sent.

## Before the first switch

All of these are true and written down with their proof, or the test does not start:

1. The gate page has had its security reading (G7), and PR 373 is on `main` and in the release. Without 373, do parts A and C only.
2. The release is live and healthy at a known commit, with every `FEATURE_*` variable `false`, and the signed-in check on the hosted app passed.
3. The owner's yes to this test, with its date and time.
4. The Dev Dashboard shows the app installed on `stocky-test-store.myshopify.com` and on no other store.
5. The test store opens the hosted app and not the local one: the local dev server is stopped and its dev preview is cleaned.
6. ProPo on the test store has an active plan, and its catalog sync has finished.
7. One test product is chosen that is stocked at two locations, called **X** and **Y** below. The earlier tests used The Multi-location Snowboard, with Shop location and My Custom Location. Write down Available and On hand at both, from Shopify admin. **These are the start quantities.** At least 10 units are available at each.
8. Shopify's adjustment history for the product is open in a second tab: Shopify admin, Products, the product (the variant if it has several), Inventory, the quantity's history. Choose the location there.

The names of buttons and messages below come from `main` at `bd223a0`. If the release says something else, write down what it says. Do not change a step to make it pass.

## Turning a switch on

By the hosting thread, for one switch only:

1. Write down the commit `web` runs, and its active deployment.
2. Set the variable to `true` on the `web` service only, not as a shared variable. Railway then deploys `web` again. If it only stages the change, deploy it.
3. Wait until the new deployment is active **and the old one is removed**. For a few seconds both answer, and the old one still has the old switch.
4. Check that the commit is the same one, `https://app.propohq.com/` answers 200, the `web` log shows no error, and `worker` still has the deployment it had before.
5. Tell the tester the time and the deployment.

## Turning it off again

The same steps with `false`. Then the tester opens the page and confirms that it says stock changes are off (last step of each part). Railway does not show the value once it is set, so **the page is the proof, not the variable list**.

**To stop at once, at any moment:** set all three variables to `false` on `web`, and wait until the old deployment is removed. No code change, release or database step is needed. A change that is being sent stops before its next batch once the old process is gone. What was recorded stays recorded, and can be finished once the switch is on again.

**Stop and turn off** when any of these happens, and change nothing by hand in Shopify until it is written down:

- Shopify's history shows a change twice, a wrong number, a wrong location or a wrong product.
- ProPo says a change is done and Shopify's history does not show it after a minute, or the other way round.
- Stock changes while the switch is off.
- The `web` log shows an error during a step.
- A second store appears in the list of installs.

## How each step is checked

After each step that changes stock, all three:

1. **ProPo** shows the message in the table.
2. **Shopify's adjustment history** shows exactly one new entry by ProPo, with that number and that location.
3. **Available in Shopify** is the number written down before plus that change.

After a step that must change nothing: no new entry and the same quantity.

"Double-click" means pressing the button twice quickly. "Send it again" means repeating the same request from the browser's Network panel within a minute of the first (after that Shopify's sign-in for the page has run out and the refusal proves nothing). B8 and C11 press a button on a page that was opened while the switch was still on: that shows the server refuses, not only the page. Two tabs are not the same thing for receiving: each tab is a delivery of its own.

## Part A. Receiving

Prepare, switch still off: a purchase order for 3 units of the product, delivered to X, marked as ordered.

| # | Step | ProPo says | Shopify history at X |
|---|---|---|---|
| A1 | Switch **off**. Open the order's receive page, enter 2, press **Receive 2 units** | "Nothing was received", receiving is turned off | No entry |
| A2 | Hosting thread turns the switch **on**. Reload the receive page | The "turned off" banner is gone | No entry |
| A3 | Enter 2, **double-click** **Receive 2 units** | One receipt: 2 units received | One "Inventory received", +2 |
| A4 | Send A3's request again | No second receipt on the order | No new entry |
| A5 | Open the receive page again, enter 2, leave **Allow more units** unticked, press Receive | Refused: "Only 1 unit more expected" | No entry |
| A6 | Enter 1, press Receive | Receipt 2; the order is Received | One "Inventory received", +1 |
| A7 | On the order, **Reverse receipt** for receipt 2, with a reason, and **double-click** the confirming button | Receipt 2 was reversed, 1 unit taken back out | One "Inventory correction", −1 |
| A8 | Reverse receipt 1 | Receipt 1 was reversed, 2 units taken back out; the order is open again | One "Inventory correction", −2 |
| A9 | Compare with the start quantities | | X is back at its start |
| A10 | Hosting thread turns the switch **off**. Open the receive page, enter 1, press Receive | "Nothing was received", receiving is turned off | No entry |

Clean up: cancel the order.

## Part B. Stock counts

Only when part A passed and its switch is off again. Prepare: a count at X, **Only the items scanned or added**, with the test product counted at **2 fewer** than expected.

| # | Step | ProPo says | Shopify history at X |
|---|---|---|---|
| B1 | Switch **off**. Open the count | "Stock changes from counts are switched off"; **Complete count** cannot be pressed | No entry |
| B2 | Hosting thread turns the switch **on**. Reload the count | The "switched off" banner is gone; the counted number is still there | No entry |
| B3 | **Double-click** **Complete count** | Count completed | One "Inventory manually counted", −2 |
| B4 | Send B3's request again | "This count was already completed. Nothing more was sent to Shopify." | No new entry |
| B5 | Start a second count of the product and enter the **start quantity** of X (2 more than expected). Then, in **Shopify admin**, take 1 off Available at X by hand. Back in ProPo, press **Complete count** | Stock moved for 1 item while the count was open; nothing was sent | Only the −1 made by hand |
| B6 | Press **Review it**, choose **Counted after the stock moved** (it shows change +3), then **Complete count** | Count completed | One "Inventory manually counted", +3. X is at its start quantity |
| B7 | Start and complete a third count with the number that is already there | Count completed | No entry |
| B8 | Start a fourth count with a difference of 1 and leave its page open. Hosting thread turns the switch **off**. On the page that was left open, without a reload, press **Complete count** | "Stocktake inventory changes are switched off for this app. Nothing was sent to Shopify and the count stays open." | No entry |
| B9 | Reload the page | The same as B1 | No entry |

Clean up: cancel the fourth count. X is at its start quantity.

## Part C. Transfers

Only when parts A and B are finished and both switches are off again. If B waits for PR 373, C may follow A. Prepare: a draft transfer from X to Y with 3 units, all 3 picked.

| # | Step | ProPo says | Shopify history |
|---|---|---|---|
| C1 | Switch **off**. Open the transfer | Stock changes from transfers are switched off; **Ship transfer** cannot be pressed | No entry |
| C2 | Hosting thread turns the switch **on**. Reload | The banner is gone | No entry |
| C3 | **Double-click** **Ship transfer** | Transfer shipped; its stock has left X | X: one "Movement created", −3 |
| C4 | Send C3's request again | "This transfer was already shipped. Nothing more was sent to Shopify." | No new entry |
| C5 | At Y count 2 units in and **double-click** **Post receipt** | Receipt posted: 2 units added | Y: one "Movement received", +2 |
| C6 | **Put back into stock at** X, then **Close transfer** | The transfer is closed; 1 unit is back at X | X: one entry, +1 |
| C7 | A second transfer from Y to X with 2 units: ship it, then **Receive all** | Transfer shipped, then received | Y: −2. X: +2 |
| C8 | Compare with the start quantities | | X and Y are back at their start |
| C9 | A third draft with 1 unit. Ship it, then the hosting thread turns the switch **off**. Reload the transfer | Switched off; **Receive all** cannot be pressed | Only the −1 at X |
| C10 | Hosting thread turns the switch **on** again. Close the transfer and put the unit back into stock at X | Closed; 1 unit is back at X | X: one entry, +1 |
| C11 | Make a new draft with 1 unit picked and leave its page open. Hosting thread turns the switch **off** for the last time. On the page that was left open, press **Ship transfer** | "Transfer inventory changes are switched off for this app. Nothing was sent to Shopify and the transfer was not changed." | No entry |
| C12 | Reload the page | The same as C1 | No entry |

Clean up: cancel the last draft. C9 and C10 show that work left open while the switch is off is not lost.

## After the last part

1. All three switches are `false`, and A10, B9 and C12 each showed it on the page.
2. X and Y have their start quantities, Available and On hand.
3. Search the `web` log for errors over the whole test. None, or each one explained.
4. If the release contains the check of PR 431: 30 minutes after the last step, search the `worker` log for "Unfinished stock changes". No line for the test store is the expected result. A line names a document that was left half-way: open it and finish it.
5. `worker` had one deployment and one replica from start to end.
6. Post the result on issue 74 with the commit, the deployments, the times each switch went on and off, and every row above as PASSED, FAILED or NOT RUN. Then update G1 in the evidence page.

## What this test does not show

- A lost answer from Shopify, or a change that Shopify takes only in part (G4). They cannot be caused on purpose here. The database tests cover them.
- A switch that is turned off while a change is being sent. The moment is too short to hit by hand. A test covers it: "stops between batches when the kill switch flips and resumes later".
- Shopify POS on a device, a count of 2,500 or more items, and two real staff accounts (G6).
- Many stores at once.
