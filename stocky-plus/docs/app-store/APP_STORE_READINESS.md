# App Store readiness

What stands between the current code and a ProPo listing Shopify would accept. One list, three states: done, in progress, blocked on the owner. Kept by the App Store readiness lane; update it in the same pull request that changes an item.

Last updated: 2026-12-11.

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

## In progress

| Item | State |
|---|---|
| Plan limits are not enforced on feature routes | Changes are refused without an active plan on every write route (#134, SEC-18). The routes read the plan stored on `ShopSettings`. It is refreshed by Billing, Replenishment, the sign-in step after an install or reinstall (#159) and, once the app configuration is deployed, every change Shopify reports to the subscription (`app_subscriptions/update`, R-207). Shopify sends nothing when a cancellation that waits for the end of the billing cycle takes effect, which is the usual merchant cancellation, so the stored plan keeps the period end, and once it has passed every plan-gated page and change (admin and POS) reads the plan from Shopify again before deciding (R172-1, R180-5). The plan banner on Home and on every page that refuses changes then says the plan's end date has passed and links to Billing. A read that still finds that subscription ACTIVE after its end counts it as no plan, so Billing offers plan selection instead of showing it as current (R207-4). A scheduled cancellation without an end the app can read is a failed read, not a plan that never ends (R210-3). Only the Partner API source reports that end; with the Admin API fallback a scheduled cancellation reads as "no plan" at once, refusing a merchant who has paid to the end of the cycle (R-195, R-207). Until the deploy a cancellation is noticed only when one of the others runs (security pass BIL-02). Of the limits the Billing page shows, only purchase orders per billing month is enforced, and only when orders are created from a replenishment worksheet: not from New purchase order, not on annual plans, and not while Shopify reports no billing period (for example during a trial). Locations and active variants are enforced (owner decisions 2026-12-11 and 2026-12-16): a shop over either limit cannot start new work on any plan-gated page or action, admin or POS, and the plan banner names the limit, the count and the fix (change the plan in Billing, deactivate a location or archive products in Shopify). Nothing is chosen or hidden for the merchant: every record stays readable and exportable, scheduled syncs keep running, and the catalog sync on Home stays open so the counts come back down. Replenishment actions check the limits too, and POS tells staff the store is over its plan's limits while its lists and sheets stay readable. An active variant is a variant that exists in Shopify of a product whose status is Active (draft, unlisted and archived products are not counted). Locations owned by a fulfillment service app (3PL, print on demand) are not counted, because the merchant cannot deactivate them; the owner may decide otherwise. The counts come from the synced catalog and each shop's answer is reused for a minute, so a change made in Shopify counts once it has synced. Until the inventory lane moves finishing steps (receiving, closing a count) to the finish gate (#222), those steps are refused over the limit too. Users and reporting history are not enforced and come off the Billing page (#220). |
| Database and Redis connections not required to use TLS (R-191) | On Railway the database URLs end in `?sslmode=require&uselibpqcompat=true` (plain `sslmode=require` fails in the `pg` driver against Railway's self-signed certificate). Redis is reached over Railway's private network without TLS. See `../operations/RAILWAY_DEPLOYMENT.md`. |
| Subscription status has not been observed against a real subscription, from either source, and no `app_subscriptions/update` delivery has been observed | Needs the plans below, the app configuration deployed, and a dev-store test of choosing one of those plans. |
| A shop with no plan is sent to Shopify's plan selection when the app opens (1.2.2) | Owner decided 2026-12-11; the App Store lane is building it. Until then nothing sends an unsubscribed merchant there. |
| A lapsed plan can finish documents already in progress | Owner decided 2026-12-11. The shared rule is on main (`requirePlanFor`), and transfers, stocktakes and adjustments use it, in the admin and at POS: a transfer in transit can be received, closed or cancelled, a started count finished, an adjustment that stopped partway applied, and a purchase order already sent or ordered received up to what it still expects (admin and POS; extra units need a plan), its unconfirmed receipt finished, closed short or cancelled. Open owner question: no grace window, so finishing stays open however long the plan has been lapsed; a shop over its plan's limits can also finish (decisions 4 and 5 together). |
| Inventory write release gates for receiving, stocktakes and transfers | Owner decision 2026-12-11 puts all three in the launch, but each switch goes on only once its gate in `docs/product/06_ROADMAP_AND_RELEASE_GATES.md` has passed. The evidence for each gate has not been gathered in one place yet. |
| `write_products` scope removed from `shopify.app.toml` | Owner decided 2026-12-11; the App Store lane is opening the PR. Live only after the owner approves the app configuration deploy. |
| In-app links to the privacy policy and terms | Not started; needs the published URLs. |
| Embedded-app checks on the dev store: load time, navigation, App Bridge behaviour, error pages | Not started. Needs the feature pull requests merged and the dev-store thread's time. |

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

Steps only the owner can take:

| Step | Notes |
|---|---|
| Create the App Pricing plans in the Partner Dashboard | Done 2026-12-20: `essentials`, `growth` and `pro`, monthly with a yearly price and a 14-day trial, matching `app/billing/plans.ts`. Since July 2026 Shopify's reviewers no longer need a $0 plan. |
| Set `SHOPIFY_APP_HANDLE` in every environment | The billing page builds the plan-selection link from it. |
| Create a Partner API client and set `SHOPIFY_PARTNER_ORG_ID`, `SHOPIFY_PARTNER_API_ACCESS_TOKEN` and `SHOPIFY_APP_GID` on the web service | The client (Manage apps only) was created 2026-12-22; the three variables are set when the web service is created. Dev Dashboard, Organization settings, Users, Security, Partner API clients. Give it the Manage apps permission and nothing else: the token reads every shop's subscription in the Partner organization. `SHOPIFY_PARTNER_ORG_ID` is the Partner ID from the Partner Dashboard URL, not the organization ID in the Dev Dashboard URL. Without these the app reads the Admin API, which probably lists no App Pricing subscription, so every paying shop would be locked out (R-195). |
| Answer the nine protected customer data questions | `PROTECTED_CUSTOMER_DATA_ANSWERS.md` has an answer for each with the code behind it. Answers 1, 3, 5, 6 and 7 change if a feature starts storing customer fields. |
| Publish the privacy policy and terms; have counsel read them | `PRIVACY_POLICY_DRAFT.md` is an outline, not legal text. |
| Finish the production host and give the app its domain | Railway is chosen. A project with PostgreSQL 18 and Redis exists, but there is no app service and nothing is deployed yet. The released app version still points at `example.com`, so install can only be tested through `shopify app dev`. Shop data erasure failed on PostgreSQL 18; PR 302 fixed it (on `main` through #310). |
| Deploy the app configuration (`shopify app deploy`) | Not done by any lane. The compliance, catalog and `app_subscriptions/update` webhook subscriptions take effect only then. They are declared in `shopify.app.toml`; if the deploy uses another linked configuration file (for example `shopify.app.propo.toml` on the owner's computer, not in this repository), add the same subscriptions there first. |
| Turn on the IP allowlist for the public app (Dev Dashboard, the app's settings) | Required for public apps (shopify.dev, "Restrict API access with an IP allowlist"). Without it Shopify blocks bulk operations, which the catalog sync uses (since 2026-11-12), keeps the app out of the App Store and off new installs (since 2026-11-20), and on 2027-01-15 revokes its API access and uninstalls it from every store. List the production host's egress IP addresses, or its ASN if they change, and any development tunnel used for testing. Then confirm a request from another address gets a 403. Turned on 2026-12-20 with a temporary list (the host's ASN, limited to the US, plus the owner's development address); replace it with the production host's static egress addresses after the first deploy. |
| Run `shopify app security check` before submitting | Shopify's CLI check of its security practices. Expiring offline access tokens, which public apps need by 2027-01-01, are already on (`future.expiringOfflineAccessTokens` in `app/shopify.server.ts`). |
| Complete identity verification in the Partner account | Required for every developer who submits a new app, under Shopify's submission rules of 2026-11-10 ([changelog](https://shopify.dev/changelog/posts/shopify-app-store-submission-requirements-build-grow-then-expand)). Done from the Partner account before submitting. |
| Submit the listing | After everything above. |

Shopify's submission rules of 2026-11-10 (same changelog, checked 2026-12-22):

- A rejected app waits before it can be resubmitted, and the wait gets longer with each repeated rejection. The post gives no durations; it points to the "App submission paused" section of the review guide. Submit only when every row above is done, and fix all review feedback before resubmitting.
- An app with zero installs six months after listing is removed from the App Store automatically. Line up pilot installs for launch.
- The minimum of 10 installs on full-priced Shopify stores applies before a developer lists an additional app. It does not apply to ProPo, IVYY's first App Store listing.

## Deployment requirements

For whoever sets up the production host. Nothing here has been deployed. The host is Railway; `../operations/RAILWAY_DEPLOYMENT.md` has its services, variables and the deploy steps.

- Three processes from one image: web (`npm start`), worker (`npm run worker`), and a release step run once per deploy with migration credentials. The runtime containers get the runtime database credentials only.
- Release step: `npm run release`. It runs `npx prisma migrate deploy`, then the commands `.github/workflows/ci.yml` runs after it, in the same order (`tenant:indexes:apply`, `tenant:roles:provision`, `tenant:enforcement:apply`, `sync:roles:provision`, each with `-- --apply`), then the verifiers, and stops at the first failure. The `release` target of the `Dockerfile` runs it; `Dockerfile.release` is the same step for a host that cannot build a named target.
- `tenant:enforcement:apply` takes away all runtime database access for a second or more on every run, even when it has nothing to install (OPEN-16, P3). Run it only in the release step while web and worker are drained or stopped, never against a database that is serving traffic; `npm run release` refuses to run while either is connected. This is the owner's decision of 2026-11-25, recorded in the security attack test report and risk R-204.
- Role provisioning has to run as a PostgreSQL superuser (see `DATA_DELETION.md`). On Railway the release step runs as the `postgres` superuser for now, because a migration owner that is not a superuser cannot finish it yet; that is a stopgap and an open risk (see the Railway page).
- `SHOPIFY_APP_URL` must be set at runtime, and the start command must stay `npm start`: the server takes the only allowed form origin from it (issue #107).
- The worker stops at start-up without `DATABASE_CONTROL_PLANE_URL` (a connection as the `stocky_control_plane` role) and `STOCKY_DISPATCHER_PROCESS_COUNT` (the number of worker processes, 1 for one). Web and worker also need `DATABASE_RUNTIME_URL` for the runtime role (in production the app refuses to fall back to `DATABASE_URL`), `REDIS_URL` and `TENANT_JOB_ENVELOPE_SECRET`.
- `SESSION_TOKEN_ENCRYPTION_KEY` must be set on web, worker and the release step; in production the app does not start without it. Generate it with `openssl rand -base64 32`. On the first deploy that sets it, and after adding a new key in front of the old one, run `npm run session-tokens:reencrypt` once from the release step; remove the old key only after a run reports nothing rewritten and nothing unreadable (it exits 1 while any row is unreadable and lists those session ids).
- The three Partner API settings above are needed in production for billing to work.
- Leave `STOCKY_DEV_PLAN_OVERRIDE` unset. It gives every shop a plan without a subscription and works only when `NODE_ENV` is `development`; anywhere else the app ignores it and logs an error (risk R-205).
- `PRIVACY_UNINSTALLED_RETENTION_DAYS` and the other variables are listed in `.env.example`.
- Pin the base image by digest in the `Dockerfile` when the host is chosen.
- Rate limiting is left to the hosting edge (R-190).

## Built for Shopify (after launch)

The badge needs 50 paid installs, five reviews and 100 measured page loads, so it comes after launch. The full check of `main` is in `BUILT_FOR_SHOPIFY.md` (2026-12-18, affected rows re-checked 2026-12-22). Open items:

| Item | Kind |
|---|---|
| Contextual save bar on edit forms (4.1.5) | On `main` for supplier, PO details and replenishment settings (#258, dev-store test passed); PO charges and adjustment reasons still to do |
| Web Vitals (CLS ≤ 0.1, INP ≤ 200 ms, LCP ≤ 2.5 s) in the Dev Dashboard; confirm they are collected at all | After deploy |
| Phone layout of the worksheet, PO lines, receiving and Labels (4.1.2) | Dev-store test |
| App Store category and badge tones (4.3.3) | Done 2026-12-18: Inventory optimization + Inventory - Other (`LISTING_DRAFT.md` §8); Overdue to warning and Cancelled to neutral in PR #259 (on `main`), Over limit stays red |
