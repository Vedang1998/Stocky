import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_HOME, APP_NAV_ITEMS, SETTINGS_SECTIONS } from "./navigation";

const ROUTES_DIR = join(__dirname, "..", "routes");

/**
 * Flat-routes files that can render an app path: /app -> app._index,
 * /app/x -> app.x, or app.x._index when the section has child routes, and
 * /app/x/y -> app.x_.y when it does not nest in its section's page.
 */
function routeFilesFor(href: string): string[] {
  const segments = href.split("/").filter(Boolean);
  if (segments.length === 1) return [join(ROUTES_DIR, `${segments[0]}._index.tsx`)];
  const name = segments.join(".");
  const unnested = name.replace(/\.([^.]+)$/, "_.$1");
  return [name, unnested]
    .flatMap((base) => [`${base}.tsx`, `${base}._index.tsx`])
    .map((file) => join(ROUTES_DIR, file));
}

describe("app navigation", () => {
  const items = [APP_HOME, ...APP_NAV_ITEMS];

  it.each(items)("$label links to a page that renders", ({ href }) => {
    const file = routeFilesFor(href).find((candidate) => existsSync(candidate));
    expect(file, `${href} has no route module`).toBeDefined();
    expect(readFileSync(file!, "utf8")).toMatch(/^export default function /m);
  });

  it("sends every other page to the replenishment table, not to the custom worksheet form", () => {
    const appDir = join(__dirname, "..");
    const linking = readdirSync(appDir, { recursive: true, encoding: "utf8" })
      .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
      .filter((file) => readFileSync(join(appDir, file), "utf8").includes('"/app/replenishment"'))
      .map((file) => file.replaceAll("\\", "/"));
    // A saved worksheet leads back to the page that lists the saved ones.
    expect(linking.sort()).toEqual([
      "routes/app.replenishment_.$worksheetId.tsx",
      "routes/app.replenishment_.live._index.tsx",
    ]);
  });

  it("keeps every destination inside the embedded app", () => {
    for (const { href } of items) {
      expect(href).toMatch(/^\/app(\/[a-z-]+)*$/);
    }
  });

  it("has no duplicate labels or destinations", () => {
    expect(new Set(items.map((item) => item.label)).size).toBe(items.length);
    expect(new Set(items.map((item) => item.href)).size).toBe(items.length);
  });

  it("lists Suppliers and Reports among the first items and Settings last", () => {
    const labels = APP_NAV_ITEMS.map((item) => item.label);
    expect(labels.indexOf("Suppliers")).toBeLessThan(5);
    expect(labels.indexOf("Reports")).toBeLessThan(5);
    expect(labels.at(-1)).toBe("Settings");
  });

  it("links every settings destination to a page that renders", () => {
    for (const { links } of SETTINGS_SECTIONS) {
      for (const { href } of links) {
        const segments = href.split("/").filter(Boolean).join(".");
        const candidates = [
          `${segments}.tsx`,
          `${segments.replace(/\.([^.]+)$/, "_.$1")}.tsx`,
        ].map((file) => join(ROUTES_DIR, file));
        const file = candidates.find((candidate) => existsSync(candidate));
        expect(file, `${href} has no route module`).toBeDefined();
        // A data-only route has a loader but no page; it would show raw JSON.
        expect(readFileSync(file!, "utf8")).toMatch(/^export default function /m);
      }
    }
  });
});
