# App Store readiness

What stands between the current code and a ProPo listing Shopify would accept. One list, three states: done, in progress, blocked on the owner. Kept by the App Store readiness lane; update it in the same pull request that changes an item.

Last updated: 2026-12-24. Every numbered requirement on Shopify's page, with its verdict and proof, is in `APP_STORE_REQUIREMENTS_CHECK.md`.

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
| Plan limits: a shop over its locations or active variants cannot start new work, admin or POS, and the plan banner names the limit, the count and the fix. Records stay readable and exportable, scheduled syncs keep running and the catalog sync on Home stays open. Replenishment buttons that would send a change are disabled over the limit. An active variant is a variant of a product whose status is Active; locations owned by a fulfillment service app are not counted. Users and reporting history come off the Billing page. No plan limits the number of purchase orders (owner decision 2026-12-23) | #228, #238, #220, #349 (owner decisions 2026-12-11, 2026-12-16 and 2026-12-23) |
| A lapsed plan, or a shop over its limits, can finish documents already in progress, admin and POS: a transfer in transit received, closed or cancelled; a started count finished; an adjustment that stopped partway applied; a purchase order already sent or ordered received up to what it still expects (extra units need a plan), its unconfirmed receipt finished, closed short or cancelled | #222, #232, #237 (owner decision 2026-12-11) |
| `write_products` scope removed from `shopify.app.toml` and, since version `propo-2` (2026-12-24), from the released app configuration | #218 (owner decision 2026-12-11) |
| A cancelled plan stops allowing changes once its billing period ends: the stored plan keeps the period end, and after it every plan-gated page and change reads the plan from Shopify again. `app_subscriptions/update` refreshes the stored plan once the app configuration is deployed. Only the Partner API source reports the period end; with the Admin API fallback a scheduled cancellation reads as no plan at once (R-195, R-207) | #172, #180, #207, #210 |
| No browser script of a production build asks for Prisma. Home and the replenishment worksheet had asked the browser for `.prisma/client/index-browser`, which the development server does not show. CI now runs `npm run build:check-browser` after the production build | #344 (on `main` through #377) |
| A shop that never had a plan is sent to Shopify's plan selection when the app opens (1.2.2); a shop whose plan has ended opens on Home, where a banner says so and its records can still be read and exported | #219 (on `main` through #406; owner decisions 2026-12-11 and 2026-12-22). Not yet seen with a real subscription change on the dev store |

## In progress

