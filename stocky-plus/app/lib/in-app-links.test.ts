import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const APP_DIR = path.join(ROOT, "app");

// Routes that answer with a file. Anything else without a page is a data
// endpoint for forms and fetches, and a link to it opens a blank page.
const DOWNLOAD_ROUTE =
  /\.(export|csv|pdf|document|pick-list|count-sheet|receiver|labels)\.tsx?$/;

type RouteNode = {
  path?: string;
  index?: boolean;
  file: string;
  children?: RouteNode[];
};

type Target = { pattern: string[]; file: string };

function loadTargets(): Target[] {
  const bin = path.join(ROOT, "node_modules/.bin/react-router");
  const tree = JSON.parse(
    execFileSync(bin, ["routes", "--json"], { cwd: ROOT, encoding: "utf8" }),
  ) as RouteNode[];
  const targets: Target[] = [];
  const walk = (nodes: RouteNode[], prefix: string[]) => {
    for (const node of nodes) {
      const own = (node.path ?? "").split("/").filter(Boolean);
      const pattern = [...prefix, ...own];
      if (node.index || own.length > 0 || !node.children) {
        targets.push({ pattern, file: node.file });
      }
      if (node.children) walk(node.children, pattern);
    }
  };
  walk(tree, []);
  return targets;
}

function matchRoute(targets: Target[], segments: string[]): Target | null {
  let best: Target | null = null;
  let bestScore = -1;
  for (const target of targets) {
    let ok = true;
    let score = 0;
    for (let i = 0; i < target.pattern.length; i++) {
      const part = target.pattern[i]!;
      if (part === "*") break;
      if (i >= segments.length) {
        ok = false;
        break;
      }
      if (part.startsWith(":")) continue;
      if (part !== segments[i]) {
        ok = false;
        break;
      }
      score++;
    }
    const splat = target.pattern.includes("*");
    if (ok && (splat || target.pattern.length === segments.length)) {
      if (score > bestScore) {
        best = target;
        bestScore = score;
      }
    }
  }
  return best;
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (
      /\.tsx?$/.test(entry.name) &&
      !/\.(test|d)\.tsx?$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

const INTERPOLATION = /\$\{(?:[^{}`]|`(?:[^`$]|\$\{[^}]*\})*`)*\}/g;

function linksIn(rawSource: string): { path: string; line: number }[] {
  const source = rawSource.replace(INTERPOLATION, "${x}");
  const consts = new Map<string, string>();
  for (const m of source.matchAll(
    /const (\w+)\s*=\s*["'`](\/app[^"'`]*)["'`]/g,
  )) {
    consts.set(m[1]!, m[2]!);
  }
  const found: { path: string; line: number }[] = [];
  const attribute =
    /\b(?:href|to)\s*[=:]\s*(?:\{\s*)?(?:["'`](\/app[^"'`]*)["'`]|(\w+))/g;
  for (const m of source.matchAll(attribute)) {
    const raw = m[1] ?? consts.get(m[2] ?? "");
    if (!raw) continue;
    const cleaned = raw
      .replace(/\$\{[^}]*\}\s*$/, "")
      .replace(/\$\{[^}]*\}/g, "x")
      .split(/[?#]/)[0]!
      .replace(/\/+$/, "");
    if (!cleaned || cleaned === "/app") continue;
    found.push({
      path: cleaned,
      line: source.slice(0, m.index).split("\n").length,
    });
  }
  return found;
}

// Reads links written as text or as a constant in the same file. An address
// built by a function, or passed to navigate() or redirect(), is not seen.
describe("links inside the app", () => {
  it("every link points to a page or a download that exists", () => {
    const targets = loadTargets();
    const hasDefaultExport = (file: string) =>
      /export default/.test(readFileSync(path.join(APP_DIR, file), "utf8"));
    const problems: string[] = [];
    for (const file of sourceFiles(APP_DIR)) {
      const source = readFileSync(file, "utf8");
      for (const link of linksIn(source)) {
        const segments = link.path.split("/").filter(Boolean);
        const where = `${path.relative(ROOT, file)}:${link.line} ${link.path}`;
        const target = matchRoute(targets, segments);
        if (!target) {
          problems.push(`${where} matches no route`);
          continue;
        }
        if (
          !hasDefaultExport(target.file) &&
          !DOWNLOAD_ROUTE.test(target.file)
        ) {
          problems.push(
            `${where} reaches ${target.file}, which is neither a page nor a download`,
          );
        }
      }
    }
    expect(problems).toEqual([]);
  });
});
