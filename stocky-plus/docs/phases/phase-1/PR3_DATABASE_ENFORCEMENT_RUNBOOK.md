# PR 3 — Database Enforcement Runbook

**Phase:** 1  
**Branch:** `phase-1/tenant-enforcement`  
**Production execution:** NOT AUTHORIZED by this PR

## Preconditions

1. PR 1 backfill tooling available; unresolved ownership count is **zero** for every enforced domain.
2. PR 2 tenant-bound access is merged and live on the application release that will run after RLS.
3. Disposable or staging PostgreSQL 16 with **direct** (non-pooler) migration connection.
4. Explicit `DATABASE_MIGRATION_URL` / `TENANT_MAINTENANCE_DATABASE_URL`.
5. Backup / restore rehearsal completed before any future production approval (not authorized here).
6. **Migration owner is not superuser** for staging/production verification paths. Set `STOCKY_REQUIRE_NONSUPERUSER_OWNER=1`. Bootstrap may use a superuser only to create the migration owner; ordinary enforcement must not use the cluster superuser as the application table owner.
7. Migration owner owns the intended application schema/tables and has only required migration authority; runtime role remains separate (`stocky_runtime`).
8. Migration credentials must **not** be available to normal web or worker processes.
9. **Future-function defaults:** enforcement establishes persistent `pg_default_acl` entries so newly created functions do not inherit PostgreSQL’s built-in PUBLIC EXECUTE. Absent function default-ACL rows are treated as unsafe.
10. **Merchant DML denial window:** during `tenant:enforcement:apply`, runtime merchant DML is revoked until RLS is verified and grants are restored. Coordinate application cutover or maintenance controls — successful-query latency alone is not the merchant experience. Expected denial class during that window is SQLSTATE `42501`.

## Operator sequence (disposable / future staging only)

```bash
# 1. Preflight (non-mutating, fail-closed)
npm run tenant:enforcement:preflight

# 2. Plan
npm run tenant:enforcement:plan

# 3. Provision runtime role
npm run tenant:roles:provision -- --apply

# 4. Apply enforcement (requires --apply + migration URL)
npm run tenant:enforcement:apply -- --apply

# 5. Verify
npm run tenant:roles:verify
npm run tenant:rls:verify
npm run tenant:immutability:verify
npm run tenant:enforcement:verify
npm run tenant:enforcement:drift

# 6. Isolation suite
npm run test:db-isolation
```

## Step groups

| Step group | Expected lock mode | Timeout behavior |
|---|---|---|
| Helper functions | Catalog / ShareUpdateExclusive | Abort; safe retry |
| Role grants | Catalog | Abort; re-run provision |
| Concurrent indexes | ShareUpdateExclusive | Abort; resume; no silent wrong definition |
| NOT NULL check NOT VALID | Brief AccessExclusive (metadata) | Abort; resumable |
| VALIDATE check | ShareUpdateExclusive | Abort; data intact |
| SET NOT NULL | AccessExclusive (optimized when check validated) | Abort; resumable |
| FK NOT VALID / VALIDATE | ShareUpdateExclusive / brief AccessExclusive | Abort; resumable |
| ENABLE/FORCE RLS + policies + triggers | Brief AccessExclusive per table | Abort; resumable |

Finite `lock_timeout` and `statement_timeout` are always set. Timeouts do **not** mark steps complete.

## Security-preserving deployment sequence (NOT AUTHORIZED for production)

Critical invariants:

```text
Runtime merchant DML is never active without exact verified RLS.
The pre-PR-3 application is not a valid rollback target after RLS activation.
```

Ordered stages (disposable / future staging only — no production rollout authorized):

