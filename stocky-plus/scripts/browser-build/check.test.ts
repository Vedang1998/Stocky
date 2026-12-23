import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkBrowserScripts } from "./check";

describe("checkBrowserScripts", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "browser-build-"));
    mkdirSync(join(dir, "assets", "nested"), { recursive: true });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("names every script that imports Prisma, in any folder", () => {
    writeFileSync(join(dir, "assets/page.js"), 'import{a}from"./money.js";');
    writeFileSync(join(dir, "assets/money.js"), 'import".prisma/client/index-browser";');
    writeFileSync(join(dir, "assets/nested/other.mjs"), 'import(".prisma/client/index-browser")');
    writeFileSync(join(dir, "assets/notes.txt"), ".prisma/client");
    expect(checkBrowserScripts(dir)).toEqual({
      scripts: ["assets/money.js", "assets/nested/other.mjs", "assets/page.js"],
      withPrisma: ["assets/money.js", "assets/nested/other.mjs"],
    });
  });

  it("finds no scripts in an empty build", () => {
    expect(checkBrowserScripts(dir)).toEqual({ scripts: [], withPrisma: [] });
  });
});
