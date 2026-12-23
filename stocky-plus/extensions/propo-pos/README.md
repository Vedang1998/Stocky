# ProPo POS extension

Shopify POS UI extension (API `2026-07`, Preact) with four targets:

| Target | Module | What staff see |
|---|---|---|
| `pos.home.tile.render` | `src/Tile.tsx` | Smart-grid tile that opens ProPo |
| `pos.home.modal.render` | `src/Modal.tsx` | Menu: look up stock (`src/StockLookup.tsx`) or receive a delivery (`src/Receive.tsx`) |
| `pos.product-details.block.render` | `src/ProductStockBlock.tsx` | Stock at this location and the shop total, on the product screen |
| `pos.product-details.action.render` | `src/ProductStockModal.tsx` | Every location for that product, opened from the block |

## What it does today

**Inventory lookup.** Staff scan with the device camera or a connected
scanner, or type a barcode or SKU. The modal shows the product and its
available, on-hand, committed and incoming quantities at the POS location and
every other active location, with how old each quantity is.

**Stock on the product screen.** Opening a product in POS shows ProPo's
quantity for the device's location and the total across locations. "View by
location" opens the same per-location view as the lookup.

**Receive a delivery.** Staff open a purchase order on its way to the POS
location (sent, ordered or partly received), scan items to count them or type
a quantity, and press Receive. The app records the receipt and adds the units
to Shopify through the same receiving service as the admin screen: it needs a
signed-in staff member, the order must deliver to the POS location, and
nothing is received while the receiving switch (`FEATURE_RECEIPT_WRITES`) is
off. More units than an order expects are refused unless staff turn on
"Accept more than ordered". Each submission carries a key, so retrying after a
dropped connection records the delivery once.

**Count stock.** Staff pick a stocktake that is being counted at the POS
location and scan items; each scan adds one unit to that item's count (the
item joins the count if Shopify stocks it at the location). Counts can be
adjusted with the plus and minus buttons, typed, or cleared. Every count names
the staff member and needs a signed-in staff user. Expected quantities are
never sent to POS, whether or not the count is blind. Stocktakes are started,
reviewed and completed in the admin; completing is what changes stock.

**On which plans.** ProPo in POS comes with the Growth and Pro plans
(`pos.receiving` in `app/billing/plans.ts`). On Essentials the app refuses
every POS request with `403 plan_not_included`, and the menu and the product
block show the app's message, which names the plans, instead of an error. A
shop without an active plan can still finish a document already in progress,
but looking up stock and starting new work are refused.

Looking up stock and browsing orders change nothing. Receiving changes stock
in Shopify; counting changes only the stocktake until it is completed.

## How it talks to the app

The extension calls the app with relative URLs, which POS resolves against the
app URL and signs with the logged-in user's session token (POS 10.6.0 or
later):

| Request | Purpose |
|---|---|
| `GET /api/pos/access` | Whether the store's plan includes ProPo in POS; the menu asks when it opens |
| `GET /api/pos/scan?code=&location=` | Resolve a scanned code; includes stock when exactly one product matches |
| `GET /api/pos/stock?variant=&location=` | Stock for a product picked from several matches |
| `GET /api/pos/receiving?location=&search=` | Purchase orders on their way to the POS location |
| `GET /api/pos/receiving/:id?location=` | The lines of one order and how many units each still expects |
| `POST /api/pos/receiving/:id?location=` | Receive a delivery (JSON body: `idempotencyKey`, `lines`, `allowOverReceipt`) |
| `GET /api/pos/stocktakes?location=` | Stocktakes being counted at the POS location |
| `GET /api/pos/stocktakes/:id?location=` | Progress and the items counted so far |
| `POST /api/pos/stocktakes/:id?location=` | `{intent: "scan", code, quantity}` adds units; `{intent: "count", lineId, countedQty}` sets or clears one count |

Server side, `app/tenant/require-pos-tenant.server.ts` verifies the token
(signature, expiry, audience), resolves the shop from the token's `dest`,
refuses shops that are uninstalled or paused, and issues tenant authority.
Every query then goes through `TenantDb`. No shop identifier from the request
is trusted.

Quantities come from the synchronized Shopify inventory facts, not a live
Shopify call, so the screen states the age of what it shows.

Requests are limited per staff member (240 a minute) and per shop (2,400 a
minute); over the limit the app answers `429` and the extension asks the
operator to wait. See `app/lib/pos/pos-rate-limit.server.ts`.

`src/api-types.ts` mirrors the server response types.
`app/lib/pos/pos-api.test.ts` and `app/lib/pos/receiving-contract.test.ts` fail typecheck if the two drift.

## Testing on the dev store

Requires the Point of Sale channel on the test store and the Shopify POS app on
a phone or tablet signed in as a staff member who can use the ProPo app.

1. `shopify app dev` (the CLI may add a `uid` to `shopify.extension.toml` on
   first run; commit it).
2. In POS: Smart grid → Add tile → App → ProPo inventory.
3. Open any product from the POS catalog and check the "ProPo stock" block
   and its "View by location" screen, including a product that was added in
   Shopify after the last sync.
4. Check: camera scan, connected scanner, typed SKU, a barcode shared by two
   variants (candidate list), an unknown code, an untracked product, airplane
   mode (offline message), a staff member without app access (sign-in
   message), and a store on the Essentials plan (plan message).

## Checks

```sh
npm run typecheck   # includes this extension
npm test            # includes src/*.test.ts
```