| Item | State |
|---|---|
| Database and Redis connections not required to use TLS (R-191) | On Railway the database URLs end in `?sslmode=require&uselibpqcompat=true` (plain `sslmode=require` fails in the `pg` driver against Railway's self-signed certificate). Redis is reached over Railway's private network without TLS. See `../operations/RAILWAY_DEPLOYMENT.md`. |
| Subscription status has not been observed against a real subscription, from either source, and no `app_subscriptions/update` delivery has been observed | The app configuration is released. Still needs the plans below and a dev-store test of choosing one of them. |
| Inventory write release gates for receiving, stocktakes and transfers | Owner decision 2026-12-11 puts all three in the launch, but each switch goes on only once its gate in `docs/product/06_ROADMAP_AND_RELEASE_GATES.md` has passed. The evidence for each gate is gathered in `docs/phases/phase-5/INVENTORY_WRITE_GATE_EVIDENCE.md` (#428). The gate has not passed: the hosted app has never made a stock change, and the test for that waits for the next release and the owner's yes. |
| In-app links to the privacy policy and terms | Built in #445: Settings links to help and support now, and to each legal page once `PRIVACY_POLICY_URL` and `TERMS_OF_SERVICE_URL` are set on `web`. Needs the published pages. |
| Embedded-app checks on the dev store | Launch rehearsal on `main`, 2026-12-24 ([issue 74](https://github.com/Vedang1998/Stocky/issues/74#issuecomment-8046085760)): 53 pages at two screen sizes opened without a crash, and the reviewer steps work except choosing a plan, POS and uninstall, which were not run. Five faults (R1 to R5) are being fixed. The same steps have to run once on the live app after the launch release. |
| Stock count and transfer pages crash when a browser blocks site data (1.1.1) | #433 |
| Data that differs from Shopify (2.1.4) | Products deleted in Shopify stay listed (#394): #398 merges with its switch `FEATURE_PR5_ABSENCE_TOMBSTONE` off, and the switch stays off at the launch release. With it on, a transfer on its way with a deleted product could never be received or closed (#489). Before Submit: #489 items 1 and 2 on `main`, the store cases of #398 passed, then the owner's yes. Until then Home says that deleted items may still be listed and count toward the plan's limits. Stock read during a sync: #373. An order import stopped by a worker restart: #422. A stock message that never arrives: #505 reads every store in full once a night; after its merge the test store needs one night with the worker running. |
| Erasing a store leaves a file behind (#503) | An order import that was cut off can leave the store's order file (no customer details) in the worker's temporary folder, and the erasure does not remove it. The code is corrected on top of #422 before Submit. **The owner sends answer 8 of the customer data form (retention) only after that fix is live**, and the privacy policy is not published before it. |
| Large amounts in some currencies (#510) | A store in dong or rupiah cannot enter a unit cost of 1,000,000 or more, or an exchange rate of 10,000 or more, and adding a dearer product ends on an error page. The fix needs a migration and is planned before the launch release. **If it misses the release, the listing has to name the limit before Submit.** |
| A stock count can add a delivery twice (#515) | When a receipt is posted while its goods are being counted, the answer "Counted before the stock moved" adds them a second time. To be fixed before the launch release, because counts change stock in Shopify. |
| A store without products (2.1.2) | Its first sync never finished, because Shopify gives no file for an empty export: #520. A reviewer may start with such a store. |
| A page that is switched off (2.1.2) | Adjustments stands in the menu, but `FEATURE_ADJUSTMENT_WRITES` is not one of the three switches that go on. #522 leaves it out of the menu and Settings while it is off. Switching it on instead is the owner's choice, and needs its own steps in the hosted stock test first. |
| Demo screencast (4.5.3) | Script in `LISTING_DRAFT.md` §14. The testing thread records it once #419 is on `main`. |
| Decide whether a daily re-read of each paying shop's plan is needed | Covers an `app_subscriptions/update` delivery that never arrives (an upgrade or downgrade then shows only once Billing is opened). The end of a cancelled plan is already re-read by the plan gate (R180-5). Revisit if missed subscription webhooks are seen now that the subscription is released; building it means a new scheduled job and one Partner API call per paying shop per day. |

## Blocked on the owner

Decided by the owner on 2026-12-11 (recorded in `DECISIONS.md`, "Owner launch decisions, 2026-12-11"). The app work for each is listed under In progress until it merges:

| Decision | What it means for the build |
|---|---|
| The launch version and listing include receiving, stocktakes and transfers | `FEATURE_RECEIPT_WRITES`, `FEATURE_STOCKTAKE_INVENTORY_WRITES` and `FEATURE_TRANSFER_WRITES` go on in the review and production builds once each feature's inventory write release gate has passed (`docs/product/06_ROADMAP_AND_RELEASE_GATES.md`: idempotency, audit, permission, partial failure, reconciliation, rollback or reversal, staging tests, kill switch). The decision did not waive the gates. The gate evidence for the three features is still owed (see In progress). They are off by default (`app/lib/feature-flags.server.ts`), so the owner sets them in each build's environment when deploying; with them off a reviewer cannot receive a purchase order, complete a stocktake or ship a transfer. |
| Transfers stay managed by the app | No native Shopify transfers and no `write_inventory_transfers` scope. Shipping and receiving move stock with `inventoryAdjustQuantities` under `write_inventory` (`app/services/transfers/`). |
| Drop the `write_products` scope | Done: the released configuration (`propo-2`, 2026-12-24) does not ask for it. A smaller scope list needs no merchant approval: each installed shop loses the scope the next time it opens the app, and `app/scopes_update` fires then (shopify.dev, Manage access scopes). Adding it back later would need approval. |
| Plan limits: enforce locations and active variants only | Users and reporting-history limits come off the Billing page for now. Over a limit (owner, 2026-12-16): new work is blocked until the store is back within its plan; records stay readable and exportable. |
| A lapsed plan may finish documents already in progress | For example receiving a transfer in transit or returning stock from a cancelled transfer. Nothing new can be started without an active plan. |
| A shop with no plan goes straight to Shopify's plan selection when the app opens | App Store requirement 1.2.2. On 2026-12-22 the owner limited this to a shop that never had a plan: one whose plan has ended opens on Home with a banner. |

Still open:

| Decision | Why it blocks |
|---|---|
| Days an uninstalled shop's data is kept: 28 days, chosen by the owner on 2026-12-25; the policy wording still goes to counsel | Shopify's API Terms (section 6.2.3) cap it below 30 days, and #154 makes 28 the default and the maximum. The privacy policy wording is counsel's (`OPEN_QUESTIONS.md` Q-008). |
| Whether order rows named in `customers/redact` are deleted | `DATA_DELETION.md`. Must match the privacy policy. |
| How long backups are kept | Shopify's API Terms (section 6.2.3) cover all copies of merchant data, so backups should expire within 30 days of an uninstall unless the law requires otherwise. Depends on the host; the privacy policy draft leaves it `OWNER TO FILL`. |
| Listing copy, screenshots, icon, support contact | The texts are ready to paste (`LISTING_DRAFT.md`, #427), the icon and four of six pictures are ready. The owner approves them, and enters what each plan includes under Top features: Shopify's plan page shows only names and prices until then. |
| Finishing after a plan lapses: should there be a time limit, and should closing short or cancelling a purchase order count as finishing (it does now, like transfers)? A receipt posted while lapsed cannot be reversed until a plan is active again | Today finishing stays open however long the plan has lapsed, and a shop over its limits can also finish (decisions 4 and 5 together). #232, #237 (R237-2). |
| Whether locations owned by a fulfillment service app count toward the location limit | They are not counted now, because the merchant cannot deactivate them (#228, R228-12). |

Steps only the owner can take:

| Step | Notes |
|---|---|
| Create the App Pricing plans in the Partner Dashboard | Done 2026-12-20: `essentials`, `growth` and `pro`, monthly with a yearly price and a 14-day trial, matching `app/billing/plans.ts`. Since July 2026 Shopify's reviewers no longer need a $0 plan. |
| Set `SHOPIFY_APP_HANDLE` in every environment | The billing page builds the plan-selection link from it. |
| Create a Partner API client and set `SHOPIFY_PARTNER_ORG_ID`, `SHOPIFY_PARTNER_API_ACCESS_TOKEN` and `SHOPIFY_APP_GID` on the web service | The client (Manage apps only) was created 2026-12-22; the three variables are set when the web service is created. Dev Dashboard, Organization settings, Users, Security, Partner API clients. Give it the Manage apps permission and nothing else: the token reads every shop's subscription in the Partner organization. `SHOPIFY_PARTNER_ORG_ID` is the Partner ID from the Partner Dashboard URL, not the organization ID in the Dev Dashboard URL. Without these the app reads the Admin API, which probably lists no App Pricing subscription, so every paying shop would be locked out (R-195). |
| Answer the nine protected customer data questions | `PROTECTED_CUSTOMER_DATA_ANSWERS.md` has an answer for each with the code behind it. Answers 1, 3, 5, 6 and 7 change if a feature starts storing customer fields. |
| Publish the privacy policy and terms; have counsel read them | `PRIVACY_POLICY_DRAFT.md` is an outline, not legal text. |
| Finish the production host and give the app its domain | The app runs on Railway at `app.propohq.com` since 2026-12-23 (web, worker, PostgreSQL 18 and Redis; the second release of that day is `main` at `3e216f1`), with the inventory write switches off. The static outbound addresses are on since 2026-12-24 and saved in the IP allowlist below since 2026-12-25. The released app configuration points at this host since 2026-12-24, but a signed-in check of the hosted app has not been run yet. Shop data erasure failed on PostgreSQL 18; PR 302 fixed it (on `main` through #310). |
| Deploy the app configuration (`shopify app deploy`) | Done on 2026-12-24 at about 14:03 UTC with the owner's approval, as version `propo-2` from `main` at `bd223a0`: the hosted address, the six scopes, the webhook subscriptions and the POS extension. `propo-1`, the version before it, is almost empty. The webhook subscriptions are declared in `shopify.app.toml`; if a later deploy uses another linked configuration file (for example `shopify.app.propo.toml` on the owner's computer, not in this repository), add the same subscriptions there first and remove `write_products` from its scopes. |
| Turn on the IP allowlist for the public app (Dev Dashboard, the app's settings) | Required for public apps (shopify.dev, "Restrict API access with an IP allowlist"). Without it Shopify blocks bulk operations, which the catalog sync uses (since 2026-11-12), keeps the app out of the App Store and off new installs (since 2026-11-20), and on 2027-01-15 revokes its API access and uninstalls it from every store. List the production host's egress IP addresses, or its ASN if they change, and any development tunnel used for testing. Then confirm a request from another address gets a 403. Turned on 2026-12-20 with a temporary list (the host's ASN, limited to the US, plus the owner's development address); the production host's five static egress addresses are saved in it since 2026-12-25. Still to do: the 403 check from another address, and removing any temporary entry that no test needs. |
| Keep bulk queries enabled for the public app | Dev Dashboard, Apps, ProPo, Settings, Access requests, "Enable bulk queries" ([documentation](https://shopify.dev/docs/apps/build/apis/graphql-admin/bulk-operations/queries)). The changelog names a second place: Partner Dashboard, Apps, ProPo, API access requests, "Run bulk operations", "Allow bulk queries". Required since 2026-11-07 for public apps ([changelog](https://shopify.dev/changelog/posts/partner-apps-must-enable-bulk-operations-before-use)). It must be on: the product sync and the first order import use `bulkOperationRunQuery`, and Shopify refuses it without that access. Bulk mutations can stay off, because ProPo never runs `bulkOperationRunMutation`. The access lapses after 31 days without use. Check it before the release and again just before submitting. |
| After the release, print one purchase order with a Polish or Turkish name | Papers print Latin, Greek and Cyrillic letters since #471, from fonts that ship with the app. This shows that the live server finds them. |
| After the release, import one large made-up Stocky file on the test store | A long import is answered after 20 seconds and goes on (#488). Only the live address shows that this holds behind Cloudflare, which gives up on a request after 125 seconds. |
| Add an emergency developer contact in the Partner account (4.5.6) | An email and a phone number. Not checked by anyone yet. |
| Allow one free test plan choice on the test store (1.2.2, 1.2.3) | Choosing, changing and cancelling a plan has never been seen. Shopify lets a development store of the same Partner organization pick any plan at no charge. The plans also carry the mark "Free for partners and developers" since 2026-12-25. Steps for both ways Shopify may treat the store, and how to check for $0 before each approval: `PLAN_TEST.md`. |
| Run `shopify app security check` before submitting | Shopify's CLI check of its security practices. Expiring offline access tokens, which public apps need by 2027-01-01, are already on (`future.expiringOfflineAccessTokens` in `app/shopify.server.ts`). |
| Complete identity verification in the Partner account | Required for every developer who submits a new app, under Shopify's submission rules of 2026-11-10 ([changelog](https://shopify.dev/changelog/posts/shopify-app-store-submission-requirements-build-grow-then-expand)). Done from the Partner account before submitting. The owner reported on 2026-12-22 that both the business details and the identity verification are done; nobody has checked the dashboard yet. |
| Submit the listing | After everything above. |

Shopify's submission rules of 2026-11-10 (same changelog, checked 2026-12-22):

- A rejected app waits before it can be resubmitted, and the wait gets longer with each repeated rejection. The post gives no durations; it points to the "App submission paused" section of the review guide. Submit only when every row above is done, and fix all review feedback before resubmitting.
- An app with zero installs six months after listing is removed from the App Store automatically. Line up pilot installs for launch.
- The minimum of 10 installs on full-priced Shopify stores applies before a developer lists an additional app. It does not apply to ProPo, IVYY's first App Store listing.

## Deployment requirements

For whoever sets up the production host. The host is Railway, and the app has run there since 2026-12-23; `../operations/RAILWAY_DEPLOYMENT.md` has its services, variables and the deploy steps.

- Three processes from one image: web (`npm start`), worker (`npm run worker`), and a release step run once per deploy with migration credentials. The runtime containers get the runtime database credentials only.
- Release step: `npm run release`. It runs `npx prisma migrate deploy`, then the commands `.github/workflows/ci.yml` runs after it, in the same order (`tenant:indexes:apply`, `tenant:roles:provision`, `tenant:enforcement:apply`, `sync:roles:provision`, each with `-- --apply`), then the verifiers, and stops at the first failure. The `release` target of the `Dockerfile` runs it; `Dockerfile.release` is the same step for a host that cannot build a named target.
- `tenant:enforcement:apply` takes away all runtime database access for a second or more on every run, even when it has nothing to install (OPEN-16, P3). Run it only in the release step while web and worker are drained or stopped, never against a database that is serving traffic; `npm run release` refuses to run while either is connected. This is the owner's decision of 2026-11-25, recorded in the security attack test report and risk R-204.
- The release step, role provisioning included, runs as a migration owner that is not a superuser: `stocky_migration` on Railway (#318). A superuser creates that owner once, before the first release; the Railway page has the details.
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
