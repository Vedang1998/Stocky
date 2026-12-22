import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readAppSessions, waitForStoppedApp, type AppSessions } from "./drain";
import { releaseExitCode } from "./main";
import {
  RELEASE_STEPS,
  releaseEnvironment,
  runRelease,
  type ReleaseEvent,
  type ReleaseStep,
} from "./release";

const APP_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const WEB_CONNECTED: AppSessions[] = [{ role: "stocky_runtime", sessions: 3 }];

function harness(options: {
  exitCodes?: Record<string, number>;
  /** What each stopped-app check finds, in order; empty once it runs out. */
  connected?: AppSessions[][];
}) {
  const ran: string[] = [];
  const events: ReleaseEvent[] = [];
  const checks = [...(options.connected ?? [])];
  let stoppedAppChecks = 0;
  return {
    ran,
    events,
    stoppedAppChecks: () => stoppedAppChecks,
    deps: {
      runStep: async (step: ReleaseStep) => {
        ran.push(step.name);
        return options.exitCodes?.[step.name] ?? 0;
      },
      waitForStoppedApp: async () => {
        stoppedAppChecks += 1;
        return checks.shift() ?? [];
      },
      log: (event: ReleaseEvent) => events.push(event),
    },
  };
}

describe("release step", () => {
  it("runs every step in order when the app is stopped", async () => {
    const h = harness({});

    const outcome = await runRelease(RELEASE_STEPS, h.deps);

    expect(outcome).toEqual({ ok: true });
    expect(h.ran).toEqual(RELEASE_STEPS.map((step) => step.name));
    expect(h.events.at(-1)).toEqual({
      event: "release_finished",
      steps: RELEASE_STEPS.length,
    });
  });

  it("ends with the six verifiers, sync roles last", () => {
    expect(RELEASE_STEPS.map((step) => step.name)).toEqual([
      "migrate",
      "tenant_indexes",
      "tenant_indexes_verify",
      "tenant_roles",
      "enforcement_preflight",
      "enforcement_apply",
      "sync_roles",
      "tenant_roles_verify",
      "rls_verify",
      "immutability_verify",
      "enforcement_verify",
      "enforcement_drift",
      "sync_roles_verify",
    ]);
  });

  it("stops at the first failing step and runs nothing after it", async () => {
    const h = harness({ exitCodes: { enforcement_preflight: 1 } });

    const outcome = await runRelease(RELEASE_STEPS, h.deps);

    expect(outcome).toEqual({ ok: false, failedStep: "enforcement_preflight" });
    expect(h.ran).toEqual([
      "migrate",
      "tenant_indexes",
      "tenant_indexes_verify",
      "tenant_roles",
      "enforcement_preflight",
    ]);
    expect(h.events.at(-1)).toEqual({
      event: "release_failed",
      step: "enforcement_preflight",
    });
  });

  it("fails the release when a verifier fails after everything was applied", async () => {
    const h = harness({ exitCodes: { enforcement_drift: 1 } });

    const outcome = await runRelease(RELEASE_STEPS, h.deps);

    expect(outcome).toEqual({ ok: false, failedStep: "enforcement_drift" });
    expect(h.ran).not.toContain("sync_roles_verify");
  });

  it("changes nothing while web or worker is still connected", async () => {
    const h = harness({ connected: [WEB_CONNECTED] });

    const outcome = await runRelease(RELEASE_STEPS, h.deps);

    expect(outcome).toEqual({ ok: false, failedStep: "migrate" });
    expect(h.ran).toEqual([]);
    expect(h.events).toEqual([
      {
        event: "release_blocked_app_connected",
        step: "migrate",
        connected: WEB_CONNECTED,
      },
    ]);
  });

  it("refuses enforcement apply when the app came back during the release", async () => {
    const h = harness({ connected: [[], WEB_CONNECTED] });

    const outcome = await runRelease(RELEASE_STEPS, h.deps);

    expect(outcome).toEqual({ ok: false, failedStep: "enforcement_apply" });
    expect(h.ran.at(-1)).toBe("enforcement_preflight");
    expect(h.ran).not.toContain("enforcement_apply");
  });

  it("checks for a stopped app before the first step and before enforcement apply", async () => {
    const h = harness({});

    await runRelease(RELEASE_STEPS, h.deps);

    expect(RELEASE_STEPS[0].needsStoppedApp).toBe(true);
    expect(
      RELEASE_STEPS.filter((step) => step.needsStoppedApp).map(
        (step) => step.name,
      ),
    ).toEqual(["migrate", "enforcement_apply"]);
    expect(h.stoppedAppChecks()).toBe(2);
  });

  it("applies in the order CI applies on every push", () => {
    const applied = (commands: string[]) =>
      commands.filter(
        (command) =>
          command === "npx prisma migrate deploy" ||
          command.endsWith("-- --apply") ||
          command === "npm run tenant:enforcement:preflight",
      );
    const ciWorkflow = readFileSync(
      path.join(APP_ROOT, "../.github/workflows/ci.yml"),
      "utf8",
    );
    const ciSetupJob = ciWorkflow.slice(0, ciWorkflow.indexOf("Typecheck"));
    const ciCommands = [...ciSetupJob.matchAll(/^\s+run: (.+)$/gm)].map(
      (match) => match[1].trim(),
    );

    expect(applied(ciCommands)).toEqual([
      "npx prisma migrate deploy",
      "npm run tenant:indexes:apply -- --apply",
      "npm run tenant:roles:provision -- --apply",
      "npm run tenant:enforcement:preflight",
      "npm run tenant:enforcement:apply -- --apply",
      "npm run sync:roles:provision -- --apply",
    ]);
    expect(
      applied(RELEASE_STEPS.map((step) => step.command.join(" "))),
    ).toEqual(applied(ciCommands));
  });

  it("gives every step the migration URL under each name the tools read", () => {
    const migrationUrl = "postgresql://owner@db.internal:5432/app";

    const env = releaseEnvironment(
      {
        DATABASE_URL: "postgresql://runtime@db.internal:5432/app",
        TENANT_MAINTENANCE_DATABASE_URL: "postgresql://other@db.internal/app",
        STOCKY_RUNTIME_ROLE_PASSWORD: "kept",
      },
      migrationUrl,
    );

    expect(env).toEqual({
      DATABASE_URL: migrationUrl,
      DATABASE_MIGRATION_URL: migrationUrl,
      TENANT_MAINTENANCE_DATABASE_URL: migrationUrl,
      STOCKY_RUNTIME_ROLE_PASSWORD: "kept",
    });
  });

  it("names only npm scripts that exist", () => {
    const { scripts } = JSON.parse(
      readFileSync(path.join(APP_ROOT, "package.json"), "utf8"),
    ) as { scripts: Record<string, string> };
    const named = RELEASE_STEPS.filter((step) => step.command[0] === "npm").map(
      (step) => step.command[2],
    );

    expect(named).toHaveLength(RELEASE_STEPS.length - 1);
    for (const script of named) {
      expect(scripts[script], script).toBeTruthy();
    }
    expect(scripts.release).toBe("tsx scripts/release/cli.ts");
  });
});

