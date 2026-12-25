# Deploying ProPo on Railway

How the production host is laid out and how a deploy is run. The app has been deployed twice, both on 2026-12-23, and redeployed once since (see "Deploy record"); `https://app.propohq.com/` serves it. No store is installed, and merchants cannot reach it until the app configuration is deployed (see "Not done by this page"). The Railway project holds the `web`, `worker` and `release` services with the settings and variables below, beside PostgreSQL and Redis. A deploy needs the owner's approval each time until he says otherwise.

Railway reads none of this from the repository. Its `railway.json` / `railway.toml` support is deprecated and new services cannot use it, so the settings below are entered on each service (dashboard or the Railway connector) and this page is the record of them. Change the page in the same pull request as any change to how the app is started or released.

## Services

All in one project and one environment (`production`), in the region of the database. Web, worker and release build from this repository with root directory `/stocky-plus`, pinned to a commit rather than following `main`, so a merge never deploys by itself.

| Service | Built from | Start command | Settings |
|---|---|---|---|
| `web` | `Dockerfile` | `npm run start` (the image default; issue #107). The only other value it ever holds is the stand-in while the app is stopped for a release | Public domain `app.propohq.com`. Healthcheck path `/` (a static page that needs no database). Restart on failure. Static outbound IPs on (see "Outbound IPs and the Shopify allowlist"). |
| `worker` | `Dockerfile` | `npm run worker` | No public domain. One replica only (`STOCKY_DISPATCHER_PROCESS_COUNT=1`, see "One worker"). Restart on failure. Static outbound IPs on. |
| `release` | `Dockerfile.release` | `npm run release` (the image default) | No public domain. Restart policy Never: it runs once per deploy and exits. |
| `Postgres` | Railway PostgreSQL 18 template | | Volume with daily backups. No public TCP proxy. |
| `Redis` | Railway Redis template | | Volume. No public TCP proxy. |

Railway builds only the last stage of a Dockerfile, which is why the release step has its own file instead of the `release` target of `Dockerfile`. The Dockerfile path is entered on all three services (`Dockerfile` on `web` and `worker`, `Dockerfile.release` on `release`). Since the second deploy `web` has its start command entered too, as the same `npm run start` the image defaults to (see "Stopping web and worker").

## Variables

Names and where each value comes from. Values are entered in Railway by the owner or generated there; none is written in this repository, a pull request, an issue or a chat. Seal every secret once it is set (a sealed value can still be replaced, never read back).

Shared by the environment (the two passwords are 64 hex characters, which is safe inside a URL; see "Generated values"):

- `STOCKY_RUNTIME_ROLE_PASSWORD`, `STOCKY_CONTROL_PLANE_ROLE_PASSWORD`: the passwords the two app roles are created with. The release reads them only when it creates a role, which is the first release on a database. Changing one here later does not change the role; see "Changing a role password". That first release sends PostgreSQL a SCRAM-SHA-256 verifier computed from each password, never the password itself (`scripts/tenant-enforcement/role-password.ts`), so the statement text that the server log and `pg_stat_statements` keep does not let anyone log in. The first release must therefore run from a commit that contains that file (main since #378). A role password that is empty or holds anything but printable ASCII stops the release before the role is created.
- `TENANT_JOB_ENVELOPE_SECRET`, `SESSION_TOKEN_ENCRYPTION_KEY`, `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`: one value each, read by `web` and `worker` (generation in the table below).

A service reads a shared variable through a reference, `${{shared.NAME}}`, either as the whole value or inside a URL. The services were given their references before the values existed, so check that all six shared variables are present before the first deploy. The four generated ones have been present since 2026-12-22; the two Shopify ones are entered by the owner.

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
| `TENANT_JOB_ENVELOPE_SECRET` | At least 32 bytes. Reference to the shared variable. |
| `SESSION_TOKEN_ENCRYPTION_KEY` | Exactly 32 bytes in canonical base64 (44 characters). Reference to the shared variable. |
| `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET` | The ProPo app's client credentials (Dev Dashboard). References to the shared variables. |
| `PRIVACY_POLICY_URL`, `TERMS_OF_SERVICE_URL` | `web` only. The https addresses of the published privacy policy and terms. Leave each one empty until its page is online: Settings then does not link to it. No new release is needed to set them. |
| `SCOPES`, `SHOPIFY_APP_HANDLE` | As in the deployed app configuration. |
| `SHOPIFY_APP_URL` | `https://app.propohq.com` |
| `FEATURE_*` | All six are entered as `false` on both services, and were set so again before the second deploy. Railway does not show a variable's value once it is set, so this rests on those set calls having succeeded; the six names are in both services' variable lists. `FEATURE_RECEIPT_WRITES`, `FEATURE_STOCKTAKE_INVENTORY_WRITES` and `FEATURE_TRANSFER_WRITES` go on for the App Store review build (owner's decision of 2026-12-11). `FEATURE_COST_SYNC` stays off. |
| `FEATURE_PR5_ABSENCE_TOMBSTONE` | Whether products, variants, locations and stock levels that Shopify deleted leave ProPo's lists. It writes nothing to Shopify. `false` until the owner has agreed to turn it on (#394), then `true` on `worker`, which does the removing. Only `1`, `true`, `yes` and `on` turn it on; any other value, also a blank one or a typing error, means off. Setting it back to `false` and restarting `worker` stops further removals; Home then says that deleted products may still be listed. When at least 250 things of one kind, and at least 2% of that kind, are missing at once (so 250 of 5,000 variants, but 960 of 48,000), they stay listed until a second sync, begun at least an hour after the first ended, misses them too and the counts agree. |
| `PRIVACY_UNINSTALLED_RETENTION_DAYS` and the rest | As listed in `.env.example`. Leave `STOCKY_DEV_PLAN_OVERRIDE` unset. |

`worker` also needs `STOCKY_DISPATCHER_PROCESS_COUNT=1`. `web` also needs `PORT=3000` (the port its domain targets), `SHOPIFY_PARTNER_ORG_ID`, `SHOPIFY_PARTNER_API_ACCESS_TOKEN` and `SHOPIFY_APP_GID` for billing (see `../app-store/APP_STORE_READINESS.md`). Neither service gets `DATABASE_URL`, `DATABASE_MIGRATION_URL` or a role password: the migration credentials exist on `release` only. `release` holds the migration owner's password in a variable of its own, `STOCKY_MIGRATION_OWNER_PASSWORD` (64 hex characters), and its `DATABASE_MIGRATION_URL` reads it as `${{STOCKY_MIGRATION_OWNER_PASSWORD}}`. `web` and `worker` hold no reference to it. Railway would let them: any service can read another service's variable as `${{release.NAME}}`, which is how the owner set-up job got the password. Before a deploy, check that neither service has a variable referencing `release`.

Leave `STOCKY_RUNTIME_ROLE` and `STOCKY_CONTROL_PLANE_ROLE` unset everywhere. They rename the two app roles, and the release looks for connected sessions under the names its own service is given: a name set on `web` or `worker` but not on `release` would let the release run while the app is serving.

### Generated values

The five random values were generated on 2026-12-22 by Railway itself, with its `secret()` template function in the variable's value, so no person or tool has seen them. Railway's documentation does not name the generator behind the function, so the strength of the values rests on Railway. Railway generates the value once, when the variable is set, and kept it through later variable changes and deployments (checked on a throwaway service before the real values were set).

| Variable | Value as entered |
|---|---|
| `STOCKY_RUNTIME_ROLE_PASSWORD`, `STOCKY_CONTROL_PLANE_ROLE_PASSWORD` (shared), `STOCKY_MIGRATION_OWNER_PASSWORD` (`release`) | `${{secret(64, "abcdef0123456789")}}` |
| `TENANT_JOB_ENVELOPE_SECRET` (shared) | `${{secret(64, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/")}}` |
| `SESSION_TOKEN_ENCRYPTION_KEY` (shared) | `${{secret(42, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/")}}${{secret(1, "AEIMQUYcgkosw048")}}=` |

The session token key is refused unless it is canonical base64 of exactly 32 bytes. 43 characters and one `=` carry 32 bytes only when the 43rd character has its two low bits clear, which is what the second, 16-character alphabet guarantees.

They were checked without being read: a one-time job that referenced them printed only lengths and yes or no (three passwords of 64 hex characters and all different, the envelope secret 64 characters, the key 44 characters decoding to 32 bytes and canonical, and every service's reference and database URL resolving to the same values in the expected form). Do the same after replacing one; the connector and the dashboard should not be used to read a value back. An equivalent by hand is `openssl rand -hex 32` for a password and `openssl rand -base64 32` for the key.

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

Reasoning. Railway's PostgreSQL allows 100 connections and keeps 3 for superusers, so 97 are usable. The sizes above take 45, which leaves room for a second web replica (25), the release step, Railway's own monitoring session and an operator, with about 20 spare. The worker runs at most 7 jobs at once (5 webhook, 1 product or stock sync, 1 order import) beside five maintenance loops, and both use both roles, so 10 each. Web gets the larger runtime pool because a long purchase order transaction holds one connection for its whole run and every request waiting behind it holds another (R301-2); with 20, a few such orders do not starve other shops. A request that cannot get a connection within Prisma's default 10 seconds fails rather than queueing without limit.

Before adding web replicas or raising worker concurrency, redo the sum: every replica brings both pools. Raising `max_connections` costs memory per connection; a pooler in front of the database is not an option for the release step, which refuses pooler URLs.

## Deploying

A deploy is these steps in this order, at one commit. The order is the owner's decision of 2026-11-25 (OPEN-16, risk R-204): the release step takes runtime database access away for a second or more, so the app is stopped while it runs.

1. Check that no import from Stocky is running, then stop `web` and `worker` (see "Stopping web and worker"). Stopping `web` ends a running import partway; the merchant is told and can import the same file again.
2. Deploy `release` at the commit and wait for it to finish. It must end with `{"event":"release_finished","steps":13}` and exit 0.
3. Deploy `worker`, wait for `Workers running`, then deploy `web`, at the same commit.
4. Check `https://app.propohq.com/` answers 200, the worker log shows `Workers running`, and neither log shows an error. Once #505 is in the release, every store whose nightly slot (03:00 to 05:00 local time) has already passed that day starts its full read of products, places and stock as soon as the worker runs. Many syncs right after a daytime release are therefore expected; they wait behind other work.

The app is down between steps 1 and 3; the release itself took about 40 seconds against an empty PostgreSQL 18. Shopify retries a webhook that is not answered with a 2xx status, up to 8 times over 4 hours, so webhooks that arrive meanwhile are not lost as long as nothing answers them with 200. That is a condition on how the app is stopped (next section).

The first deploy is the same without step 1. Before it: the variables above are set, and `app.propohq.com` is registered on `web` and its DNS record is in place.

Deploying a service at a commit means connecting its source again with that commit pinned (repository, branch `main`, the full commit SHA). Railway builds and deploys at once; nothing else is needed, and a later push to `main` deploys nothing. Before a deploy, check the commit on GitHub: it is on `main`, CI Gate passed on it or on a head with the same tree, and whether it adds a migration.

Reading the logs: the release prints one JSON object per line, and Railway files such a line under the log entry's attributes and leaves its message empty. A text search for `release_finished` finds nothing. Ask for the attributes column, or read the log in the dashboard.

### Stopping web and worker

Stopping means no process of the app holds a database session, which the release checks for itself (below). Two ways:

- In the dashboard, open the service's active deployment and choose Remove; or `railway down` with the CLI. This is the plain way and needs a person signed in to Railway.
- Through the Railway connector, which has no call that removes a deployment: give the service a start command that runs nothing of the app, and deploy it at the commit that is already running. Used on 2026-12-23:
  - `worker`: `sh -c 'echo "worker stopped for a release"; exec tail -f /dev/null'`
  - `web`: `sh -c 'node -e "require(\"http\").createServer((q,s)=>{const up=q.method===\"GET\"&&q.url===\"/\";s.writeHead(up?200:503,{\"content-type\":\"text/plain\",\"retry-after\":\"300\"});s.end(\"ProPo is being updated. Back in a few minutes.\")}).listen(3000)"'`. It answers 200 to `GET /` only, which keeps the health check passing and shows a visitor one line of text, and 503 to everything else, so Shopify retries a webhook sent to it.

  The `web` stand-in used on 2026-12-23 was a simpler one that answered 200 to every request, webhook paths included. Shopify would have counted a webhook as delivered and not sent it again. No store was installed, so none was lost; do not use that form. The command above was run outside Railway only (`GET /` 200; `HEAD /`, `GET /app`, `POST /webhooks/app/uninstalled` and `POST /` 503). At the next deploy that uses it, check that a `POST` to a webhook path on `https://app.propohq.com` answers 503 while it is up.

  Railway replaces the running deployment once the new one is up, so the app's processes are gone when both stand-in deployments show as active and the old ones as removed. Then run the release. Before step 3, put the start commands back (`npm run worker`, `npm run start`) and read the service settings to confirm; a deployment keeps the start command it was created with, so a stand-in left in place deploys a service that does nothing.

With the second way the site showed the one-line page for 21 minutes on 2026-12-23. From a deployment being created to the service running took 42 seconds for `web` and a little over two minutes each for `release` and `worker` (deployment list and logs); most of the 21 minutes was the wait between checks by hand. With the dashboard's Remove the service has no deployment at all; what Railway then answers for the domain is not measured, and it must not be a 200. Neither way lets the release start early: it refuses while the app is connected.

### One worker

`worker` runs as one replica, always. The connection pools are sized for one worker process (see "Connection pools"), and `STOCKY_DISPATCHER_PROCESS_COUNT=1` tells the dispatcher the same. Railway starts a new deployment before it stops the old one, so redeploying `worker` in place runs two workers for a few seconds; the deploy order above does not, because the worker is stopped first. To redeploy the worker alone, with no release (a changed variable or setting), stop it with the stand-in start command first, wait until the old deployment shows as removed, then put `npm run worker` back and deploy; on 2026-12-24 that left the app without a worker for about four minutes. `web` may be redeployed in place when no import from Stocky is running: two web processes for a few seconds fit the connection budget. Do not stop, restart or redeploy the worker in any other way than these two. No store is installed yet, so no job can be running when it stops; once stores are installed, a job cut off by a stop is taken back by the next worker when its 60-second lease has run out (the expired-attempt recovery that came with #366).

### One web process

`web` stays at one replica for now, although the connection budget has room for a second one. Two things are kept in the memory of the web process: the turns that let one large upload be read at a time (#327), and which import from Stocky is running (#488). With two replicas, two large uploads could be read at once, and a page could say that an import stopped while the other replica is still working on it. For the same reason, check that no import is running before `web` is restarted or redeployed. One is running when a shop's latest `stocky_import.*` purchasing event is `stocky_import.started` and only minutes old. A second replica first needs both kept in the database or Redis.

### What the release step does

`npm run release` (`scripts/release/`) runs `prisma migrate deploy`, `tenant:indexes:apply`, `tenant:indexes:verify`, `tenant:roles:provision`, `tenant:enforcement:preflight`, `tenant:enforcement:apply`, `sync:roles:provision`, then the six verifiers (`tenant:roles:verify`, `tenant:rls:verify`, `tenant:immutability:verify`, `tenant:enforcement:verify`, `tenant:enforcement:drift`, `sync:roles:verify`). The steps that change the database are in the order CI runs them on every push. The verifiers differ from CI in one way: CI runs the tenant verifiers before `sync:roles:provision`, the release runs all six after it, so they judge the database the app is about to use. It stops at the first step that fails and exits 1. Every step is safe to repeat, so after a failure fix the cause and run the whole step again.

It refuses to start, and refuses to reach enforcement apply, while a session of `stocky_runtime` or `stocky_control_plane` is connected to the database. It waits up to 30 seconds for connections that are still closing, then exits 1 with `release_blocked_app_connected`. If that happens, a web or worker deployment is still running. A refusal at the first step has changed nothing. A refusal at enforcement apply leaves the migrations, indexes and role grants before it applied; stop the app and run the release again, which is safe.

The check is a look, not a lock: nothing stops a web or worker deployment that starts after the second look, so the order in "Deploying" is what protects. That is enough while a person runs each deploy. Before deploys are automated, the release has to hold the app out itself, for example by taking away the two roles' right to connect while it runs.

Deploy notes that say "run `tenant:enforcement:apply` and `sync:roles:provision` after migration X" need nothing extra: every release runs both.

### When a deploy goes wrong

- `release` failed: `web` and `worker` are still stopped. Read its log, fix, run it again. Do not start the app on a database the release did not finish on.
- `web` or `worker` fails after a good release: redeploy the previous commit's image only if that commit has the same migrations. Migrations are not reversed; a commit that needs a schema change undone needs a new migration.
- Data loss or a bad migration: restore the PostgreSQL volume from a backup (below), then run the release for the commit that matches it.

### Deploy record

| Date (UTC) | Commit | Release finished | Worker up | Web healthy | Checked from outside |
|---|---|---|---|---|---|
| 2026-12-23 | `cfbb375` (#378) | 11:53:50, 13 steps | 12:03:04 | 12:09:46 | `/` 200, `/auth/login` 200, `/app` 410 to `curl`, certificate valid |
| 2026-12-23 | `3e216f1` (#383, with the catalog sync change #366) | 16:57:17, 13 steps | 17:04:28 | 17:09:35 | the same |

On 2026-12-24 both services were deployed once more at `3e216f1`, without a release because nothing in the database changes, so that they send from their static outbound addresses: `worker` was stopped with its stand-in start command (the app's worker gone at 02:47:13), then started again (`Workers running` at 02:51:27), and `web` was redeployed in place. Its log shows the health check on `/` answered 200 about every 30 seconds across the change, with no failed answer; no visitor's request arrived in those minutes, so more than that is not measured. Checked from outside at 02:56: the same three answers.

All of these ran with one worker replica and every `FEATURE_*` variable entered as `false` (see the variables table for what that rests on). The first had nothing to stop. The second stopped `web` and `worker` with the stand-in start commands at 16:48; its commit adds no migration. `/app` answers 410 to plain `curl` and 200 to `curl` sending a browser's user agent (measured after the second deploy): the app turns away what it takes for a bot. During the first release the `Postgres` service log showed 29 notices about role membership and no password.

### Seen in a deploy and expected

- `web` and `worker` load React Router's development build although `NODE_ENV` is `production`. React Router 7.18.5's package points every entry at that build; its production build differs in one constant that turns console warnings off. Error pages follow the server mode, which is production: a 404 shows no stack. React Router 8 changes the package to default to the production build.
- `npm warn Unknown project config "shamefully-hoist"` on every npm command comes from `.npmrc` (R-020).
- Railway shows the domain's DNS as needing an update. The name is proxied by Cloudflare, so Railway does not see its own target; the certificate is valid and the site answers.

## Migration owner

The release runs as a migration owner that is not a superuser, as `../phases/phase-1/PR3_DATABASE_ENFORCEMENT_RUNBOOK.md` requires; its section "Migration owner that is not a superuser" has the detail. CI runs `npm run release` twice as such an owner on every full run (`non-superuser-owner-release.test.ts`).

The owner is set up once, before the first release, while the database is still empty, by Railway's `postgres` superuser. It comes to three statements:

```sql
CREATE ROLE stocky_migration LOGIN NOSUPERUSER NOCREATEDB CREATEROLE NOBYPASSRLS NOINHERIT;
ALTER ROLE stocky_migration PASSWORD '...';
ALTER DATABASE railway OWNER TO stocky_migration;
```

`railway` is the database name in `${{Postgres.PGDATABASE}}`. Schema `public` belongs to whoever owns the database, so it needs no statement of its own.

### The one-time owner set-up job (run 2026-12-22)

The database has no public address, and the password must reach neither a person nor a log. So the statements ran as a one-time job inside the project: a temporary service `owner-setup` from the image `postgres:18-alpine` (for `psql` 18), restart policy Never, with three variables and nothing else of the database's:

| Variable | Value |
|---|---|
| `SUPERUSER_URL` | `${{Postgres.DATABASE_URL}}` |
| `OWNER_PASSWORD` | `${{release.STOCKY_MIGRATION_OWNER_PASSWORD}}` |
| `OWNER_SETUP_SQL` | The script below, without its last line break. |

Start command:

```sh
sh -c 'test -n "$OWNER_PASSWORD" || { echo "owner_setup_not_run: no owner password"; exit 1; }; test "$(printf "%s\n" "$OWNER_SETUP_SQL" | sha256sum | cut -c1-64)" = 600692a2af46068337bb380451adcbe31857c6bb2a0a8735ef68fb5eb3a9d6a4 || { echo "owner_setup_not_run: script text is not version C"; exit 1; }; printf "%s\n" "$OWNER_SETUP_SQL" | psql "$SUPERUSER_URL" -v ON_ERROR_STOP=1 -X -q -A -t; rc=$?; echo "owner_setup_exit=$rc"; exit $rc'
```

The script, as the security lane wrote it after two rounds of review ("version C"; with its last line break its SHA-256 is the value in the start command):

```sql
SET log_statement = 'none';
SET log_min_error_statement = 'panic';
SET log_min_duration_statement = -1;
SET log_min_duration_sample = -1;
SET log_transaction_sample_rate = 0;
SET pg_stat_statements.track = 'none';
SET pgaudit.log = 'none';
SET pgaudit.role = '';
SET debug_print_parse = off;
SET debug_print_rewritten = off;
SET debug_print_plan = off;
SET client_min_messages = 'warning';
SET log_min_messages = 'fatal';
SET track_activities = off;
BEGIN;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public') THEN
    RAISE EXCEPTION 'owner_setup_refused: schema public already holds tables';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(string_to_array(replace(current_setting('shared_preload_libraries'), ' ', ''), ',')) AS lib
             WHERE lib NOT IN ('', 'pg_stat_statements', 'pgaudit', 'pg_cron')) THEN
    RAISE EXCEPTION 'owner_setup_refused: preload libraries not rehearsed: %', current_setting('shared_preload_libraries');
  END IF;
  IF EXISTS (SELECT 1 FROM pg_settings WHERE name LIKE 'debug_print%' AND setting = 'on') THEN
    RAISE EXCEPTION 'owner_setup_refused: parse tree logging is on: %',
      (SELECT string_agg(name, ',') FROM pg_settings WHERE name LIKE 'debug_print%' AND setting = 'on');
  END IF;
END $$;
CREATE ROLE stocky_migration LOGIN NOSUPERUSER NOCREATEDB CREATEROLE NOBYPASSRLS NOINHERIT;
\getenv owner_password OWNER_PASSWORD
ALTER ROLE stocky_migration PASSWORD :'owner_password';
ALTER DATABASE railway OWNER TO stocky_migration;
COMMIT;
SELECT 'owner_setup_done' AS result, r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolbypassrls, r.rolinherit, r.rolcanlogin,
       a.rolpassword LIKE 'SCRAM-SHA-256$%' AS scram,
       (SELECT datdba::regrole::text FROM pg_database WHERE datname = current_database()) AS database_owner
  FROM pg_roles r JOIN pg_authid a ON a.oid = r.oid WHERE r.rolname = 'stocky_migration';
```

What each part is for:

- The `SET` lines keep the password out of the server log, the statement statistics, the audit log, parse-tree output (which PostgreSQL would also send to the client) and `pg_stat_activity`, for this session only. Railway's PostgreSQL image preloads `pg_stat_statements`, `pgaudit` and `pg_cron`; a plain `ALTER ROLE ... PASSWORD` is otherwise written out by duration logging and kept by the statistics.
- The `DO` block refuses, before anything is created, when schema `public` holds a table, when a preloaded library is one the script was not rehearsed against, or when parse-tree logging is still on.
- `\getenv` reads the password from the job's environment, so it is in no command line and not in the script's text. Everything runs in one transaction: a failure leaves no role.
- The start command refuses without a password and refuses a script whose text differs by one byte, then prints `psql`'s exit status.

It was rehearsed first with every kind of statement logging switched on, against Railway's own PostgreSQL image and from the job's image: the password appeared in no server log, statistics row or client output, and a failed run left no role.

The run, 2026-12-22 17:24:59 UTC, on an empty database (PostgreSQL 18.7), printed

```
owner_setup_done|f|t|f|f|f|t|t|stocky_migration
owner_setup_exit=0
```

which reads: not a superuser, may create roles, may not create databases, does not bypass row security, does not inherit, may log in, password stored as a SCRAM-SHA-256 verifier, and the database belongs to `stocky_migration`. The PostgreSQL service log holds no line from the run. Afterwards the three variables were overwritten on the temporary service, so no service other than `Postgres` itself holds the superuser's URL. While the service existed, its deployment of 17:24 kept a snapshot of the job's variables (measured: a redeploy of an old deployment reuses its variables and start command, not the service's current ones); whether it kept them as references or as values was not measured. Only project members could read it, and they can read the same values on `Postgres` and `release`. The owner deleted the service on 2026-12-23, after a check that no service, variable, domain or volume depended on it, and the snapshot went with it; the project now holds only the five services in the table above. A delete asked for through the connector needs the owner at the screen: Railway shows a confirmation there and gives up after a minute.

Do not run the job again on this database: it fails at `CREATE ROLE` now that the owner exists, and refuses once tables exist. For a new, empty database (a staging environment, a restore drill), repeat it exactly, and treat any refusal as a reason to stop and read, not to edit the script. This script is not for changing the owner's password later: that is the procedure in "Changing a role password", with `\password stocky_migration` and the new value in `STOCKY_MIGRATION_OWNER_PASSWORD` on `release`.

On `release`: `DATABASE_MIGRATION_URL` is `stocky_migration` with that password, in the URL form above, and `STOCKY_REQUIRE_NONSUPERUSER_OWNER=1`. Nothing in the release command changes. The first release creates `stocky_runtime`, `stocky_control_plane` and the two function-owner roles as that owner. The `postgres` superuser is not used again and its URL is on no service.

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

Shopify requires an IP allowlist for the app, and it is enforced. Turn Static Outbound IPs on for `web` and `worker` (service Settings, Networking; Pro plan), redeploy both (the worker as in "One worker"), and put the addresses shown there on the allowlist in the Dev Dashboard before removing the temporary entries. The addresses belong to the region: moving a service to another region changes them.

They have been on for both services since 2026-12-24, and both were redeployed that day (see "Deploy record"), which is when a service starts to use them. The workspace was already on the Pro plan and Railway showed no extra charge. The Railway connector has no call for the switch: it is the dashboard toggle, or `railway outbound-network static-ip enable --service web` (and `worker`) with the CLI.

Railway gave each service three IPv4 addresses and spreads its outbound traffic over them; one address is common to both, so there are five in all. They are read in each service's Settings, Networking. They are not written on this page, because the repository is public and the list is part of what protects the app's tokens.

Railway marks all five as Shared, and its documentation says the same: the addresses are permanent for the service but not dedicated, so other Railway customers can send from them. What that means for the allowlist:

- It meets Shopify's requirement. Shopify rejects Admin API calls made with the app's tokens from an address that is not listed, and it accepts lists as wide as a hosting provider's whole range. Five addresses are far narrower than that.
- It is weaker than a dedicated address. Someone who held a stolen token and could also send from one of these addresses, as another Railway customer in this region, would not be stopped by the allowlist. Expiring offline tokens, which the app uses, are the other layer. Railway documents no dedicated option.
- All five go on the list, not three: the worker makes Admin API calls too.

The allowlist itself is changed by the owner in the Dev Dashboard, under Network policies in the organization settings: the policy assigned to the app. Add the five addresses and keep the temporary entries. After the app's first install from this host, which is the test store, check that neither service's log shows a `403` from Shopify, and read the app's Logs in the Dev Dashboard, which show the address each of the app's requests came from: that is what shows the requests leave from the listed addresses, and it is not measured until then. The policy page can also test its rules against recent traffic before they are saved. Only after that remove the temporary entries, and confirm the policy still reads Enforced. Shopify also asks for the opposite check, a call with one of the app's tokens from an address that is not listed, which must get `403`. That check is the owner's, or a session the owner assigns it to, and uses the test store's token only; the token is never written in a chat, a log, an issue or a pull request. If there is no way to make that call without taking a token out of the database, leave it out and say so.

## Changing a role password

The release never changes the password of a role that exists, so a new value in the shared variable alone does nothing to the database: web and worker would be redeployed with a password the role does not have, and neither could sign in. Change the role first:

1. Generate the new password (`openssl rand -hex 32`).
2. Connect with `psql` as the migration owner and run `\password stocky_runtime` (or `\password stocky_control_plane`). It asks for the password twice and sends only its hash, so the password does not reach the database log. Sessions that are already open stay open; new ones need the new password from this moment.
3. Put the same value in the shared variable in Railway.
4. Redeploy `worker`, then `web`. The worker is redeployed as in "One worker", never in place.

Between steps 2 and 4 the running app can lose the ability to open new connections, so do the four steps together. To check afterwards: the worker log shows `Workers running`, and neither log shows a password authentication failure (PostgreSQL error `28P01`).

## Session token key rotation

`SESSION_TOKEN_ENCRYPTION_KEY` is set before the first install, so the first deploy has nothing to re-encrypt. To rotate: put the new key in front of the old one on `web` and `worker`, redeploy (the worker as in "One worker"), then run `npm run session-tokens:reencrypt` once in a container with the web variables. It is safe while the app serves. Remove the old key only after a run reports nothing rewritten and nothing unreadable.

## Not done by this page

`shopify app deploy` (the app configuration: URLs, scopes, webhook subscriptions) is a separate owner step and is what lets merchants reach the deployed app. Rate limiting is left to the hosting edge (R-190).
