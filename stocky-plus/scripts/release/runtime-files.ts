/**
 * Finds what the web server or the worker needs but the deployed app would not
 * have. The runtime image is built from a clean checkout, so a file that only
 * exists after a command on a developer's computer or in CI is missing there,
 * and so is a package listed under devDependencies.
 */
import { readFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import path from "node:path";
import { build } from "esbuild";

/** Reached modules that use the disk or their own location, with the reason. */
export const DISK_USERS: Readonly<Record<string, string>> = {
  "app/lib/pdf/document.server.ts":
    "reads the printed papers' fonts from app/assets/fonts",
  "app/lib/order-facts/sync/ordinal-ack.ts": "temporary import files",
  "app/lib/order-facts/sync/scratch-owner.ts": "temporary import files",
  "app/lib/order-facts/sync/scratch-quota.ts": "temporary import files",
  "app/lib/order-facts/sync/source-digest.ts": "temporary import files",
  "app/lib/order-facts/sync/source-sort.ts": "temporary import files",
  "app/lib/order-facts/sync/source-stage.ts": "temporary import files",
  "app/sync/fair-claim-query.server.ts":
    "reads the dispatcher's source in a check that only tests call",
};

/** Modules that can read a file the bundle does not show. */
const DISK_MODULES = new Set(["fs", "fs/promises", "module", "child_process"]);
const OWN_LOCATION =
  /import\.meta\.(url|dirname|filename)|\b__(dirname|filename)\b|\bprocess\.cwd\(/;

/** The paths the Dockerfile's runtime stage copies from the checkout. */
export function runtimeImagePaths(dockerfile: string): string[] {
  const stage = dockerfile
    .split(/^FROM /m)
    .find((text) => /^\S+ AS runtime\s/.test(text));
  if (!stage) throw new Error("The Dockerfile has no runtime stage");
  return [...stage.matchAll(/^COPY (?!--from=)(.+)$/gm)].flatMap(([, paths]) =>
    paths.trim().split(/\s+/).slice(0, -1),
  );
}

function packageName(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

export async function findMissingRuntimeFiles(input: {
  root: string;
  /** Entry files of the process, relative to `root`. */
  entryPoints: string[];
  /** Files in the repository, relative to `root`. */
  trackedFiles: ReadonlySet<string>;
  /** Files and folders the process finds next to it, relative to `root`. */
  imagePaths: string[];
  /** Packages installed with it. */
  packages: ReadonlySet<string>;
  diskUsers: Readonly<Record<string, string>>;
}): Promise<string[]> {
  const { metafile } = await build({
    absWorkingDir: input.root,
    entryPoints: input.entryPoints,
    bundle: true,
    packages: "external",
    platform: "node",
    format: "esm",
    write: false,
    outdir: "unused",
    metafile: true,
    logLevel: "silent",
  });

  const problems: string[] = [];
  const unusedEntries = new Set(Object.keys(input.diskUsers));
  for (const [file, { imports }] of Object.entries(metafile.inputs)) {
    if (!input.trackedFiles.has(file)) {
      problems.push(`${file} is not in the repository`);
    } else if (
      !input.imagePaths.some(
        (included) => file === included || file.startsWith(`${included}/`),
      )
    ) {
      problems.push(`${file} is not copied into the runtime image`);
    }

    const external = imports
      .filter((imported) => imported.external)
      .map((imported) => imported.path.replace(/^node:/, ""));
    for (const specifier of external) {
      if (builtinModules.includes(specifier)) continue;
      const name = packageName(specifier);
      if (!input.packages.has(name)) {
        problems.push(`${file} imports ${name}, which is not in dependencies`);
      }
    }

    const usesDisk =
      external.some((specifier) => DISK_MODULES.has(specifier)) ||
      OWN_LOCATION.test(await readFile(path.join(input.root, file), "utf8"));
    if (usesDisk) unusedEntries.delete(file);
    if (usesDisk && !(file in input.diskUsers)) {
      problems.push(
        `${file} uses the disk or its own location: make sure the deployed ` +
          "app has what it reads, then list it in DISK_USERS",
      );
    }
  }
  for (const file of unusedEntries) {
    problems.push(`${file} no longer needs its entry in DISK_USERS`);
  }
  return problems.sort();
}
