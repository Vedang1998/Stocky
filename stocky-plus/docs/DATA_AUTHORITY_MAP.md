# Data Authority Map — Phase 0

**Branch:** `phase-0-product-alignment-v2`  
**Aligned to:** `docs/product/04_ARCHITECTURE_AND_BFS_PLAN.md` §5

| Domain | Authority (approved) | Current repository behavior | Gap |
|---|---|---|---|
| Products / variants | Shopify | Partial `ShopifyVariantCache` (title, sku, barcode, image, inventoryItemId, weight) | Missing vendor, price, Shopify cost, tracked flag, tags, status, location quantities |
| Sellable inventory states | Shopify | Live GraphQL reads + `ShopifyInventoryLevelFact` (`InventorySnapshot` is no longer written since #364) | GraphQL `inventoryLevel` query args invalid on Admin API 2025-10 (codegen failure); no on-hand/committed distinction in stocktake freeze |
| Orders / refunds | Shopify | Legacy webhooks enqueue → `SalesDailyAggregate` only (not PR6 source of record). PR6-A schema/security and PR6-B Admin READ plus PR6-C canonical applicator are **merged** at squash **V** (`a3ff480f…`). Intended unit-event ledger is `ShopifyOrderAgreementSaleFact`. **PR6-D complete webhook/import/reconcile integration is implemented on draft PR [#43](https://github.com/Vedang1998/Stocky/pull/43)** (not merged, not production, not live store calls, not live subscription registration). | Production order/line/refund fact runtime remains unauthorized until independent Claude review, ChatGPT acceptance, and explicit merge. Refunds remain incomplete for production audits. |
| Product vendor | Shopify | Not synced into cache | F-016 gap |
| Supplier master | App | `Supplier` + mappings + tiers | Child tables lack denormalized `shop`; OK if parent always checked |
| Advanced PO ledger | App | `PurchaseOrder` / `POLineItem` | No versions, approvals, invoices, communication timeline |
| Incoming inventory | App (custom POs) until stable native API | Forecast incoming from open app POs only | No native PO reconciliation; dual-source risk undocumented in UI |
| Receipts / dispositions | App → sync to Shopify inventory | `PurchaseOrderReceipt` + lines; accepted units written to Shopify as one `RECEIPT` inventory operation; rejects, over-receipt and reversal recorded | Gated by `FEATURE_RECEIPT_WRITES` (off); pending receipts are resumed by hand, no background sweeper |
| Average / landed cost | App (+ optional Shopify cost sync) | Landed allocation on PO lines | No average-cost ledger; no cost sync mutation; `FEATURE_COST_SYNC` off |
| Stocktakes | App count ledger; Shopify after approved completion | App stocktake + gated `inventoryAdjustQuantities` | Uses available snapshot; no audit/idempotency; writes default OFF |
| Transfers | App (owner decision 2026-12-11: managed by the app, no native Shopify transfers, no `write_inventory_transfers` scope) | `TransferOrder` in the app; shipping and receiving move stock with `inventoryAdjustQuantities` under `write_inventory`, as `TRANSFER` operations of the inventory write ledger (`app/services/transfers/`, `docs/phases/phase-5/INVENTORY_WRITE_LEDGER.md`) | `FEATURE_TRANSFER_WRITES` off until its release gate passes |
| Reports / forecasts | App derived facts | Aggregates + wrong parity formulas | Need fact foundation first |
| Roles | Shopify identity + app authorization | None | F-107 / F-108 missing |
| Billing / entitlements | Shopify App Pricing + app entitlement service | `subscriptionActive` Boolean + hardcoded plan handles | Insufficient; no AI credits/budgets |
| Compliance data | App retention policy | Compliance webhook stub acknowledges only | Full redact/export Phase 1 |

## Shopify write surfaces (current)

| Operation | Code path | Kill switch | Status |
|---|---|---|---|
| `inventoryAdjustQuantities`, through the inventory write ledger (`app/services/inventory-writes/`) | Stocktake completion | `FEATURE_STOCKTAKE_INVENTORY_WRITES` | Default OFF |
| `inventoryAdjustQuantities`, through the inventory write ledger | Inventory adjustments | `FEATURE_ADJUSTMENT_WRITES` | Default OFF |
| `inventoryAdjustQuantities`, through the inventory write ledger | Purchase order receipts and their reversal | `FEATURE_RECEIPT_WRITES` | Default OFF |
| `inventoryAdjustQuantities`, through the inventory write ledger | Transfer shipping and receiving | `FEATURE_TRANSFER_WRITES` | Default OFF |
| Inventory item cost update | — | `FEATURE_COST_SYNC` | Not implemented |

Native Shopify transfer mutations (`inventoryTransferCreate`, `inventoryTransferReadyToShip`, `inventoryTransferComplete`) are not used: transfers are managed by the app (owner decision 2026-12-11).
