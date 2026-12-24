/**
 * Runs a page script in a real headless Chrome, for tests of what a click
 * sends: server-rendered markup cannot show the order in which a button, its
 * form and React handle one click. The page and its report go through a
 * server on this machine; nothing here reaches the network.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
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
 * test must press `shadowRoot.querySelector("button")`. Any `disabled`
 * attribute, "false" too, turns it off. Checked against
 * https://cdn.shopify.com/shopifycloud/polaris.js on 2026-12-24.
 */
const S_BUTTON = `
customElements.define("s-button", class extends HTMLElement {
  constructor() {
    super();
    const inner = document.createElement("button");
    inner.append(document.createElement("slot"));
    inner.addEventListener("click", (event) => {
      if (this.hasAttribute("disabled")) event.stopPropagation();
      else if (this.getAttribute("type") === "submit") this.closest("form")?.requestSubmit();
    });
    this.attachShadow({ mode: "open" }).append(inner);
  }
});`;

const REPORT_DEADLINE_MS = 60_000;

const PAGE = `<!doctype html><meta charset="utf-8"><body><div id="root"></div><script>${S_BUTTON}
const send = (outcome) => fetch("/report", { method: "POST", body: JSON.stringify(outcome) });
window.report = (result) => send({ result });
window.onerror = (message) => send({ failure: String(message) });
window.onunhandledrejection = (event) => send({ failure: String(event.reason) });
</script><script src="/page.js"></script></body>`;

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
  let settle!: (outcome: { result?: Result; failure?: string }) => void;
  const reported = new Promise<{ result?: Result; failure?: string }>((resolve) => (settle = resolve));
  const server = createServer(async (request, response) => {
    if (request.url === "/report") {
      settle(JSON.parse(await text(request)));
      response.end();
    } else if (request.url === "/page.js") {
      response.setHeader("Content-Type", "text/javascript; charset=utf-8");
      response.end(bundle.outputFiles[0].text);
    } else {
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.end(PAGE);
    }
  }).listen(0, "127.0.0.1");
  await once(server, "listening");

  const profile = mkdtempSync(join(tmpdir(), "browser-page-"));
  const chrome = spawn(
    chromePath(),
    [
      "--headless",
      "--no-sandbox",
      "--disable-gpu",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    ],
    // Its own process group, so its helper processes can be stopped with it.
    { stdio: "ignore", detached: true },
  );
  const closed = once(chrome, "close");
  const deadline = setTimeout(
    () => settle({ failure: `nothing was reported in ${REPORT_DEADLINE_MS / 1000} seconds` }),
    REPORT_DEADLINE_MS,
  );
  chrome.on("exit", (code) => settle({ failure: `Chrome stopped with exit code ${code}` }));
  try {
    const { result, failure } = await reported;
    if (failure !== undefined) throw new Error(`The page failed: ${failure}`);
    return result as Result;
  } finally {
    clearTimeout(deadline);
    if (chrome.exitCode === null && chrome.pid) process.kill(-chrome.pid, "SIGKILL");
    await closed;
    server.close();
    server.closeAllConnections();
    await rm(profile, { recursive: true, force: true, maxRetries: 10 });
  }
}