describe("waiting for the app to stop", () => {
  function sessionsOverTime(readings: AppSessions[][]) {
    const slept: number[] = [];
    let reads = 0;
    return {
      slept,
      reads: () => reads,
      read: async () => {
        reads += 1;
        return readings[Math.min(reads, readings.length) - 1];
      },
      sleep: async (ms: number) => {
        slept.push(ms);
      },
    };
  }

  it("does not wait when nothing is connected", async () => {
    const t = sessionsOverTime([[]]);

    const connected = await waitForStoppedApp(t.read, {
      attempts: 5,
      delayMs: 10,
      sleep: t.sleep,
    });

    expect(connected).toEqual([]);
    expect(t.slept).toEqual([]);
  });

  it("waits for connections that are still closing", async () => {
    const t = sessionsOverTime([WEB_CONNECTED, WEB_CONNECTED, []]);

    const connected = await waitForStoppedApp(t.read, {
      attempts: 5,
      delayMs: 10,
      sleep: t.sleep,
    });

    expect(connected).toEqual([]);
    expect(t.slept).toEqual([10, 10]);
  });

  it("gives up after the last attempt and reports who is connected", async () => {
    const t = sessionsOverTime([WEB_CONNECTED]);

    const connected = await waitForStoppedApp(t.read, {
      attempts: 3,
      delayMs: 10,
      sleep: t.sleep,
    });

    expect(connected).toEqual(WEB_CONNECTED);
    expect(t.reads()).toBe(3);
    expect(t.slept).toEqual([10, 10]);
  });
});

