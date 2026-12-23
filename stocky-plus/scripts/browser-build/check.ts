import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * What Prisma's client leaves in a page script when browser code imports a
 * value from a file that reaches `@prisma/client`. No browser can resolve it,
 * so the page's script never runs, while the build itself succeeds.
 */
const PRISMA_IMPORT = ".prisma/client";

/** The built scripts under `clientDir`, and those that import Prisma. */
export function checkBrowserScripts(clientDir: string): {
  scripts: string[];
  withPrisma: string[];
} {
  const scripts = readdirSync(clientDir, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.m?js$/.test(file))
    .sort();
  return {
    scripts,
    withPrisma: scripts.filter((file) =>
      readFileSync(join(clientDir, file), "utf8").includes(PRISMA_IMPORT),
    ),
  };
}
