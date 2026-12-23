/**
 * Contract for CI Gate and for the jobs on the production database versions.
 *
 * CI Gate is the check the branch rule requires. A full-CI job it does not
 * wait for, or whose result it does not read, can fail without blocking a
 * merge, so the gate's own script is run here with each job's result in turn
 * set to something other than success.
 *
 * The PostgreSQL 18 and Redis 8 jobs are worth their name only while they use
 * those images, check the versions of the servers under test before anything
 * else touches the database, and run each database suite whole. The version
 * check is run here too, against stand-ins for `psql` and `docker`.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  readCiWorkflow,
  runsUnderFullCi,
  wholeSuites,
  workflowJob,
  workflowJobs,
  type WorkflowJob,
} from "./ci-workflow";

/** A step's lines, from its `- ` line to the line before the next step. */
function stepStartingWith(job: WorkflowJob, firstLine: string): string {
  const start = job.body.indexOf(`      - ${firstLine}\n`);
  if (start < 0) {
    throw new Error(`job ${job.id} has no step starting "${firstLine}"`);
  }
  const next = job.body.indexOf("\n      - ", start + 1);
  return next < 0 ? job.body.slice(start) : job.body.slice(start, next + 1);
}

/** The anchors and aliases of a job's steps, in order. */
function stepIds(job: WorkflowJob): string[] {
  return [...job.body.matchAll(/^ {6}- [&*]([a-z_]+)\s*$/gm)].map(
    (match) => match[1],
  );
}

/** The step's `run: |` block, as the shell receives it. */
function scriptOf(step: string): string {
  const [, block] = step.split(/^ {8}run: \|\n/m);
  if (block === undefined) {
    throw new Error("step has no run block");
  }
  const lines = block.split("\n");
  const end = lines.findIndex((line) => line !== "" && !/^ {10}/.test(line));
  return (end < 0 ? lines : lines.slice(0, end))
    .map((line) => line.replace(/^ {10}/, ""))
    .join("\n");
}

function exitCode(script: string, env: Record<string, string>): number | null {
  return spawnSync("bash", ["-c", script], {
    env: { PATH: process.env.PATH ?? "", ...env },
    encoding: "utf8",
  }).status;
}

interface GateRun {
  /** Each job's result, by job id, as `needs.<id>.result` would report it. */
  results: Record<string, string>;
  fullCi: string;
  docsOnly: string;
}

function gateNeeds(gate: WorkflowJob): string[] {
  const needs = gate.body.match(/^ {4}needs: \[([^\]]*)\]\s*$/m);
  if (!needs) {
    throw new Error("gate has no needs list");
  }
  return needs[1].split(",").map((id) => id.trim());
}

/**
 * Runs the gate's script with its `${{ }}` values filled in the way GitHub
 * fills them: a job the gate does not `need` has no result to read.
 */
function gateExitCode(yaml: string, run: GateRun): number | null {
  const gate = workflowJob(yaml, "gate");
  const needs = gateNeeds(gate);
  const step = stepStartingWith(gate, "name: Evaluate CI gate");
  const value = (expression: string): string => {
    const result = expression.match(/^needs\.([a-z_]+)\.result$/);
    if (result) {
      return needs.includes(result[1]) ? (run.results[result[1]] ?? "") : "";
    }
    if (expression === "needs.classify.outputs.full_ci") return run.fullCi;
    if (expression === "needs.classify.outputs.docs_only") return run.docsOnly;
    throw new Error(
      `gate reads an expression this test does not know: ${expression}`,
    );
  };
  const env = Object.fromEntries(
    [...step.matchAll(/^ {10}([A-Z_]+): \$\{\{ (.+?) \}\}\s*$/gm)].map(
      ([, name, expression]) => [name, value(expression)],
    ),
  );
  return exitCode(scriptOf(step), env);
}