describe("the stopped-app check", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("looks for both roles the app connects as: web and worker's runtime role and the control-plane role", async () => {
    vi.stubEnv("STOCKY_RUNTIME_ROLE", "");
    vi.stubEnv("STOCKY_CONTROL_PLANE_ROLE", "");
    const asked: unknown[][] = [];

    await readAppSessions({
      query: async (_sql: string, values: unknown[]) => {
        asked.push(values);
        return { rows: [] };
      },
    } as unknown as Parameters<typeof readAppSessions>[0]);

    expect(asked).toEqual([[["stocky_runtime", "stocky_control_plane"]]]);
  });
});

describe("a whole release, as the host sees it", () => {
  const MIGRATION_URL = "postgresql://owner@db.internal:5432/app";

  function releaseProcess(options: {
    env?: NodeJS.ProcessEnv;
    /** Exit code per step name; null is a step ended by a signal. */
    results?: Record<string, number | null>;
    /** What each look at the app's sessions finds; empty once it runs out. */
    looks?: AppSessions[][];
  }) {
    const spawned: { step: string; env: NodeJS.ProcessEnv }[] = [];
    const events: ReleaseEvent[] = [];
    const slept: number[] = [];
    const looks = [...(options.looks ?? [])];
    let lookCount = 0;
    return {
      spawned,
      events,
      slept,
      lookCount: () => lookCount,
      process: {
        env: options.env ?? { DATABASE_MIGRATION_URL: MIGRATION_URL },
        spawnStep: async (step: ReleaseStep, env: NodeJS.ProcessEnv) => {
          spawned.push({ step: step.name, env });
          const result = options.results?.[step.name];
          return result === undefined ? 0 : result;
        },
        readAppSessions: async () => {
          lookCount += 1;
          return looks.shift() ?? [];
        },
        log: (event: ReleaseEvent) => events.push(event),
        wait: {
          sleep: async (ms: number) => {
            slept.push(ms);
          },
        },
      },
    };
  }

  it("exits 0 when every step passed, each run as the migration owner", async () => {
    const r = releaseProcess({
      env: {
        DATABASE_MIGRATION_URL: MIGRATION_URL,
        DATABASE_URL: "postgresql://runtime@db.internal:5432/app",
      },
    });

    expect(await releaseExitCode(r.process)).toBe(0);
    expect(r.spawned.map((s) => s.step)).toEqual(
      RELEASE_STEPS.map((step) => step.name),
    );
    for (const { step, env } of r.spawned) {
      expect(env.DATABASE_URL, step).toBe(MIGRATION_URL);
    }
  });

  it("exits 1 when a step fails, so the host does not mark the release as passed", async () => {
    const r = releaseProcess({ results: { enforcement_drift: 3 } });

    expect(await releaseExitCode(r.process)).toBe(1);
    expect(r.spawned.at(-1)?.step).toBe("enforcement_drift");
    expect(r.events.at(-1)).toEqual({
      event: "release_failed",
      step: "enforcement_drift",
    });
  });

  it("treats a step that a signal ended as failed and runs nothing after it", async () => {
    const r = releaseProcess({ results: { tenant_roles: null } });

    expect(await releaseExitCode(r.process)).toBe(1);
    expect(r.spawned.at(-1)?.step).toBe("tenant_roles");
    expect(r.events).toContainEqual({
      event: "release_step_finished",
      step: "tenant_roles",
      exitCode: 1,
    });
  });

  it("refuses to start on the app's own database URL and runs no step", async () => {
    const r = releaseProcess({
      env: { DATABASE_URL: "postgresql://runtime@db.internal:5432/app" },
    });

    await expect(releaseExitCode(r.process)).rejects.toThrow(
      "DATABASE_URL alone is not accepted",
    );
    expect(r.spawned).toEqual([]);
    expect(r.lookCount()).toBe(0);
  });

  it("gives a just-stopped app 15 looks two seconds apart to disconnect", async () => {
    const closing = releaseProcess({
      looks: Array.from({ length: 14 }, () => WEB_CONNECTED),
    });

    expect(await releaseExitCode(closing.process)).toBe(0);
    expect(closing.slept).toEqual(Array.from({ length: 14 }, () => 2_000));

    const stillRunning = releaseProcess({
      looks: Array.from({ length: 15 }, () => WEB_CONNECTED),
    });

    expect(await releaseExitCode(stillRunning.process)).toBe(1);
    expect(stillRunning.lookCount()).toBe(15);
    expect(stillRunning.spawned).toEqual([]);
    expect(stillRunning.events).toEqual([
      {
        event: "release_blocked_app_connected",
        step: "migrate",
        connected: WEB_CONNECTED,
      },
    ]);
  });
});
