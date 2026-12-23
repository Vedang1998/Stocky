/**
 * Fails when a built page script imports Prisma. Run after `npm run build`:
 *   npm run build:check-browser
 */
import { checkBrowserScripts } from "./check";

const CLIENT_DIR = "build/client";

const { scripts, withPrisma } = checkBrowserScripts(CLIENT_DIR);
if (scripts.length === 0) {
  console.error(`No scripts in ${CLIENT_DIR}. Run npm run build first.`);
  process.exitCode = 1;
} else if (withPrisma.length > 0) {
  console.error(
    [
      "These page scripts import Prisma, so no browser can load them:",
      ...withPrisma.map((file) => `  ${file}`),
      "A component, or a route's browser part, imports a value from a file that",
      "reaches @prisma/client. Move that value to a file with no server imports,",
      "or import only its type.",
    ].join("\n"),
  );
  process.exitCode = 1;
} else {
  console.log(`Checked ${scripts.length} page scripts: none imports Prisma.`);
}
