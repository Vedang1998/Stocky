import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

/**
 * The vitest configs CI runs in full (see .github/workflows/ci.yml): the
 * default one with `npm test`, and the four database suites with their own
 * `npm run test:*` steps that take no file list.
 */
const CONFIGS_RUN_IN_CI = [
  "vitest.config.ts",
  "vitest.db-isolation.config.ts",
  "vitest.migrations.config.ts",
  "vitest.sync-integration.config.ts",
  "vitest.tenant-access.config.ts",
];

/** Test files that are on purpose in no config CI runs, each with its reason. */
const NOT_RUN_ON_PURPOSE: Record<string, string> = {
  "scripts/vitest/migrations-name-filter-probes.test.ts":
    "holds skip and todo probes for the reporter; vitest.migrations-name-filter-probes.config.ts says it is not in the release suite",
};

const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;

type Selection = { include?: string[]; exclude?: string[] };

async function selections(): Promise<Selection[]> {
  return Promise.all(
    CONFIGS_RUN_IN_CI.map(async (config) => {
      const loaded = (await import(path.join(ROOT, config))) as {
        default: { test?: Selection };
      };
      return loaded.default.test ?? {};
    }),
  );
}

function trackedTestFiles(): string[] {
  return execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard"],
    { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  )
    .split("\n")
    .filter((file) => TEST_FILE.test(file) && !file.includes("node_modules/"));
}

function isRun(file: string, { include = [], exclude = [] }: Selection) {
  return (
    include.some((glob) => path.matchesGlob(file, glob)) &&
    !exclude.some((glob) => path.matchesGlob(file, glob))
  );
}

describe("the test files CI runs", () => {
  it("include every test file in the repository, so a new test cannot be skipped by its name or folder", async () => {
    const configs = await selections();
    const notRun = trackedTestFiles().filter(
      (file) =>
        !(file in NOT_RUN_ON_PURPOSE) &&
        !configs.some((selection) => isRun(file, selection)),
    );
    expect(
      notRun,
      "These test files are picked up by no vitest config that CI runs in full. " +
        "Rename the file to *.test.ts inside a covered folder, add its folder to a config CI runs, " +
        "or list it in NOT_RUN_ON_PURPOSE with the reason.",
    ).toEqual([]);
  });

  it("do not list a test file that no longer exists or is picked up after all", async () => {
    const configs = await selections();
    const files = new Set(trackedTestFiles());
    for (const file of Object.keys(NOT_RUN_ON_PURPOSE)) {
      expect(files.has(file), `${file} is gone`).toBe(true);
      expect(
        configs.some((selection) => isRun(file, selection)),
        `${file} is run after all`,
      ).toBe(false);
    }
  });

  it("see a test file hidden by its name or folder", () => {
    const configs = [
      { include: ["app/**/*.test.ts"], exclude: ["app/tenant/**/*.test.ts"] },
    ];
    const run = (file: string) => configs.some((c) => isRun(file, c));
    expect(run("app/lib/x.test.ts")).toBe(true);
    expect(run("app/lib/x.test.tsx")).toBe(false);
    expect(run("app/lib/x.spec.ts")).toBe(false);
    expect(run("lib/x.test.ts")).toBe(false);
    expect(run("app/tenant/x.test.ts")).toBe(false);
  });
});