| Stage | Safe state | Failure action |
|---|---|---|
| 1. Old app before RLS | App may still use privileged DB; **no** runtime merchant DML grants for restricted role yet | Abort; leave grants revoked |
| 2. New tenant-aware app before RLS | App uses `TenantDb` + context; still no runtime merchant DML without RLS | Do not grant DML |
| 3. Enforcement prepare | Role attributes + revoke merchant DML | Remain revoked |
| 4. Constraints / indexes | NOT NULL + composite keys/FKs | Resume apply; DML still revoked |
| 5. Policies + ENABLE/FORCE RLS | Exact policies/triggers installed per table | Resume; DML still revoked |
| 6. Definitions verified | Catalog verify `ok:true` | Do not grant if verify fails |
| 7. Runtime grants | Merchant DML granted **only after** step 6 | On any later failure, revoke unless verify still passes |
| 8. App traffic on runtime URL | `DATABASE_RUNTIME_URL` + `STOCKY_REQUIRE_RUNTIME_DB_URL=1`; connected-identity verification before merchant processing | Fail closed on privileged **connected identity** even when no migration URL is present in the application environment |
| 9. Final verify / drift | Continuous CI + operator verify | Treat drift as incident |
| 10. Blue/green | Both colors must be tenant-aware post-RLS releases | Never route to pre-PR-3 app after RLS |

## Runtime cutover

1. Application release must already use `TenantDb` + transaction-local context.
2. Configure `DATABASE_RUNTIME_URL` to the restricted role (semantic identity ≠ migration URL when migration URL is present).
3. Set `STOCKY_REQUIRE_RUNTIME_DB_URL=1` in production-like environments.
4. Do not leave web/workers on the migration URL — migration credentials should not be available to normal web or worker processes.
5. **The application verifies the actual connected runtime identity before merchant processing; privileged runtime identity fails closed even when no migration URL is present in the application environment.** URL comparison is an early defence only and is not authority.
6. Do not grant runtime merchant DML before exact verified RLS.
7. Staging/production verification must set `STOCKY_REQUIRE_NONSUPERUSER_OWNER=1`.

## A later migration that adds a merchant table

After the first rollout, a migration that creates a merchant table leaves it with no row-level policies and no runtime grants. The runtime role cannot read or write the table (nothing is exposed), and enforcement is incomplete again for that table only. Apply installs policies and grants only for the tables listed in `scripts/tenant-enforcement/manifest.ts`, so the pull request that adds the migration adds the table there too.

```bash
# 1. Migrate
npx prisma migrate deploy

# 2. Apply enforcement, with no acknowledgement flag
npm run tenant:enforcement:apply -- --apply

# 3. Verify
npm run tenant:enforcement:verify
```

In step 2 the resume preflight reports `known_safe_partial_state`. Apply installs the new table's constraints, policies and triggers, verifies every definition, and only then grants the runtime role.

Two things are still refused as dangerous drift, and should be investigated before anyone passes `--acknowledge-dangerous-drift-repair`:

- a runtime grant on a table that is not under forced row-level security;
- a policy, trigger, key or constraint that is missing or changed on a table the runtime role can already use.

Tooling from before SEC-22 refuses step 2 with `repair_authorization_required` and lists every existing grant as `unexpected_merchant_priv_before_rls`. That is the fault, not drift: use tooling that has the fix instead of the flag.

**Every apply interrupts runtime access.** Apply revokes the runtime role's merchant privileges at `roles_prepared` and grants them again at `runtime_grants_applied`, also when there is nothing to install. In between, every query of the app and its workers fails with a permission error; nothing is exposed. Measured on an empty, already enforced disposable database: about 1.1 seconds of a 5.4 second run. On a populated database the window also holds the index builds and constraint validation for whatever the run installs. **Rule (owner decision of 2026-11-25, OPEN-16 in the security attack test report):** run the apply only as a release step while web and worker are paused (drained or stopped), never against a database that is serving requests. The step itself is left unchanged, so runtime access never exists without verified row-level security.

**Write-once tables.** The manifest gives the runtime role no `DELETE` on the tables the app only adds rows to: `InventoryOperation`, `InventoryOperationLine`, `PurchasingEvent`, `PurchaseOrderReceipt`, `PurchaseOrderReceiptLine`, `StocktakeRecountEvent` and `DailyStockLevel` (SEC156-N1), `ReplenishmentLevelChange` (the level history of bulk "Set levels" saves), and `AverageCostEvent` (the history of average unit costs). Rows there still go with their parent row, by the foreign key's cascade, and with the shop, by the erasure function; neither uses the runtime role's own privilege. A database whose last apply was before this rule still holds the old grant. Until the next apply, `tenant:roles:verify` and `tenant:enforcement:verify` fail with `withheld_priv_granted:<table>:DELETE`. Preflight does not class that as dangerous drift, so the apply needs no acknowledgement flag, and it takes the grant away at `runtime_grants_applied`. An apply that stops before that step leaves the runtime role's access as it was when this is the only thing verify reports. To make another table write-once, change its `expectedRuntimePrivileges` in the manifest, regenerate the inventory, and check first that no code path of the app deletes from it.

