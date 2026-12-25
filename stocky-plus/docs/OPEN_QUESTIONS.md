# Open Questions — Phase 0 / Phase 1 planning

| ID | Question | Why it blocks | Owner | Needed by | Status |
|---|---|---|---|---|---|
| Q-001 | What is the public App Store name and brand system? | F-131; listing, billing handles, support | Product (ChatGPT) | Before any store listing / Phase 6 | Open |
| Q-002 | Confirm Partner Dashboard distribution for the linked app (public vs custom) and whether separate prod/dev/staging apps exist | F-002; deploy strategy; D-019 | Product + Partner account holder | Before any Phase 1 deployment work | **Open — evidence still required** |
| Q-003 | Which Shopify Admin API version is the project pin after GraphQL ops are fixed? | Invalid inventoryLevel / transfer complete ops on 2025-10; D-023 requires validation before sync implementation | Product + Cursor | Before first Phase 1 sync implementation merge | **CLOSED FOR PR 4 REPOSITORY IMPLEMENTATION** (D-052). Target `2026-07` independently verified at accepted head `eb757119…`. PR #20 squash-merged as `f618103…`. Does **not** authorize production deployment, Partner Dashboard validation, production API-health validation, or production writes. |
| Q-004 | Incoming inventory: app-PO only until native API, or dual-source with badges immediately? | Forecast accuracy; community pain S26 | Product | Phase 2 worksheet | **Open — PR 5 planning clarification only (D-053): persist Shopify `incoming` as its own quantity state. Do not combine with app-owned PO incoming. Forecast policy remains Phase 2. Not closed.** |
| Q-005 | Cost authority default for pilots (Shopify cost vs app average vs landed)? | Onboarding step 6; F-106 | Product + pilot merchant | Phase 4 | **CLOSED 2026-12-18** (owner): Stocky's way, the app's running average on receipt; Shopify cost sync behind `FEATURE_COST_SYNC`, off by default. See `DECISIONS.md` "Owner cost decision, 2026-12-18". |
| Q-006 | Trial length and development test-plan commercial terms | Entitlement design; D-020 | Product | Future billing/entitlement work (not Phase 1 implementation) | **Open — recommended decision recorded; not implemented** |
| Q-007 | Are Essentials $29 / Growth $79 / Pro $149 still the pilot hypotheses? | Billing adapter; must not hardcode forever | Product | Pilot validation | Open |
| Q-008 | Uninstall + `shop/redact` retention window and what operational data is erased vs anonymized | Compliance + support; D-021 | Product + legal | Phase 1 privacy processors before production | **Open — recommended policy recorded; legal review still required** |
| Q-009 | Should Phase 0 freeze also hide Receiving/Stocktake/Transfer nav entries while flags are off? | UX clarity vs auditability | Product | Optional UX polish | Open |
| Q-010 | Native Shopify transfer receive mutation replacement for removed `inventoryTransferComplete` | Transfer Phase 5 design | Engineering research | Phase 5 | Closed 2026-12-11: the owner decided transfers stay managed by the app, with no native Shopify transfers (`DECISIONS.md`, "Owner launch decisions, 2026-12-11") |
| Q-011 | Phase 1 foundation must add database-enforced tenant isolation (canonical Shop, shopId, composite tenant constraints, forced RLS, restricted runtime role, separate migration role, transaction-local context, bootstrap exception, real PostgreSQL and pool isolation tests) — Claude F-016 / R-022 | **P1 gating requirement.** Application-layer shop filters alone are insufficient. Planning direction approved. PR 1 tooling merged (D-026). PR 2 application-layer tenant contract merged in PR #13 (D-034 / D-035). **PR 3 database enforcement merged in PR #15 (D-040 / D-041)** at accepted implementation `01dbb6f…` / independent review `a51f03…` / squash `deef5d7…`. | Product + Cursor (Phase 1) | Phase 1 foundation — implementation gate closed; production activation separately gated | **CLOSED FOR PHASE 1 IMPLEMENTATION — PR 3 MERGED AND INDEPENDENTLY VERIFIED** (does **not** authorize production activation, production backfill, ownership repair, deployment, or inventory writes; R-028 / R-029 remain open) |
| Q-012 | Multi-currency ABC: exclude mixed-currency orders vs shop-currency-only vs (forbidden) FX? | ABC revenue **label** only. Engineering already forbids summing mixed currencies and app FX. Persist per-order `currencyCode`. | Product (ChatGPT) | Later ABC / worksheet revenue | **Open — later metric/product. Not a PR6-A fact-correctness blocker.** Registered from PR #34 current-main sync. |
| Q-013 | Authoritative later “net sales” / ABC revenue presentation definition (tax, shipping, discounts)? | PRD says “revenue” only. PO-11 already forbids treating `LineItem.priceAfterAllDiscountsBeforeTaxesSet` as a second canonical authority. Persist Sale/Refund/transaction bags. | Product (ChatGPT) | Later ABC / worksheet revenue | **Open — later metric/product. Not a PR6-A fact-correctness blocker.** Registered from PR #34 current-main sync. |
| Q-014 | Future location-grain demand identity? | No stable GraphQL line sale-location; Monday rescue metrics are shop-wide (PO-09). Do not invent `"default"`. | Product (ChatGPT) | Later per-location Last-X | **Open — later metric/product. Not a PR6-A fact-correctness blocker.** Registered from PR #34 current-main sync. |
| Q-015 | Cancelled/unpaid order treatment in later metrics (`ordered_units` then cancel vs never sold)? | Status vs units; storage-neutral. Persist Shopify status/units. | Product (ChatGPT) | Later net-units edge | **Open — later metric/product. Not a PR6-A fact-correctness blocker.** Registered from PR #34 current-main sync. |
| Q-016 | When to request/receive Partner `read_all_orders` grant? | PO-01: PR6 correctness MUST NOT depend on the grant. Needed for live Shopify lookback >60d / last-year **from Shopify**. | Product + Partner account holder | Production / Partner timing | **Open — production/Partner question. Not a PR6-A fact-correctness blocker.** Registered from PR #34 current-main sync. |

