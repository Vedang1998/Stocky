import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { waitForStoppedApp, type AppSessions } from "./drain";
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