## The policy predicate, and a database still on the one before it

Every merchant policy tests rows with one predicate (`tenantPredicateSql` in `scripts/tenant-enforcement/sql.ts`):

```sql
"shopId" IS NOT NULL AND "shopId" = (
  SELECT CASE
    WHEN stocky_current_tenant_context_version() = 'phase1-db-tenant-context-v1'
     AND stocky_shop_processing_enabled(stocky_current_tenant_id())
    THEN stocky_current_tenant_id()
  END)
```

The sub-select names no column of the table, so PostgreSQL runs it once per statement and compares each row's `shopId` with its result. A missing or wrong context, or a shop whose processing is stopped, gives NULL, which matches no row. The predicate before it (issue 356) allowed exactly the same rows but called the three functions for every row a statement looked at, and the planner could only guess what they would return:

```sql
"shopId" IS NOT NULL AND "shopId" = stocky_current_tenant_id()
  AND stocky_current_tenant_context_version() = 'phase1-db-tenant-context-v1'
  AND stocky_shop_processing_enabled("shopId")
```

Once per statement also means that a statement keeps the tenant it started with. A statement that changes the setting inside itself, and a cursor that is still open when the setting changes, go on with the first value. The app sets the tenant in a statement of its own, once per transaction, and opens no cursors (`app/tenant/db-context.server.ts`). Keep it that way: do not change the tenant while a cursor is open. A prepared statement is not affected; it reads the tenant each time it runs.

A database whose last apply was before this change still carries the old predicate. Until the next apply, `tenant:rls:verify`, `tenant:enforcement:verify` and `tenant:enforcement:drift` fail with `superseded_policy_predicate`. Preflight reports `driftClass: "policy_upgrade_pending"` and does not class it as dangerous drift, so the apply needs no acknowledgement flag, and every release runs it. An apply that stops halfway leaves some tables on each predicate; run it again. Any other predicate, including the old one with a part left out, is still dangerous drift.

Going back to tooling from before this change is different: it does not know the new predicate, calls it drift and refuses to apply without `--acknowledge-dangerous-drift-repair`. With the flag it puts the old predicate back, which is as safe and as slow as it was.

When the predicate changes again, keep the one it replaces in `supersededTenantPredicateSql` (`scripts/tenant-enforcement/catalog-expect.ts`) only if it allows no row the new one refuses, and prove that the way `policy-once-per-query.test.ts` does.

## Migration owner that is not a superuser

Precondition 6 holds for the whole release sequence, the sync role step included: every step and every verifier runs as an owner that is not a superuser, on PostgreSQL 16 or later. `scripts/tenant-enforcement/tests/non-superuser-owner-release.test.ts` runs the sequence twice as such an owner on every CI run.

**Bootstrap, once, as a superuser.** Nothing after this uses the superuser.

```sql
CREATE ROLE stocky_migration LOGIN PASSWORD '<generated>'
  NOSUPERUSER NOCREATEDB CREATEROLE NOBYPASSRLS NOINHERIT;
ALTER DATABASE <database> OWNER TO stocky_migration;
-- Only if schema public is no longer owned by pg_database_owner:
ALTER SCHEMA public OWNER TO stocky_migration;
```

The owner then creates `stocky_runtime`, `stocky_control_plane`, `stocky_receipt_probe_owner` and `stocky_privacy_erasure_owner` itself, during the first release. A role's creator holds membership in it WITH ADMIN OPTION and nothing else, and that is the only membership the verifiers accept for these roles.

If one of the four roles already exists because a superuser made it, the owner cannot administer it and the release stops with `cannot_act_for_role:<role>`. A superuser repairs that once:

```sql
GRANT <role> TO stocky_migration WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;
```

If the database is prepared with `REVOKE ALL ON DATABASE <database> FROM PUBLIC`, the two roles the app connects as need `GRANT CONNECT ON DATABASE <database> TO stocky_runtime, stocky_control_plane` from the owner after the first release has created them. Removing PUBLIC from schema `public` needs nothing more: the release grants schema usage to each role by name, and the verifiers report `*_missing_schema_usage` when one lacks it.

