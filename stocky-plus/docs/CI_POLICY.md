# CI evidence policy

This is an engineering/tooling policy for GitHub Actions consumption and
exact-head evidence. It does not change product behavior.

The workflow is `.github/workflows/ci.yml`.

## Cost / safety principle

Run expensive evidence when it can detect a regression.

Docs-only diffs cannot change runtime, schema, or CI behavior, so they must not
start PostgreSQL or Redis. A workflow, application, schema, script, or mixed
diff must still run the full suite.

## Triggers

```yaml
on:
  push:
    branches: [main]
  pull_request:
    branches: [main]
  workflow_dispatch:
```

- Open PR automatic evidence: the `pull_request` workflow at the exact head.
  Duplicate feature-branch `push` CI is not required and is not configured.
- `main` retains post-merge `push` CI.
- `workflow_dispatch` is the explicit full-CI escape hatch. ChatGPT may request
  it when a manual exact-head full run is required.

## Classification (fail-closed)

A lightweight `classify` job compares:

- pull_request: `github.event.pull_request.base.sha` →
  `github.event.pull_request.head.sha`
- push: `github.event.before` → `github.sha`
- workflow_dispatch: always full CI
- missing, all-zero, or unusable comparison range: full CI
- empty or indeterminate changed-file set: full CI

Docs-only is a narrow allowlist. `docs_only=true` only when there is at least
one changed file and every changed file is:

- `stocky-plus/docs/**`
- `AGENTS.md`

Everything else is `full_ci=true`, including `.github/**`, `stocky-plus/app/**`,
`stocky-plus/prisma/**`, `stocky-plus/scripts/**`, lockfiles, Shopify config,
GraphQL documents, TypeScript/build/test config, unknown paths, and mixed
docs + runtime diffs.

Classifier logic lives in `.github/scripts/classify-ci-change-set.sh` and is
covered by `.github/scripts/classify-ci-change-set.test.sh`.

## Jobs

1. `Classify change set` — native `git` path listing (`actions/checkout@v4`,
   `fetch-depth: 0`). No third-party path-filter action. Prints changed paths
   and classification. Runs `git diff --check` on the compared range when the
   range is usable.
2. `Lint, typecheck, test, build, Prisma, GraphQL` (`validate`) — setup,
   Prisma validation and migrations, tenant enforcement apply and its
   verifications, the tenant access and sync inventory audits, sync role
   provisioning and verification, diff check, lint, typecheck, GraphQL
   codegen, the PR5-F3 matrices, unit tests and build. Runs only when
   `full_ci=true`. Starts PostgreSQL and Redis only in that case.
3. Four jobs that run beside `validate` under the same condition, each on its
   own runner with its own PostgreSQL and Redis:
   - `Tenant enforcement tests` (`tenant_enforcement`)
   - `Sync control-plane tests` (`sync_control_plane`)
   - `Tenant access tests` (`tenant_access`)
   - `Migration and tenant-backfill tests` (`migrations`)

   These hold the test steps that used to run in sequence inside `validate`.
   The steps were moved unchanged. Each job first prepares its database with
   the same steps as `validate`; the workflow reuses the step definitions
   through YAML aliases, so there is one definition of each preparation step.
   `tenant_enforcement` runs before sync role provisioning, as it did in the
   single job; the other three run after it. `migrations` also runs GraphQL
   codegen first because its suite loads the generated Admin schema. The three
   jobs whose steps used to precede the diff check end with it.
4. Two jobs on the production versions, beside the jobs above under the same
   condition: `Database suites on PostgreSQL 18 and Redis 8`
   (`production_versions`) and `Migration suite on PostgreSQL 18 and Redis 8`
   (`production_versions_migrations`). Production runs PostgreSQL 18 and
   Redis 8; the jobs above run PostgreSQL 16 and Redis 7. Each of the two
   first checks that its servers report those versions and prepares its
   database with the same aliased steps. The first then runs the seven
   verifiers a release ends with (indexes, roles, RLS, immutability,
   composite constraints, enforcement drift, sync roles) and the tenant
   database isolation, sync control-plane and tenant access suites whole; the
   second runs the migration and tenant-backfill suite whole, on its own
   runner because it takes as long as the other three together. They add to
   the PostgreSQL 16 jobs and replace none of them. Before a production
   database or Redis major-version upgrade, add the new version here first.
5. `CI Gate` — stable final check (`if: always()`, needs classify and all seven
   full-CI jobs):
   - classify failure → FAIL
   - `docs_only=true` and classify succeeded → SUCCESS
   - `full_ci=true` → SUCCESS only if every full-CI job succeeded
   - full CI required but any full-CI job skipped, cancelled, or failed → FAIL

Skipped heavy CI must not count as success for a runtime change.

## Database images

The database jobs start PostgreSQL and Redis with
`.github/scripts/start-ci-services.sh`, not with `services:`. The four images
are pinned in `.github/workflows/ci.yml` by tag and digest, in the
`POSTGRES_IMAGE` and `REDIS_IMAGE` values of the steps `Start PostgreSQL 16
and Redis 7` and `Start PostgreSQL 18 and Redis 8`:

- `postgres:16-alpine` and `redis:7-alpine` for the PostgreSQL 16 jobs;
- `postgres:18-alpine` and `redis:8.2-alpine` for the production-version jobs.

The script pulls each digest from Amazon ECR Public, then Google's Docker Hub
cache (`mirror.gcr.io`), then Docker Hub, two attempts each, with each pull
cut off after 120 seconds. It fails the step, and with it the job, when no
registry serves the digest, when a container is not healthy within 120
seconds, or when a server reports a version other than the one its tag names.
A job never runs its tests without its database.

Nothing updates the digests on a schedule. Refresh them when the step fails
with "No registry served …", or to take a newer patch release:

1. For each image, read the current digest from all three registries, for
   example with
   `docker buildx imagetools inspect public.ecr.aws/docker/library/postgres:16-alpine`,
   `… mirror.gcr.io/library/postgres:16-alpine` and
   `… docker.io/library/postgres:16-alpine` (the `Digest:` line). Use the
   digest only if all three agree.
2. Replace the `sha256:` value after the matching tag in `ci.yml`. Keep the
   tag unless the version itself is meant to change; a new major version is a
   release decision (see job 4 above).
3. Open a pull request. Its CI run proves the new images: the start step
   prints the server versions it checked.

## Concurrency

`cancel-in-progress` remains enabled. The group is
`github.workflow` + pull-request number, falling back to `github.ref`, so:

- new commits to the same PR cancel obsolete runs for that PR;
- PR runs do not cancel `main` runs;
- one PR does not cancel another PR;
- this workflow does not cancel unrelated workflows.

## Branch-protection note

The `validate` job keeps the historical check name
`Lint, typecheck, test, build, Prisma, GraphQL`. Since the split into parallel
jobs that check alone no longer covers the database suites; `CI Gate` does,
because it requires every full-CI job. The stable always-present check is
`CI Gate`. GitHub may treat a skipped required check as success, so the
`Protect main` ruleset requires both checks, with branches up to date before
merging. This file does not change the ruleset.

## Out of scope

This policy does not authorize weakening tests, skipping full CI for workflow
changes, editing product documents, starting PR 5, or creating D-054.