## Q-002 — evidence still required

Keep **open** until the Partner account holder provides evidence of:

* production Shopify app ID;
* development and staging app IDs;
* actual Partner Dashboard distribution methods;
* development, staging, and production configuration separation;
* linked Shopify CLI configuration.

Intended production distribution remains public App Store (D-019), pending that evidence. No deployment is authorized by Phase 1 planning alone.

## Q-003 — closed for PR 4 repository implementation

**Status:** `CLOSED FOR PR 4 REPOSITORY IMPLEMENTATION` (D-052)

**F-PR4-18:** `CLOSED FOR PR 4 REPOSITORY IMPLEMENTATION` (D-052)

Approved pin remains **`2026-07`** (`ApiVersion.July26`). Closure basis, independently verified at accepted implementation head `eb757119a6b97b29c3c4e89f9cef7ecb8cd760f3` by cumulative review commit `ca7998486e2bfff6c03e75a18a7e81d6ab19bfd0` (immutable report blob `c9fca9b2effba5de3418e4523185beb3d92bc79e`):

* 2026-07 exact-head target/config agreement (`shopify.app.toml` webhooks `api_version`, `app/shopify.server.ts`, `.graphqlrc.ts`);
* independent live-schema GraphQL codegen succeeded;
* a deliberately invalid GraphQL document correctly failed the gate;
* webhook API-version handling independently verified (unsupported/missing version durable quarantine, no processing job);
* no inventory mutation introduced.

**Q-003 / F-PR4-18 closure does not imply:**

* production deployment approval;
* Partner Dashboard validation (Q-002 remains **OPEN**);
* production API-health validation;
* production-write authorization.

Those remain separate gates. F-CLAUDE-PR4ACC-02 (2025-10 inbound adapter retirement) is an accepted nonblocking future-maintenance residual and must be re-evaluated no later than that version’s Shopify retirement window. The adapter is **not** removed in this PR.

## Q-004 — incoming-inventory forecast policy (unchanged; PR 5 clarification)

