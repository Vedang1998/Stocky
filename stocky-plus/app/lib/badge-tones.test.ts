/**
 * Built for Shopify 4.3.3: red is for errors and destructive actions. A
 * badge written red in markup must name a state that blocks the merchant;
 * a state that only asks for attention, such as an overdue purchase order,
 * uses the warning tone. This scan reads one-line markup badges only; the
 * purchase order status map is checked below.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  listProductionTypeScriptModulesRecursive as sourceFiles,
  toPosixRelative,
} from "./order-facts/admin-read/safety/production-modules";
import { STATUS_TONES } from "./purchasing/status";

const ROOT = join(__dirname, "..", "..");

/** Over limit blocks new work until the store is back under its plan. */
const RED_BADGES = new Set(["Over limit"]);

function redBadges(): Array<{ file: string; label: string }> {
  return ["routes", "components"]
    .flatMap((dir) => sourceFiles(join(ROOT, "app", dir)))
    .filter((path) => path.endsWith(".tsx"))
    .flatMap((path) =>
      [
        ...readFileSync(path, "utf8").matchAll(
          /<s-badge\s+tone="critical"[^>]*>([^<]*)<\/s-badge>/g,
        ),
      ].map((match) => ({
        file: toPosixRelative(ROOT, path),
        label: match[1].trim(),
      })),
    );
}

describe("red badges", () => {
  it("are kept for states that block the merchant", () => {
    const found = redBadges();
    expect(found.map((badge) => badge.label)).toContain("Over limit");
    expect(found.filter((badge) => !RED_BADGES.has(badge.label))).toEqual([]);
  });

  it("show an overdue purchase order as a warning", () => {
    expect(redBadges().map((badge) => badge.label)).not.toContain("Overdue");
  });

  it("never mark a purchase order status red", () => {
    // Cancelled is an end state the merchant chose, like Closed.
    expect(STATUS_TONES.CANCELLED).toBe("neutral");
    expect(Object.values(STATUS_TONES)).not.toContain("critical");
  });
});
