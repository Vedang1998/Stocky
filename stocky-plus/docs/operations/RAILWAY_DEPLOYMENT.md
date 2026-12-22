# Deploying ProPo on Railway

How the production host is laid out and how a deploy is run. Nothing has been deployed yet. Since 2026-12-22 the Railway project holds the `web`, `worker` and `release` services with the settings and variables below and no source connected, beside PostgreSQL and Redis. A deploy needs the owner's approval each time until he says otherwise.

Railway reads none of this from the repository. Its `railway.json` / `railway.toml` support is deprecated and new services cannot use it, so the settings below are entered on each service (dashboard or the Railway connector) and this page is the record of them. Change the page in the same pull request as any change to how the app is started or released.

## Services

All in one project and one environment (`production`), in the region of the database. Web, worker and release build from this repository with root directory `/stocky-plus`, pinned to a commit rather than following `main`, so a merge never deploys by itself.

| Service | Built from | Start command | Settings |
|---|---|---|---|
| `web` | `Dockerfile` | `npm run start` (the image default; do not override, issue #107) | Public domain `app.propohq.com`. Healthcheck path `/` (a static page that needs no database). Restart on failure. Static outbound IPs on. |
| `worker` | `Dockerfile` | `npm run worker` | No public domain. One replica only (`STOCKY_DISPATCHER_PROCESS_COUNT=1`). Restart on failure. Static outbound IPs on. |
| `release` | `Dockerfile.release` | `npm run release` (the image default) | No public domain. Restart policy Never: it runs once per deploy and exits. |
| `Postgres` | Railway PostgreSQL 18 template | | Volume with daily backups. No public TCP proxy. |
| `Redis` | Railway Redis template | | Volume. No public TCP proxy. |

Railway builds only the last stage of a Dockerfile, which is why the release step has its own file instead of the `release` target of `Dockerfile`.

## Variables

Names and where each value comes from. Values are entered in Railway by the owner or generated there; none is written in this repository, a pull request, an issue or a chat. Seal every secret once it is set (a sealed value can still be replaced, never read back).

Shared by the environment (generate each with `openssl rand -hex 32`, which is safe inside a URL):

- `STOCKY_RUNTIME_ROLE_PASSWORD`, `STOCKY_CONTROL_PLANE_ROLE_PASSWORD`: the passwords the two app roles are created with. The release reads them only when it creates a role, which is the first release on a database. Changing one here later does not change the role; see "Changing a role password". That first release sends each password to PostgreSQL inside its `CREATE ROLE` statement, so leave `log_statement` at its default `none` on the Postgres service until both roles exist; if the release fails while creating a role, treat the PostgreSQL log as holding that password and change it.
- `TENANT_JOB_ENVELOPE_SECRET`, `SESSION_TOKEN_ENCRYPTION_KEY`, `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`: one value each, read by `web` and `worker` (generation in the table below).

A service reads a shared variable through a reference, `${{shared.NAME}}`, either as the whole value or inside a URL. The services were given their references before the values existed, so check that all six shared variables are present before the first deploy.

`release`:

| Variable | Value |
|---|---|
| `DATABASE_MIGRATION_URL` | The migration owner's direct connection, in the URL form below. See "Migration owner". |
| `STOCKY_RUNTIME_ROLE_PASSWORD`, `STOCKY_CONTROL_PLANE_ROLE_PASSWORD` | References to the shared variables. |
| `STOCKY_REQUIRE_NONSUPERUSER_OWNER` | `1`. The verifiers then fail if the migration owner is a superuser. |

`web` and `worker`:

| Variable | Value |
|---|---|
| `NODE_ENV` | `production` |
| `DATABASE_RUNTIME_URL` | `stocky_runtime` with the shared runtime password, in the URL form below, plus the pool size for the service (see "Connection pools"). |
| `DATABASE_CONTROL_PLANE_URL` | `stocky_control_plane` with the shared control-plane password, same form, plus its pool size. |
| `REDIS_URL` | `${{Redis.REDIS_URL}}?family=0`. Railway's private network needs `family=0` for this Redis client; without it the host name does not resolve. |
| `STOCKY_REQUIRE_RUNTIME_DB_URL` | `1`. The app refuses to start without `DATABASE_RUNTIME_URL` instead of falling back to another URL. Production mode does the same; this keeps it true if `NODE_ENV` is ever wrong. |
| `TENANT_JOB_ENVELOPE_SECRET` | `openssl rand -base64 48`. Reference to the shared variable. |
| `SESSION_TOKEN_ENCRYPTION_KEY` | `openssl rand -base64 32`. Reference to the shared variable. |
| `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET` | The ProPo app's client credentials (Dev Dashboard). References to the shared variables. |
| `SCOPES`, `SHOPIFY_APP_HANDLE` | As in the deployed app configuration. |
| `SHOPIFY_APP_URL` | `https://app.propohq.com` |
| `FEATURE_*` | All `false` for the first deploy. `FEATURE_RECEIPT_WRITES`, `FEATURE_STOCKTAKE_INVENTORY_WRITES` and `FEATURE_TRANSFER_WRITES` go on for the App Store review build, after a healthy first deploy (owner's decision of 2026-12-11). `FEATURE_COST_SYNC` stays off. |
| `PRIVACY_UNINSTALLED_RETENTION_DAYS` and the rest | As listed in `.env.example`. Leave `STOCKY_DEV_PLAN_OVERRIDE` unset. |

`worker` also needs `STOCKY_DISPATCHER_PROCESS_COUNT=1`. `web` also needs `PORT=3000` (the port its domain targets), `SHOPIFY_PARTNER_ORG_ID`, `SHOPIFY_PARTNER_API_ACCESS_TOKEN` and `SHOPIFY_APP_GID` for billing (see `../app-store/APP_STORE_READINESS.md`). Neither service gets `DATABASE_URL`, `DATABASE_MIGRATION_URL` or a role password: the migration credentials exist on `release` only. `release` holds the migration owner's password in a variable of its own, `STOCKY_MIGRATION_OWNER_PASSWORD` (`openssl rand -hex 32`), and its `DATABASE_MIGRATION_URL` reads it as `${{STOCKY_MIGRATION_OWNER_PASSWORD}}`. It is not a shared variable, so `web` and `worker` cannot reference it.

Leave `STOCKY_RUNTIME_ROLE` and `STOCKY_CONTROL_PLANE_ROLE` unset everywhere. They rename the two app roles, and the release looks for connected sessions under the names its own service is given: a name set on `web` or `worker` but not on `release` would let the release run while the app is serving.

### Database URL form

```
postgresql://ROLE:PASSWORD@${{Postgres.PGHOST}}:${{Postgres.PGPORT}}/${{Postgres.PGDATABASE}}?sslmode=require&uselibpqcompat=true
```

Railway's PostgreSQL serves a self-signed certificate. With `sslmode=require` alone the `pg` driver (the release tooling) rejects it, while Prisma (web and worker) accepts it; `uselibpqcompat=true` makes `pg` treat `require` as libpq does: encrypted, certificate not verified. Both then connect over TLS, and one form serves every URL. The connection never leaves Railway's private network. Redis has no TLS on that network; its URL stays `redis://`.

### Connection pools

Each web or worker process opens two pools, one per role. The repository sets no size, and Prisma's default is twice the CPU count plus one per pool, which depends on what the host reports. Set it in the URL with `&connection_limit=N`:

| Service | `DATABASE_RUNTIME_URL` | `DATABASE_CONTROL_PLANE_URL` |
|---|---|---|
| `web` | 20 | 5 |
| `worker` | 10 | 10 |

Reasoning. Railway's PostgreSQL allows 100 connections and keeps 3 for superusers, so 97 are usable. The sizes above take 45, which leaves room for a second web replica (25), the release step, Railway's own monitoring session and an operator, with about 20 spare. The worker runs at most 6 jobs at once (5 webhook, 1 scheduled) beside five maintenance loops, and both use both roles, so 10 each. Web gets the larger runtime pool because a long purchase order transaction holds one connection for its whole run and every request waiting behind it holds another (R301-2); with 20, a few such orders do not starve other shops. A request that cannot get a connection within Prisma's default 10 seconds fails rather than queueing without limit.

Before adding web replicas or raising worker concurrency, redo the sum: every replica brings both pools. Raising `max_connections` costs memory per connection; a pooler in front of the database is not an option for the release step, which refuses pooler URLs.

## Deploying

A deploy is these steps in this order, at one commit. The order is the owner's decision of 2026-11-25 (OPEN-16, risk R-204): the release step takes runtime database access away for a second or more, so the app is stopped while it runs.

1. Stop `web` and `worker` (remove their active deployments).
2. Deploy `release` at the commit and wait for it to finish. It must end with `{"event":"release_finished","steps":13}` and exit 0.
3. Deploy `worker`, then `web`, at the same commit.
4. Check `https://app.propohq.com/` answers 200, the worker log shows `Workers running`, and neither log shows an error.

The app is down between steps 1 and 3; the release itself took about 40 seconds against an empty PostgreSQL 18. Shopify retries webhooks that arrive meanwhile.

The first deploy is the same without step 1. Before it: the variables above are set, and `app.propohq.com` is registered on `web` and its DNS record is in place.

### What the release step does

`npm run release` (`scripts/release/`) runs `prisma migrate deploy`, `tenant:indexes:apply`, `tenant:indexes:verify`, `tenant:roles:provision`, `tenant:enforcement:preflight`, `tenant:enforcement:apply`, `sync:roles:provision`, then the six verifiers (`tenant:roles:verify`, `tenant:rls:verify`, `tenant:immutability:verify`, `tenant:enforcement:verify`, `tenant:enforcement:drift`, `sync:roles:verify`). The steps that change the database are in the order CI runs them on every push. The verifiers differ from CI in one way: CI runs the tenant verifiers before `sync:roles:provision`, the release runs all six after it, so they judge the database the app is about to use. It stops at the first step that fails and exits 1. Every step is safe to repeat, so after a failure fix the cause and run the whole step again.

It refuses to start, and refuses to reach enforcement apply, while a session of `stocky_runtime` or `stocky_control_plane` is connected to the database. It waits up to 30 seconds for connections that are still closing, then exits 1 with `release_blocked_app_connected`. If that happens, a web or worker deployment is still running. A refusal at the first step has changed nothing. A refusal at enforcement apply leaves the migrations, indexes and role grants before it applied; stop the app and run the release again, which is safe.

The check is a look, not a lock: nothing stops a web or worker deployment that starts after the second look, so the order in "Deploying" is what protects. That is enough while a person runs each deploy. Before deploys are automated, the release has to hold the app out itself, for example by taking away the two roles' right to connect while it runs.

Deploy notes that say "run `tenant:enforcement:apply` and `sync:roles:provision` after migration X" need nothing extra: every release runs both.

### When a deploy goes wrong

- `release` failed: `web` and `worker` are still stopped. Read its log, fix, run it again. Do not start the app on a database the release did not finish on.
- `web` or `worker` fails after a good release: redeploy the previous commit's image only if that commit has the same migrations. Migrations are not reversed; a commit that needs a schema change undone needs a new migration.
- Data loss or a bad migration: restore the PostgreSQL volume from a backup (below), then run the release for the commit that matches it.

## Migration owner

The release runs as a migration owner that is not a superuser, as `../phases/phase-1/PR3_DATABASE_ENFORCEMENT_RUNBOOK.md` requires; its section "Migration owner that is not a superuser" has the detail. CI runs `npm run release` twice as such an owner on every full run (`non-superuser-owner-release.test.ts`).

Set the owner up once, before the first release, while the database is still empty. Connected with `psql` as Railway's `postgres` superuser:

```sql
CREATE ROLE stocky_migration LOGIN NOSUPERUSER NOCREATEDB CREATEROLE NOBYPASSRLS NOINHERIT;
\password stocky_migration
ALTER DATABASE railway OWNER TO stocky_migration;
```

`\password` asks for the password (`openssl rand -hex 32`) and sends only its hash. `railway` is the database name in `${{Postgres.PGDATABASE}}`. Schema `public` belongs to whoever owns the database, so it needs no statement of its own.

Then, on `release`: `DATABASE_MIGRATION_URL` is `stocky_migration` with that password, in the URL form above, and `STOCKY_REQUIRE_NONSUPERUSER_OWNER=1`. Nothing in the release command changes. The first release creates `stocky_runtime`, `stocky_control_plane` and the two function-owner roles as that owner. The `postgres` superuser is not used again and its URL is on no service.

A database that a superuser has already released holds tables, functions and roles the new owner neither owns nor administers. Moving it is a longer job than the three statements above (every object changes owner, and each of the four roles needs the one-time grant in the PR3 runbook). Do not start the first production release as `postgres` and plan to narrow it later.

A migration that replaces `stocky_privacy_erase_shop_batch` or `stocky_has_application_receipt` after the first release wraps its statements in the two blocks the PR3 runbook gives under "A later migration that changes a handed-over function".

## PostgreSQL 18

Railway runs PostgreSQL 18 and Redis 8. CI runs its jobs on PostgreSQL 16 and Redis 7, and two more jobs that CI Gate requires on PostgreSQL 18 and Redis 8.2: they apply the release's steps, run its verifiers and run the four database suites whole. Also checked by hand against a local PostgreSQL 18.7 (2026-12-22):

- The release step passes on an empty database and again on the result, over TLS, from the `Dockerfile.release` image.
- `connection_limit` in the URL caps Prisma's pool alongside the TLS parameters (12 concurrent statements: 9 sessions on a 4-CPU machine without it, 3 with `connection_limit=3`).
- Web and worker start in production mode on the released database with the restricted roles, from the `Dockerfile` image, connected over TLS.
- The release refuses while that web and worker run and passes once they are stopped.
- `test:db-isolation` 379 of 379, `test:tenant-access` 835 of 835, `test:migrations` 1,279 passed and 2 skipped.
- `test:sync-integration` found one defect: shop data erasure failed on 18 because it reports a refused `ON DELETE RESTRICT` delete as `restrict_violation` (23001), not `foreign_key_violation` (23503). Fixed by migration `20261222060000_privacy_erasure_restrict_violation`; do not deploy a commit without it.

CI repeats the suites on 18 on every full run, so a deploy needs no repeat by hand. CI does not build the release image or connect over TLS: repeat the first check when `Dockerfile.release` or the database URL form changes.

## Backups and retention

- The daily schedule keeps each backup 6 days. Uninstalled shops are erased on day 28 (`PRIVACY_UNINSTALLED_RETENTION_DAYS`), so the last backup holding an erased shop is gone about day 34. Whether the 30-day rule covers backups is a question for counsel (`../app-store/PRIVACY_POLICY_DRAFT.md`).
- Do not add weekly or monthly schedules, lock a backup or take a manual one once merchants are installed: those live past the erasure deadline. Manual backups never expire. A manual backup taken before a risky release is deleted once the release is confirmed.
- Before go-live, delete the manual backup taken on 2026-12-11 (empty database, no expiry).
- Redis saves to its volume every 60 seconds when something changed. A Redis crash can lose queued jobs from the last minute; they are re-queued from PostgreSQL by the stranded-job recovery.

## Outbound IPs and the Shopify allowlist

Shopify requires an IP allowlist for the app, and it is enforced. Turn Static Outbound IPs on for `web` and `worker` (service Settings, Networking; Pro plan), redeploy both, and put the addresses shown there on the allowlist in the Dev Dashboard before removing the temporary entries. The addresses belong to the region: moving a service to another region changes them.

## Changing a role password

The release never changes the password of a role that exists, so a new value in the shared variable alone does nothing to the database: web and worker would be redeployed with a password the role does not have, and neither could sign in. Change the role first:

1. Generate the new password (`openssl rand -hex 32`).
2. Connect with `psql` as the migration owner and run `\password stocky_runtime` (or `\password stocky_control_plane`). It asks for the password twice and sends only its hash, so the password does not reach the database log. Sessions that are already open stay open; new ones need the new password from this moment.
3. Put the same value in the shared variable in Railway.
4. Redeploy `worker`, then `web`.

Between steps 2 and 4 the running app can lose the ability to open new connections, so do the four steps together. To check afterwards: the worker log shows `Workers running`, and neither log shows a password authentication failure (PostgreSQL error `28P01`).

## Session token key rotation

`SESSION_TOKEN_ENCRYPTION_KEY` is set before the first install, so the first deploy has nothing to re-encrypt. To rotate: put the new key in front of the old one on `web` and `worker`, redeploy, then run `npm run session-tokens:reencrypt` once in a container with the web variables. It is safe while the app serves. Remove the old key only after a run reports nothing rewritten and nothing unreadable.

## Not done by this page

`shopify app deploy` (the app configuration: URLs, scopes, webhook subscriptions) is a separate owner step and is what lets merchants reach the deployed app. Rate limiting is left to the hosting edge (R-190).