function fullCiJobIds(yaml: string): string[] {
  return workflowJobs(yaml)
    .filter(runsUnderFullCi)
    .map((job) => job.id);
}

function fullCiRun(
  yaml: string,
  results: Record<string, string> = {},
): GateRun {
  return {
    results: {
      classify: "success",
      ...Object.fromEntries(fullCiJobIds(yaml).map((id) => [id, "success"])),
      ...results,
    },
    fullCi: "true",
    docsOnly: "false",
  };
}

/** The full-CI jobs that can end without success and still pass the gate. */
function jobsTheGateLetsThrough(yaml: string): string[] {
  return fullCiJobIds(yaml).filter((id) =>
    ["failure", "cancelled", "skipped"].some(
      (result) => gateExitCode(yaml, fullCiRun(yaml, { [id]: result })) === 0,
    ),
  );
}

describe("CI Gate", () => {
  const yaml = readCiWorkflow();

  it("waits for classify and every full-CI job", () => {
    expect(gateNeeds(workflowJob(yaml, "gate"))).toEqual(
      expect.arrayContaining(["classify", ...fullCiJobIds(yaml)]),
    );
  });

  it("runs even when a job it waits for failed", () => {
    // Without `if: always()` a failed job leaves the gate skipped, and the
    // branch rule counts a skipped required check as passed.
    expect(workflowJob(yaml, "gate").body).toMatch(/^ {4}if: always\(\)\s*$/m);
  });

  it("passes when every full-CI job succeeded", () => {
    expect(gateExitCode(yaml, fullCiRun(yaml))).toBe(0);
  });

  it("fails when any one full-CI job failed, was cancelled or was skipped", () => {
    expect(fullCiJobIds(yaml)).toContain("validate");
    expect(jobsTheGateLetsThrough(yaml)).toEqual([]);
  });

  it("fails when the change set could not be classified", () => {
    expect(gateExitCode(yaml, fullCiRun(yaml, { classify: "failure" }))).toBe(
      1,
    );
  });

  it("passes a docs-only change, where the full-CI jobs are skipped", () => {
    const skipped = Object.fromEntries(
      fullCiJobIds(yaml).map((id) => [id, "skipped"]),
    );

    expect(
      gateExitCode(yaml, {
        results: { classify: "success", ...skipped },
        fullCi: "false",
        docsOnly: "true",
      }),
    ).toBe(0);
    expect(
      gateExitCode(yaml, {
        results: { classify: "success", ...skipped },
        fullCi: "false",
        docsOnly: "false",
      }),
    ).toBe(1);
  });

  it("is caught here when it stops reading one job's result", () => {
    const withoutMigrations = yaml.replace(
      '              "migrations=${MIGRATIONS_RESULT}" \\\n',
      "",
    );

    expect(withoutMigrations).not.toBe(yaml);
    expect(jobsTheGateLetsThrough(withoutMigrations)).toEqual(["migrations"]);
  });
});

describe("the workflow", () => {
  it("lets no step or job fail without failing its job", () => {
    expect(readCiWorkflow()).not.toMatch(/continue-on-error/);
  });
});

