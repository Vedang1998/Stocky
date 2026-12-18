# App Store readiness

What stands between the current code and a ProPo listing Shopify would accept. One list, three states: done, in progress, blocked on the owner. Kept by the App Store readiness lane; update it in the same pull request that changes an item.

Last updated: 2026-12-17.

## Done

| Item | Where |
|---|---|
| `app/uninstalled` disables the shop, removes its sessions and stops its jobs; works after the offline token has expired | #76, #81 |
| Uninstall acts only on the shop named in the signed webhook body | #90 |
| Catalog webhook topics declared in `shopify.app.toml` so products, inventory and locations stay current after install | #87 |
| Mandatory compliance webhooks (`customers/data_request`, `customers/redact`, `shop/redact`) are recorded and carried out; an uninstalled shop's data is erased on `shop/redact` or after the retention window | #99, `DATA_DELETION.md` |
| Billing through Shopify App Pricing with one plan catalog and server-side entitlements | #92 |
| Subscription status read from the Partner API, which Shopify documents as the record for App Pricing; the Admin API is the fallback when the Partner API settings are absent | #111 (security pass BIL-01) |
| Shopify access and refresh tokens encrypted at rest in the `Session` table | #111 (R-191) |
| Products created after install get their inventory facts; a dead-lettered webhook job is no longer delivered again | #103 (issue #94) |
| A webhook or background job delivered a moment before the dispatcher recorded it runs once instead of being lost; a job whose queue delivery is gone is retried or dead-lettered within about six minutes | #111 (issue #122) |
| The first page load after a reinstall renders: requests wait up to five seconds for the afterAuth hook to re-enable the shop, instead of answering 500 | #111 (issue #123) |
| Merchant screens carry no developer or planning wording (issue #80). A unit test refuses developer commands, environment variable names and internal phrases in the `app.*` route screens, shared components, services and the lib and billing modules that hold merchant wording; it does not read the POS extension, `.ts` routes or text split across joined strings | #125 |
| First install no longer fails with an empty 500 and no first sync when two requests create the shop's settings row at once (issue #73) | #141, #164 |
| A reinstall whose setup step is slow no longer shows an empty store or an error (TEN-02); Home and Bundles show the plan notice, and every write route refuses changes without an active plan (SEC-18) | #134 |
| A development-only plan override lets plan-gated features be tested on a development store before App Pricing plans exist; it cannot be turned on in production | #133 |
| An uninstalled shop's data is kept at most 28 days, so it is erased within the 30 days Shopify's API Terms (section 6.2.3) allow; the erasure is due 30 days after the uninstall, and no caller can open the sweep with a longer window | #154, #164 |
| A reinstalled shop starts with no paid plan until Shopify confirms one, so an old plan does not carry over the uninstall | #159 |
| Container image builds on the pinned Node and npm, runs as a non-root user, does not run migrations at start and does not carry the migration files | `Dockerfile`, R-189 |
| Drafts for the listing, privacy policy, reviewer instructions and the protected customer data form | `LISTING_DRAFT.md`, `PRIVACY_POLICY_DRAFT.md`, `REVIEWER_TEST_INSTRUCTIONS.md`, `PROTECTED_CUSTOMER_DATA_ANSWERS.md` |
| `read_all_orders` approved by Shopify for the public app | Checked in the Partner Dashboard on 2026-11-10 |
| Plan limits: a shop over its locations or active variants cannot start new work, admin or POS, and the plan banner names the limit, the count and the fix. Records stay readable and exportable, scheduled syncs keep running and the catalog sync on Home stays open. Replenishment buttons that would send a change are disabled over the limit. An active variant is a variant of a product whose status is Active; locations owned by a fulfillment service app are not counted. Users and reporting history come off the Billing page. Of the other limits only purchase orders per billing month is enforced, and only for orders created from a replenishment worksheet (not New purchase order, annual plans, or while Shopify reports no billing period) | #228, #238, #220 (owner decisions 2026-12-11 and 2026-12-16) |
| A lapsed plan, or a shop over its limits, can finish documents already in progress, admin and POS: a transfer in transit received, closed or cancelled; a started count finished; an adjustment that stopped partway applied; a purchase order already sent or ordered received up to what it still expects (extra units need a plan), its unconfirmed receipt finished, closed short or cancelled | #222, #232, #237 (owner decision 2026-12-11) |
| `write_products` scope removed from `shopify.app.toml`. Takes effect only when the owner deploys the app configuration (see Steps only the owner can take) | #218 (owner decision 2026-12-11) |
| A cancelled plan stops allowing changes once its billing period ends: the stored plan keeps the period end, and after it every plan-gated page and change reads the plan from Shopify again. `app_subscriptions/update` refreshes the stored plan once the app configuration is deployed. Only the Partner API source reports the period end; with the Admin API fallback a scheduled cancellation reads as no plan at once (R-195, R-207) | #172, #180, #207, #210 |

## In progress

| Item | State |
|---|---|
| Database and Redis connections not required to use TLS (R-191) | Depends on the host; set `sslmode=require` in the database URLs and a `rediss://` Redis URL once it is chosen. |
| Subscription status has not been observed against a real subscription, from either source, and no `app_subscriptions/update` delivery has been observed | Needs the plans below, the app configuration deployed, and a dev-store test with the $0 private test plan. |
| A shop with no plan is sent to Shopify's plan selection when the app opens (1.2.2) | Owner decided 2026-12-11. Built and reviewed in #219, held until the owner says whether a shop whose plan lapsed goes there too (with #219 it lands on plan selection and reaches its records only by direct link). Until it merges nothing sends an unsubscribed merchant there. |
| Inventory write release gates for receiving, stocktakes and transfers | Owner decision 2026-12-11 puts all three in the launch, but each switch goes on only once its gate in `docs/product/06_ROADMAP_AND_RELEASE_GATES.md` has passed. The evidence for each gate has not been gathered in one place yet. |
| In-app links to the privacy policy and terms | Not started; needs the published URLs. |
| Embedded-app checks on the dev store: load time, navigation, App Bridge behaviour, error pages | Not started. Needs the feature pull requests merged and the dev-store thread's time. |
| After the app configuration deploy: decide whether a daily re-read of each paying shop's plan is needed | Covers an `app_subscriptions/update` delivery that never arrives (an upgrade or downgrade then shows only once Billing is opened). The end of a cancelled plan is already re-read by the plan gate (R180-5). Revisit if missed subscription webhooks are seen after the deploy; building it means a new scheduled job and one Partner API call per paying shop per day. |

## Blocked on the owner

Decided by the owner on 2026-12-11 (recorded in `DECISIONS.md`, "Owner launch decisions, 2026-12-11"). The app work for each is listed under In progress until it merges:

| Decision | What it means for the build |
|---|---|
| The launch version and listing include receiving, stocktakes and transfers | `FEATURE_RECEIPT_WRITES`, `FEATURE_STOCKTAKE_INVENTORY_WRITES` and `FEATURE_TRANSFER_WRITES` go on in the review and production builds once each feature's inventory write release gate has passed (`docs/product/06_ROADMAP_AND_RELEASE_GATES.md`: idempotency, audit, permission, partial failure, reconciliation, rollback or reversal, staging tests, kill switch). The decision did not waive the gates. The gate evidence for the three features is still owed (see In progress). They are off by default (`app/lib/feature-flags.server.ts`), so the owner sets them in each build's environment when deploying; with them off a reviewer cannot receive a purchase order, complete a stocktake or ship a transfer. |
| Transfers stay managed by the app | No native Shopify transfers and no `write_inventory_transfers` scope. Shipping and receiving move stock with `inventoryAdjustQuantities` under `write_inventory` (`app/services/transfers/`). |
| Drop the `write_products` scope | Removed from `shopify.app.toml` in a PR. It takes effect only when the owner approves the app configuration deploy. A smaller scope list needs no merchant approval: each installed shop loses the scope the next time it opens the app, and `app/scopes_update` fires then (shopify.dev, Manage access scopes). Adding it back later would need approval. |
| Plan limits: enforce locations and active variants only | Users and reporting-history limits come off the Billing page for now. Over a limit (owner, 2026-12-16): new work is blocked until the store is back within its plan; records stay readable and exportable. |
| A lapsed plan may finish documents already in progress | For example receiving a transfer in transit or returning stock from a cancelled transfer. Nothing new can be started without an active plan. |
| A shop with no plan goes straight to Shopify's plan selection when the app opens | App Store requirement 1.2.2. |

Still open:

| Decision | Why it blocks |
|---|---|
| Scopes: `read_all_orders` is granted and no code reads beyond 60 days yet. | Reviewers reject scopes the app does not use. A scope change makes installed shops re-approve. |
| Days an uninstalled shop's data is kept: confirm 28 days or shorter, with counsel | Shopify's API Terms (section 6.2.3) cap it below 30 days, and #154 makes 28 the default and the maximum. The value inside the cap and the privacy policy wording are the owner's and counsel's (`OPEN_QUESTIONS.md` Q-008). |
| Whether order rows named in `customers/redact` are deleted | `DATA_DELETION.md`. Must match the privacy policy. |
| How long backups are kept | Shopify's API Terms (section 6.2.3) cover all copies of merchant data, so backups should expire within 30 days of an uninstall unless the law requires otherwise. Depends on the host; the privacy policy draft leaves it `OWNER TO FILL`. |
| Listing copy, screenshots, icon, support contact | `LISTING_DRAFT.md` is a draft. |
| Finishing after a plan lapses: should there be a time limit, and should closing short or cancelling a purchase order count as finishing (it does now, like transfers)? A receipt posted while lapsed cannot be reversed until a plan is active again | Today finishing stays open however long the plan has lapsed, and a shop over its limits can also finish (decisions 4 and 5 together). #232, #237 (R237-2). |
| Whether locations owned by a fulfillment service app count toward the location limit | They are not counted now, because the merchant cannot deactivate them (#228, R228-12). |

Steps only the owner can take:

| Step | Notes |
|---|---|
| Create the App Pricing plans in the Partner Dashboard, including a $0 plan or review-store exemption for Shopify's reviewers | None exist. Until they do, the billing page has nothing to offer. |
| Set `SHOPIFY_APP_HANDLE` in every environment | The billing page builds the plan-selection link from it. |
| Create a Partner API client and set `SHOPIFY_PARTNER_ORG_ID`, `SHOPIFY_PARTNER_API_ACCESS_TOKEN` and `SHOPIFY_APP_GID` on the web service | Dev Dashboard, Organization settings, Users, Security, Partner API clients. Give it the Manage apps permission and nothing else: the token reads every shop's subscription in the Partner organization. `SHOPIFY_PARTNER_ORG_ID` is the Partner ID from the Partner Dashboard URL, not the organization ID in the Dev Dashboard URL. Without these the app reads the Admin API, which probably lists no App Pricing subscription, so every paying shop would be locked out (R-195). |
| Answer the nine protected customer data questions | `PROTECTED_CUSTOMER_DATA_ANSWERS.md` has an answer for each with the code behind it. Answers 1, 3, 5, 6 and 7 change if a feature starts storing customer fields. |
| Publish the privacy policy and terms; have counsel read them | `PRIVACY_POLICY_DRAFT.md` is an outline, not legal text. |
| Choose the production host and give it a domain | The released app version still points at `example.com`, so install can only be tested through `shopify app dev`. |
| Deploy the app configuration (`shopify app deploy`) | Not done by any lane. The compliance, catalog and `app_subscriptions/update` webhook subscriptions take effect only then. They are declared in `shopify.app.toml`; if the deploy uses another linked configuration file (for example `shopify.app.propo.toml` on the owner's computer, not in this repository), add the same subscriptions there first. |
| Submit the listing | After everything above. |

## Deployment requirements

For whoever sets up the production host. Nothing here has been deployed.

- Three processes from one image: web (`npm start`), worker (`npm run worker`), and a release step run once per deploy with migration credentials. The runtime containers get the runtime database credentials only.
- Release step, in order: `npx prisma migrate deploy`, then the commands `.github/workflows/ci.yml` runs after it, in the same order (`tenant:indexes:apply`, `tenant:roles:provision`, `tenant:enforcement:apply`, `sync:roles:provision`, each with `-- --apply`). The `release` target of the `Dockerfile` has the tooling for these.
- `tenant:enforcement:apply` takes away all runtime database access for a second or more on every run, even when it has nothing to install (OPEN-16, P3). Run it only in the release step while web and worker are drained or stopped, never against a database that is serving traffic. This is the owner's decision of 2026-11-25, recorded in the security attack test report and risk R-204.
- Role provisioning has to run as a PostgreSQL superuser (see `DATA_DELETION.md`). Confirm this on the chosen host before launch.
- `SHOPIFY_APP_URL` must be set at runtime, and the start command must stay `npm start`: the server takes the only allowed form origin from it (issue #107).
- The worker stops at start-up without `DATABASE_CONTROL_PLANE_URL` (a connection as the `stocky_control_plane` role) and `STOCKY_DISPATCHER_PROCESS_COUNT` (the number of worker processes, 1 for one). Web and worker also need `DATABASE_URL` for the runtime role, `REDIS_URL` and `TENANT_JOB_ENVELOPE_SECRET`.
- `SESSION_TOKEN_ENCRYPTION_KEY` must be set on web, worker and the release step; in production the app does not start without it. Generate it with `openssl rand -base64 32`. On the first deploy that sets it, and after adding a new key in front of the old one, run `npm run session-tokens:reencrypt` once from the release step; remove the old key only after a run reports nothing rewritten and nothing unreadable (it exits 1 while any row is unreadable and lists those session ids).
- The three Partner API settings above are needed in production for billing to work.
- Leave `STOCKY_DEV_PLAN_OVERRIDE` unset. It gives every shop a plan without a subscription and works only when `NODE_ENV` is `development`; anywhere else the app ignores it and logs an error (risk R-205).
- `PRIVACY_UNINSTALLED_RETENTION_DAYS` and the other variables are listed in `.env.example`.
- Pin the base image by digest in the `Dockerfile` when the host is chosen.
- Rate limiting is left to the hosting edge (R-190).
