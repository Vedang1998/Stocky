/**
 * Runs a page script in a real headless Chrome, for tests of what a click
 * sends: server-rendered markup cannot show the order in which a button, its
 * form and React handle one click. Nothing here reaches the network.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build, type Plugin } from "esbuild";

const CHROME_PATHS = [
  process.env.CHROME_PATH,
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/opt/pw-browsers/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];

function chromePath(): string {
  const found = CHROME_PATHS.find((path) => path && existsSync(path));
  if (!found) {
    throw new Error("This test needs Chrome. Install it, or set CHROME_PATH to a Chrome or Chromium program.");
  }
  return found;
}

/** The build of a page leaves its server modules out; here they are empty. */
const withoutServerModules: Plugin = {
  name: "without-server-modules",
  setup(builder) {
    builder.onResolve({ filter: /(\.server|\/server)$/ }, ({ path }) => ({
      path,
      namespace: "server-module",
    }));
    builder.onLoad({ filter: /.*/, namespace: "server-module" }, () => ({
      contents: "module.exports = {};",
    }));
  },
};

/**
 * Shopify's `s-button` as far as forms go. A press lands on a button in its
 * shadow root, and that one submits the form before the click reaches React's
 * `onClick`. `click()` on the `s-button` itself runs in the other order, so a
 * test must press `shadowRoot.querySelector("button")`. Checked against
 * https://cdn.shopify.com/shopifycloud/polaris.js on 2026-12-24.
 */
const S_BUTTON = `
customElements.define("s-button", class extends HTMLElement {
  constructor() {
    super();
    const inner = document.createElement("button");
    inner.append(document.createElement("slot"));
    inner.addEventListener("click", (event) => {
      if (!["false", null].includes(this.getAttribute("disabled"))) event.stopPropagation();
      else if (this.getAttribute("type") === "submit") this.closest("form")?.requestSubmit();
    });
    this.attachShadow({ mode: "open" }).append(inner);
  }
});`;

/**
 * Bundle `script`, whose imports are relative to `resolveDir`, run it in a page
 * with an empty `<div id="root">`, and return what it passed to `report`.
 */
export async function runInBrowser<Result>(script: string, resolveDir: string): Promise<Result> {
  const bundle = await build({
    stdin: { contents: script, resolveDir, loader: "tsx" },
    bundle: true,
    write: false,
    format: "iife",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"development"' },
    plugins: [withoutServerModules],
    logLevel: "silent",
  });
  const dir = mkdtempSync(join(tmpdir(), "browser-page-"));
  try {
    writeFileSync(join(dir, "page.js"), bundle.outputFiles[0].text);
    writeFileSync(
      join(dir, "index.html"),
      `<!doctype html><meta charset="utf-8"><body><div id="root"></div><script>${S_BUTTON}
const show = (kind, value) => {
  const output = document.createElement("output");
  output.id = kind;
  output.textContent = encodeURIComponent(value);
  document.body.append(output);
};
window.report = (result) => show("report", JSON.stringify(result));
window.onerror = (message) => show("failure", String(message));
window.onunhandledrejection = (event) => show("failure", String(event.reason));
</script><script src="page.js"></script></body>`,
    );
    const { stdout } = await promisify(execFile)(
      chromePath(),
      [
        "--headless",
        "--no-sandbox",
        "--disable-gpu",
        `--user-data-dir=${join(dir, "profile")}`,
        // Chrome skips its timers ahead inside this budget, but reading a chosen
        // file takes real time. A page that polls every 20 ms used up ten
        // seconds of it before a busy machine had read the file.
        "--virtual-time-budget=10000000",
        "--dump-dom",
        pathToFileURL(join(dir, "index.html")).href,
      ],
      { maxBuffer: 20_000_000, timeout: 60_000 },
    );
    const read = (kind: string) => new RegExp(`<output id="${kind}">([^<]*)</output>`).exec(stdout)?.[1];
    const failure = read("failure");
    if (failure !== undefined) throw new Error(`The page failed: ${decodeURIComponent(failure)}`);
    const report = read("report");
    if (report === undefined) throw new Error("The page reported nothing.");
    return JSON.parse(decodeURIComponent(report)) as Result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