describe("the jobs on the production versions", () => {
  const yaml = readCiWorkflow();
  const suites = workflowJob(yaml, "production_versions");
  const migrations = workflowJob(yaml, "production_versions_migrations");
  const versionCheck = stepStartingWith(suites, "&verify_production_versions");

  let stubs: string;
  beforeAll(() => {
    stubs = mkdtempSync(path.join(tmpdir(), "ci-version-check-"));
    writeFileSync(
      path.join(stubs, "psql"),
      '#!/bin/sh\necho "$STUB_POSTGRES_VERSION"\n',
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(stubs, "docker"),
      '#!/bin/sh\necho "$STUB_REDIS_VERSION"\n',
      { mode: 0o755 },
    );
  });
  afterAll(() => {
    rmSync(stubs, { recursive: true, force: true });
  });

  function versionCheckExitCode(
    postgres: string,
    redis: string,
  ): number | null {
    return exitCode(scriptOf(versionCheck), {
      PATH: `${stubs}:${process.env.PATH ?? ""}`,
      DATABASE_URL: "postgresql://ci@localhost:5432/ci",
      STUB_POSTGRES_VERSION: postgres,
      STUB_REDIS_VERSION: redis,
    });
  }

  it("run under full CI on the PostgreSQL 18 and Redis 8.2 images", () => {
    expect(runsUnderFullCi(suites)).toBe(true);
    expect(runsUnderFullCi(migrations)).toBe(true);
    const start = stepStartingWith(suites, "&start_production_services");
    expect(start).toMatch(
      /^ {10}POSTGRES_IMAGE: postgres:18-alpine@sha256:[0-9a-f]{64}$/m,
    );
    expect(start).toMatch(
      /^ {10}REDIS_IMAGE: redis:8\.2-alpine@sha256:[0-9a-f]{64}$/m,
    );
    for (const job of [suites, migrations]) {
      const steps = stepIds(job);
      expect(steps.indexOf("start_production_services"), job.id).toBe(
        steps.indexOf("checkout") + 1,
      );
      expect(job.body, job.id).not.toMatch(/^ {4}services:/m);
    }
  });

  it("check the server versions before the first step that changes the database", () => {
    for (const job of [suites, migrations]) {
      const steps = stepIds(job);
      const check = steps.indexOf("verify_production_versions");

      expect(check, job.id).toBeGreaterThanOrEqual(0);
      expect(check).toBeLessThan(steps.indexOf("migrate_deploy"));
    }
    // No `if:` and no `continue-on-error:`: the step always runs and counts.
    expect(
      [...versionCheck.matchAll(/^ {8}([a-z-]+):/gm)].map((match) => match[1]),
    ).toEqual(["name", "run"]);
  });

  it("pass the version check on PostgreSQL 18 with Redis 8 and on nothing else", () => {
    const redis8 = "Redis server v=8.2.13 sha=00000000:0 malloc=jemalloc-5.3.0";
    const redis7 = "Redis server v=7.4.1 sha=00000000:0 malloc=jemalloc-5.3.0";

    expect(versionCheckExitCode("18.7", redis8)).toBe(0);
    expect(versionCheckExitCode("16.11", redis8)).toBe(1);
    expect(versionCheckExitCode("18.7", redis7)).toBe(1);
    expect(versionCheckExitCode("", redis8)).toBe(1);
  });

  it("run each database suite whole", () => {
    expect(wholeSuites(suites)).toEqual([
      "test:db-isolation",
      "test:sync-integration",
      "test:tenant-access",
    ]);
    expect(wholeSuites(migrations)).toEqual(["test:migrations"]);
  });
});

describe("the database jobs on PostgreSQL 16", () => {
  const yaml = readCiWorkflow();
  const jobs = [
    "validate",
    "tenant_enforcement",
    "sync_control_plane",
    "tenant_access",
    "migrations",
  ].map((id) => workflowJob(yaml, id));

  // A job that declares `services:` again fails before its first step when
  // the one registry it names refuses the pull.
  it("start their pinned containers right after checkout", () => {
    const start = stepStartingWith(jobs[0], "&start_ci_services");
    expect(start).toMatch(
      /^ {10}POSTGRES_IMAGE: postgres:16-alpine@sha256:[0-9a-f]{64}$/m,
    );
    expect(start).toMatch(
      /^ {10}REDIS_IMAGE: redis:7-alpine@sha256:[0-9a-f]{64}$/m,
    );
    for (const job of jobs) {
      const steps = stepIds(job);
      expect(steps.indexOf("start_ci_services"), job.id).toBe(
        steps.indexOf("checkout") + 1,
      );
      expect(job.body, job.id).not.toMatch(/^ {4}services:/m);
    }
  });
});
