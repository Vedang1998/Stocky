import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  DISK_USERS,
  findMissingRuntimeFiles,
  runtimeImagePaths,
} from "./runtime-files";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

async function appInput() {
  const [dockerfile, manifest, routes] = await Promise.all([
    readFile(path.join(ROOT, "Dockerfile"), "utf8"),
    readFile(path.join(ROOT, "package.json"), "utf8"),
    readdir(path.join(ROOT, "app/routes"), { recursive: true }),
  ]);
  const { dependencies, scripts } = JSON.parse(manifest) as {
    dependencies: Record<string, string>;
    scripts: Record<string, string>;
  };
  const worker = scripts.worker.replace(/^tsx /, "");
  const web = [
    "server/action-origins.mjs",
    "app/root.tsx",
    "app/entry.server.tsx",
    ...routes
      .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
      .map((file) => `app/routes/${file}`),
  ];
  return {
    root: ROOT,
    entryPoints: [worker, ...web],
    trackedFiles: new Set(
      execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" })
        .split("\0")
        .filter(Boolean),
    ),
    imagePaths: runtimeImagePaths(dockerfile),
    packages: new Set(Object.keys(dependencies)),
    diskUsers: DISK_USERS,
  };
}

describe("the deployed app", () => {
  it("has every file and package the web server and the worker need", async () => {
    expect(await findMissingRuntimeFiles(await appInput())).toEqual([]);
  });

  it("reads the runtime stage's own copies only", () => {
    expect(
      runtimeImagePaths(
        [
          "FROM node AS build",
          "COPY . .",
          "FROM base AS runtime",
          "COPY package.json .npmrc ./",
          "COPY app ./app",
          "COPY --from=build /app/build ./build",
          "",
        ].join("\n"),
      ),
    ).toEqual(["package.json", ".npmrc", "app"]);
  });
});

describe("findMissingRuntimeFiles", () => {
  let root: string | undefined;

  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    root = undefined;
  });

  async function problems(
    files: Record<string, string>,
    options: { untracked?: string[]; diskUsers?: Record<string, string> } = {},
  ) {
    root = await mkdtemp(path.join(tmpdir(), "runtime-files-"));
    for (const [file, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), text);
    }
    return findMissingRuntimeFiles({
      root,
      entryPoints: ["app/worker.ts"],
      trackedFiles: new Set(
        Object.keys(files).filter((file) => !options.untracked?.includes(file)),
      ),
      imagePaths: ["app"],
      packages: new Set(["bullmq"]),
      diskUsers: options.diskUsers ?? {},
    });
  }

  it("accepts tracked files, installed packages and types from anywhere", async () => {
    expect(
      await problems({
        "app/worker.ts":
          'import type { T } from "vitest"; import { Queue } from "bullmq"; import path from "node:path"; import { a } from "./a"; console.log(Queue, path, a as T);',
        "app/a.ts": "export const a: unknown = 1;",
      }),
    ).toEqual([]);
  });

  it("names a generated file, a file outside the image and a development package", async () => {
    expect(
      await problems(
        {
          "app/worker.ts":
            'import { v } from "vitest"; import s from "./types/schema.json"; import { t } from "../scripts/t"; console.log(v, s, t);',
          "app/types/schema.json": "{}",
          "scripts/t.ts": "export const t = 1;",
        },
        { untracked: ["app/types/schema.json"] },
      ),
    ).toEqual([
      "app/types/schema.json is not in the repository",
      "app/worker.ts imports vitest, which is not in dependencies",
      "scripts/t.ts is not copied into the runtime image",
    ]);
  });

  it("asks about a module that reads the disk until it is listed", async () => {
    const files = {
      "app/worker.ts": 'import("./read");',
      "app/read.ts":
        'import { readFileSync } from "node:fs"; console.log(readFileSync(new URL("./x.json", import.meta.url)));',
    };
    expect(await problems(files)).toEqual([
      expect.stringMatching(/^app\/read\.ts uses the disk/),
    ]);
    expect(
      await problems(files, { diskUsers: { "app/read.ts": "why" } }),
    ).toEqual([]);
  });

  it("asks about a module that can load a file without an import (R365-2)", async () => {
    expect(
      await problems({
        "app/worker.ts":
          'import { createRequire } from "node:module"; console.log(createRequire("/app/")("./types/schema.json"));',
      }),
    ).toEqual([expect.stringMatching(/^app\/worker\.ts uses the disk/)]);
  });

  it("names a listed module that does not read the disk any more", async () => {
    expect(
      await problems(
        { "app/worker.ts": "export const a = 1;" },
        { diskUsers: { "app/worker.ts": "why" } },
      ),
    ).toEqual(["app/worker.ts no longer needs its entry in DISK_USERS"]);
  });
});