**Status:** **OPEN** — Phase 2 worksheet. D-053 does **not** close Q-004.

PR 5 planning records only this boundary:

* Shopify `incoming` is a first-class canonical inventory-state fact (distinct from `available`, `on_hand`, and `committed`).
* PR 5 must **not** define how Shopify `incoming` combines with app-owned purchase-order incoming for forecasting.
* PR 5 must **not** invent an app-initiated inventory event ledger.
* Dual-source badges, native Admin PO incoming integration, and forecast subtraction policy remain Phase 2 product decisions.

Do **not** treat PR 5 planning or a later PR 5 implementation as Q-004 closure.

**Standing rule since 25 December 2026, not owner approval.** The project coordinator (Claude) chose the starting source for a shop that never saved one: open ProPo purchase orders, instead of Shopify's incoming. Orders made in ProPo or imported from Stocky are not in Shopify's figure, so forecasts suggested ordering them again. A saved choice is kept, the two sources are never added together, and the worksheet says what it did not count. The owner can change this; Q-004 stays open until then. Reasons: `docs/replenishment/PARITY_ENGINE.md`, decision 1.

## Q-006 — recommended decision (not implemented)

Recommended commercial hypothesis:

* 14-day Growth-equivalent trial;
* private $0 development plan;
* non-production only;
* unavailable to ordinary merchants;
* cannot bypass tenancy, permissions, or inventory-write controls;
* billing and entitlements remain deferred (out of Phase 1 implementation scope).

Do **not** close Q-006 as implemented. Phase 1 planning records the hypothesis only.

## Q-008 — recommended policy (legal review required)

Recommended privacy policy for Phase 1 design:

* uninstall disables shop processing immediately;
* queued jobs are cancelled or fail closed;
* sessions and tokens are deleted;
* operational data is erased on `shop/redact`;
* unnecessary customer PII is not stored;
* any legally retained records are minimized, segregated, and inaccessible to normal application workflows;
* legal review remains required before production.

Do **not** treat this as final production policy until legal counsel validates retention, deletion manifests, and privacy-policy language.

## Q-011 — mandatory Phase 1 implementation gate

**Status:** `CLOSED FOR PHASE 1 IMPLEMENTATION — PR 3 MERGED AND INDEPENDENTLY VERIFIED`

Proposed layered isolation decision (approved brief / D-012–D-018), expanded by planning corrections:

* canonical `Shop`;
* `shopId` on every merchant-owned row;
* composite tenant constraints;
* forced PostgreSQL RLS with `USING` / `WITH CHECK` and database-enforced tenant-key immutability;
* restricted runtime role;
* separate migration role;
* transaction-local tenant context derived only from server-side Shopify authentication or a validated job envelope;
* bootstrap exception;
* real PostgreSQL and connection-pool isolation tests;
* lock-conscious constraint rollout;
* ownership-quarantine resolution before enforcement.