**What the tooling does for the two function-owner roles.** Handing a function to an owner role, and changing that function or the role's default privileges afterwards, needs the role's privileges and the right to `SET ROLE` to it. The owner grants itself the role `WITH INHERIT TRUE, SET TRUE` for that piece of work and revokes the grant when it ends, also when it fails. Between runs the owner has ADMIN OPTION only, so the owner roles' row-security policies never apply to it. A grant left open by a run that was killed is reported by `sync:roles:verify` as `privacy_erasure_owner_membership:…:inherit=true:set=true` (or `receipt_probe_owner_membership:…`) and closed by the next `sync:roles:provision`. For the ownership change itself the owner role holds `CREATE` on schema `public` for one statement; a run that died at that statement is reported as `*_owner_has_schema_create` and the next `sync:roles:provision` takes the privilege away.

ADMIN OPTION lets the migration owner grant itself either owner role whenever it chooses. PostgreSQL 16 gives that to every role's creator and it cannot be removed, so the migration owner's credentials are as sensitive as the two owner roles and stay on the `release` service only.

**A later migration that changes a handed-over function.** `stocky_has_application_receipt` and `stocky_privacy_erase_shop_batch` belong to their owner roles after the first release, so a migration that replaces or alters one opens and closes the same grant around its statements. On a database where the role does not exist yet, or under a superuser, both blocks do nothing.

```sql
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stocky_privacy_erasure_owner')
     AND NOT pg_has_role(current_user, 'stocky_privacy_erasure_owner', 'USAGE') THEN
    GRANT "stocky_privacy_erasure_owner" TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION stocky_privacy_erase_shop_batch(...) ...;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stocky_privacy_erasure_owner')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE "stocky_privacy_erasure_owner" FROM CURRENT_USER;
  END IF;
END $$;
```

A privileged attribute (`SUPERUSER`, `CREATEDB`, `BYPASSRLS`, `REPLICATION`) that appears on one of the four roles cannot be removed by the owner. The release fails on it and a superuser removes it.

## Rollback boundaries

- **After RLS activation, the pre-PR-3 / pre-Phase-1 application is not a valid rollback target.**
- Rollback may use only a tenant-aware application release that understands FORCE RLS + runtime role separation.
- Emergency RLS disablement is **not** ordinary rollback. It requires:
  - explicit incident authorization;
  - documented reason;
  - time-bound execution;
  - audit evidence;
  - immediate recovery plan;
  - immediate revoke of runtime merchant DML if policies are incomplete.

## Forward recovery

| Failure | Action |
|---|---|
| Preflight unresolved ownership | Stop. Do not guess. Quarantine / repair via PR 1 tooling. |
| Partial apply / interrupt | Resume with `tenant:enforcement:apply -- --apply`; resume preflight accepts verified prior steps |
| Timeout / deadlock mid-step | FailSafe leaves `unsafe_runtime_access=false`; re-run apply |
| Wrong existing index/constraint/policy | Fail closed; exact definition verify must fail; do not IF NOT EXISTS over wrong definition |
| Role privilege / membership drift | `tenant:roles:verify` fails closed; explicit `--repair-dangerous-drift` only when separately authorized |
| Policy/trigger drift | `tenant:rls:verify` / `tenant:immutability:verify` / `tenant:enforcement:drift` fail; re-apply |
| Pooled connection leakage | Investigate GUCs with backend PID evidence; confirm `is_local=true` |

## Evidence classes (honesty)

| Class | Status |
|---|---|
| Empty-database smoke | Disposable only — not representative of populated lock cost |
| Populated-scale disposable | See correction implementation report (50 shops / 100k+100k rows) |
| Production | **Not collected** — production apply unauthorized |
| Backup restore rehearsal | **Unexecuted** — not authorized |

## Monitoring

- Enforcement verify / drift in CI
- Role attribute assertions (no BYPASSRLS)
- Isolation suite on every PR
- Application AI/inventory-write flags remain DEFAULT OFF

## Authorization gates

- No production apply from this PR
- No production backfill
- No inventory-write enablement
- User merge only after ChatGPT acceptance and independent Claude review
