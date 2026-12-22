/**
 * Timeout contract for the CI jobs that run the database suites.
 *
 * The scale-envelope tests pin the `validate` job's timeout. The migration
 * suite, which they belong to, does not have to run in `validate`, so this
 * file pins the timeout of every job that runs under full CI and of the jobs
 * that run the migration suite in particular: one on the PostgreSQL version
 * the other jobs use and one on the production versions.
 *
 * The workflow is read as text, like the scale-envelope tests do. A timeout
 * written as anything but a literal number is reported as missing.
 */
import { describe, expect, it } from "vitest";
import {
  readCiWorkflow,
  runsUnderFullCi,
  wholeSuites,
  workflowJobs,
  type WorkflowJob,
} from "./ci-workflow";

const FULL_CI_JOB_TIMEOUT_MINUTES = 120;

function timeoutMinutes(job: WorkflowJob): number {
  const timeout = job.body.match(/^ {4}timeout-minutes:\s*(\d+)\s*$/m);
  if (!timeout) {
    throw new Error(`job ${job.id} has no literal timeout-minutes`);
  }
  return Number(timeout[1]);
}

function fullCiJobTimeouts(yaml: string): Record<string, number> {
  return Object.fromEntries(
    workflowJobs(yaml)
      .filter(runsUnderFullCi)
      .map((job) => [job.id, timeoutMinutes(job)]),
  );
}

function runsMigrationSuite(job: WorkflowJob): boolean {
  return wholeSuites(job).includes("test:migrations");
}

const FIXTURE = `
name: CI
jobs:
  classify:
    timeout-minutes: 10
  validate:
    if: \${{ needs.classify.outputs.full_ci == 'true' }}
    timeout-minutes: 120
    steps:
      - name: Unit tests
        run: npm test
      - name: One migration fixture
        run: npm run test:migrations -- some/file.test.ts
  migrations:
    if: \${{ needs.classify.outputs.full_ci == 'true' }}
    timeout-minutes: 120
    steps:
      - name: Migration and tenant-backfill tests
        run: npm run test:migrations
  gate:
    if: always()
    timeout-minutes: 5
`;

describe("CI full-CI job timeouts", () => {
  it(`keeps every full-CI job at ${FULL_CI_JOB_TIMEOUT_MINUTES} minutes`, () => {
    const timeouts = fullCiJobTimeouts(readCiWorkflow());

    expect(Object.keys(timeouts)).toContain("validate");
    for (const [job, minutes] of Object.entries(timeouts)) {
      expect({ job, minutes }).toEqual({
        job,
        minutes: FULL_CI_JOB_TIMEOUT_MINUTES,
      });
    }
  });

  it("runs the migration suite once per database version, under full CI, with that timeout", () => {
    const jobs = workflowJobs(readCiWorkflow()).filter(runsMigrationSuite);

    expect(jobs.map((job) => job.id)).toEqual([
      "migrations",
      "production_versions_migrations",
    ]);
    for (const job of jobs) {
      expect(runsUnderFullCi(job)).toBe(true);
      expect(timeoutMinutes(job)).toBe(FULL_CI_JOB_TIMEOUT_MINUTES);
    }
  });

  it("reads each job's own timeout and leaves out jobs outside full CI", () => {
    expect(fullCiJobTimeouts(FIXTURE)).toEqual({
      validate: 120,
      migrations: 120,
    });
    expect(
      fullCiJobTimeouts(
        FIXTURE.replace(
          "timeout-minutes: 120\n    steps:\n      - name: Migration",
          "timeout-minutes: 45\n    steps:\n      - name: Migration",
        ),
      ),
    ).toEqual({ validate: 120, migrations: 45 });
  });

  it("finds the job that runs the whole migration suite, not a single fixture", () => {
    const jobs = workflowJobs(FIXTURE).filter(runsMigrationSuite);

    expect(jobs.map((job) => job.id)).toEqual(["migrations"]);
  });

  it("reports a full-CI job without a literal timeout", () => {
    const withoutTimeout = FIXTURE.replace(
      "    timeout-minutes: 120\n    steps:\n      - name: Migration",
      "    steps:\n      - name: Migration",
    );
    const aliased = FIXTURE.replace(
      "timeout-minutes: 120\n    steps:\n      - name: Migration",
      "timeout-minutes: *heavy_timeout\n    steps:\n      - name: Migration",
    );

    expect(() => fullCiJobTimeouts(withoutTimeout)).toThrow(
      "job migrations has no literal timeout-minutes",
    );
    expect(() => fullCiJobTimeouts(aliased)).toThrow(
      "job migrations has no literal timeout-minutes",
    );
  });
});