**Implementation closure evidence (D-040 / D-041):** Enforcement merged through PR [#15](https://github.com/Vedang1998/Stocky/pull/15). Accepted runtime/test implementation `01dbb6fd97b38864894069dd3ee30524a236e764`. Authoritative independent review `a51f03bc33397692bf5901ce4e78b862fc84de9d` (verdict `READY FOR CHATGPT PR 3 ACCEPTANCE`; P0:0 P1:0 P2:0 P3:4 accepted nonblocking). Final synchronized PR head `c88c9a74c50912cb79cd59b4bd7cbb08c2351157`. Exact-head CI run `30922984027`, job `92038054067`, success. Squash merge `deef5d7c7881fb128121b8ff82fd0b2282fbee0b` at `2026-08-04T15:39:20Z`.

Canonical Shop ownership, composite tenant constraints, forced RLS, restricted runtime role, separate migration owner, transaction-local context, and real PostgreSQL/pool isolation tests are implemented in repository `main`.

**Q-011 closure does not authorize production activation, production backfill, ownership repair, deployment or inventory writes.**

R-028 and R-029 remain open operational gates. Accepted nonblocking residuals R-095..R-098 remain open for production-rehearsal maintenance.

**PR 1 status note (historical):** PR 1 is **merged** (authorized head `6e5b024254615f3259aeb8d8252305d86bd63777`; squash `44a24f3387c1dae0351490367c06bef10f333425`; D-025/D-026). PR 1 added nullable ownership and backfill tooling only.

**PR 2 acceptance note (historical):** Phase 1 PR 2 technical implementation is **ACCEPTED** (D-034) at reviewed handoff head `70f4a80aab2366108a71fd80320b0f824bfe0cce` with authoritative fifth review report `ff3f9f6a6e9b57cde7df248553694a857b5bc6dd`.

**PR 2 merge-closure historical note:** PR 2 application-layer tenant contract **merged** in PR [#13](https://github.com/Vedang1998/Stocky/pull/13) (authorized head `5fc98192d2ca350de358316d9383e39103b98c80`; squash `e9c4f87eb28ce0e957a8cbd159719586892f8b98`; `2026-08-03T01:38:59Z`; D-035). That merge alone did **not** close Q-011.

**PR 3 correction history (historical):** Independent review at `57016ed…` returned `NOT READY — CORRECTIONS REQUIRED`. First correction handoff `cb9d04e…` was re-reviewed at report `7865e30…` with `NOT READY — FURTHER CORRECTIONS REQUIRED` (P0:0 P1:2 P2:6 P3:9). Second-correction reviewed implementation head `24cc4d8…` was re-reviewed at report `440a93e…` with `NOT READY — FURTHER CORRECTIONS REQUIRED` (P0:0 P1:1 P2:3 P3:4). Third correction accepted at `01dbb6f…` / report `a51f03…` under D-040; merged under D-041.

## Q-012 … Q-016 — registered from PR #34 current-main synchronization

**Source:** `phases/phase-1/PR6_EMERGENCY_ORDER_REFUND_FACTS_PLAN.md` §20. Registered on current main `58bf62b4…` during PR #34 synchronization. PO-10 and PO-11 are **RESOLVED** and are **not** open questions.

None of these is a PR6-A fact-correctness blocker. PR6 A/B/C/D repository implementation is **technically accepted and merged**; formal PR6 repository closure is pending the closeout PR. Product answers below remain unresolved. PR7 runtime remains **NOT AUTHORIZED**. Production remains **NOT AUTHORIZED**.

### Q-012 — multi-currency ABC policy

**Status:** OPEN — later metric/product.

Engineering already forbids summing mixed shop currencies and forbids app FX. The remaining product choice is how ABC **labels** mixed-currency shops (exclude mixed-currency orders vs shop-currency-only vs forbidden FX). Persist per-order `currencyCode`.

### Q-013 — later “net sales” presentation definition

**Status:** OPEN — later metric/product.

Approved product docs say “revenue” without naming a MoneyBag. PR6 persists Sale / Refund / successful-transaction settlement bags. PO-11: `LineItem.priceAfterAllDiscountsBeforeTaxesSet` **exists** in Admin API 2026-07 as `MoneyBag!` and is **optional/reconciliation-capable only**. It is **not** a second canonical net-sales authority and PR6 runtime must **not** depend on it.

### Q-014 — future location-grain demand

**Status:** OPEN — later metric/product.

Monday rescue metrics are shop-wide (PO-09). GraphQL LineItem has no stable sale-location equivalent to REST `location_id`. Do not invent `"default"`.

### Q-015 — cancelled / unpaid orders in later metrics

**Status:** OPEN — later metric/product.

Storage-neutral. Persist Shopify status and unit facts. Later metrics must decide whether cancelled unpaid orders contribute `ordered_units` then cancel versus never-sold. Not required to persist facts honestly in PR6-A.

### Q-016 — `read_all_orders` Partner approval timing

**Status:** OPEN — production/Partner.

PO-01 remains frozen: Stocky will pursue Partner approval; PR6 correctness MUST NOT depend on the grant. Without the grant the default Shopify historical window limitation remains explicit; aged-out null is not deletion authority; retained app facts survive; inaccessible history is represented honestly. Do not add the scope in PR #34. Do not change `shopify.app.toml`.