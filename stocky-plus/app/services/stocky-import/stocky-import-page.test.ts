/**
 * The Import from Stocky page in a real browser, with its own buttons pressed:
 * Import once sent "check", because the button submits the form before its
 * click handler runs, and pressing Import without a file made the next Check
 * import (issue 418). Its buttons are off while the store waits for its next
 * turn (R327-1).
 */
import { expect, it } from "vitest";
import { runInBrowser } from "../../test-utils/browser-page";

const PAGE = `
import { createRoot } from "react-dom/client";
import { createMemoryRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import StockyImport, { clientAction } from "../../routes/app.stocky-import";

const counts = {
  suppliers: { created: 1, reused: 0, archived: 0, fromVendors: 0 },
  supplierProducts: { added: 0, alreadyLinked: 0, notInCatalog: 0 },
  purchaseOrders: { added: 1, open: 0, alreadyImported: 0, deleted: 0, left: 0, withoutRate: 0, relocated: 0, relocatedTo: null },
  averageCosts: { set: 0, alreadySet: 0, notInCatalog: 0 },
  levels: { variants: 0, notInLocations: 0, notInCatalog: 0 },
};
const sent = [];
// What the server answers next, over the usual success.
let answer = {};
// Answers to come first, one a turn.
const answers = [];
// Without a connection every request fails, also those of the app around the page.
let online = true;
let failed = 0;
const reach = () => {
  if (!online) throw new TypeError("Failed to fetch");
};
const page = {
  index: true,
  Component: StockyImport,
  loader: () => (reach(), { planActive: true, planEnded: false, overLimit: null }),
  action: ({ request }) => clientAction({ serverAction: async () => {
    if (!online) failed++;
    reach();
    const form = await request.formData();
    const file = form.get("export");
    sent.push({ intents: form.getAll("intent"), file: file.name, text: await file.text() });
    return { ok: true, intent: form.get("intent"), counts, problems: [], problemCount: 0, problemList: null, waitMs: 0, ...answer, ...answers.shift() };
  } }),
};
const router = createMemoryRouter([{ path: "/", loader: () => (reach(), null), children: [page] }]);
createRoot(document.getElementById("root")).render(<RouterProvider router={router} />);

const until = async (ready) => {
  while (!ready()) await new Promise((resolve) => setTimeout(resolve, 20));
};
const button = (label) =>
  [...document.querySelectorAll("s-button")].find((each) => each.textContent === label);
const banner = () => document.querySelector("s-banner")?.getAttribute("heading");
const press = (label) => button(label).shadowRoot.querySelector("button").click();
const shownAfter = async (label) => {
  const before = sent.length;
  press(label);
  press(label);
  await until(() => sent.length > before && !button(label).hasAttribute("disabled"));
  return banner();
};

const chooseFile = () => {
  const chosen = new DataTransfer();
  chosen.items.add(new File(["made-up export"], "stocky.zip", { type: "application/zip" }));
  document.querySelector('input[type="file"]').files = chosen.files;
};

(async () => {
  await until(() => button("Import"));
  report(await scenario());
})();

async function scenario() {
`;

const PRESSES = `
  press("Import");
  await new Promise((resolve) => setTimeout(resolve, 200));
  const sentWithoutFile = sent.length;

  chooseFile();
  const shown = [];
  for (const label of ["Check file", "Import", "Check file"]) shown.push(await shownAfter(label));
  return { sentWithoutFile, sent, shown };
}`;

const WAIT = `
  answer = OUTCOME;
  chooseFile();
  press("Check file");
  const waiting = () => document.body.textContent.match(/You can send a file again in [^.]*/)?.[0] ?? null;
  const state = () => ({
    off: ["Check file", "Import"].map((label) => button(label).getAttribute("disabled")),
    waiting: waiting(),
  });
  await until(waiting);
  const atFirst = state();
  press("Import");
  await until(() => waiting() !== atFirst.waiting);
  const later = state();
  await until(() => !waiting());
  const after = state();
  press("Import");
  await until(() => sent.length === 2);
  return { atFirst, later, after, intents: sent.map(({ intents }) => intents[0]) };
}`;

const OUTCOMES = `
  chooseFile();
  answer = { ok: false, stopped: true, message: "Import the same file again." };
  const stopped = await shownAfter("Import");
  answer = { ok: false, message: "This is not a ZIP file." };
  const refused = await shownAfter("Import");

  answer = {
    problems: [{ where: "suppliers.csv, line 2", message: "First note" }],
    problemCount: 3,
    problemList: "File,Line,Note\\r\\n",
  };
  await shownAfter("Check file");
  const saved = [];
  URL.createObjectURL = (blob) => (saved.push(blob), "#");
  HTMLAnchorElement.prototype.click = function () { saved.push(this.download); };
  press("Download the list");
  return {
    stopped,
    refused,
    more: document.body.textContent.includes("And 2 more."),
    saved: [await saved[0].text(), saved[1]],
  };
}`;

const PARTS = `
  // 2,500 orders in the file, 500 of them imported earlier.
  const part = (done, added, left, more = {}) => ({
    waitMs: 1_000,
    counts: {
      ...counts,
      suppliers: { ...counts.suppliers, fromVendors: 1 },
      purchaseOrders: { ...counts.purchaseOrders, alreadyImported: done, added, left, ...more },
    },
  });
  const text = () => document.querySelector("s-page").textContent;
  const progress = () => text().match(/[0-9,]+ of [0-9,]+ purchase orders are in ProPo/)?.[0] ?? null;
  let skipped = 0;
  const now = Date.now;
  Date.now = () => now() + skipped;
  chooseFile();
`;

const GOES_ON = PARTS + `
  answers.push(
    { ...part(500, 1_000, 1_000, { open: 2 }), problems: [{ where: "suppliers.csv, line 2", message: "First note" }], problemCount: 1 },
    { ok: false, message: "ProPo is reading another Stocky export right now.", retry: true, waitMs: 0 },
    part(1_500, 900, 100, { open: 3, withoutRate: 2 }),
    part(2_400, 100, 0, { relocated: 4, relocatedTo: "Main street" }),
  );
  press("Import");
  await until(progress);
  const first = {
    banner: banner(),
    progress: progress(),
    next: /The next ones follow in 1 second/.test(text()),
    stayOpen: text().includes("Keep this page open until the import is finished"),
    off: ["Check file", "Import"].map((label) => button(label).getAttribute("disabled")),
  };
  // Another file chosen meanwhile is not the one that is being imported.
  const other = new DataTransfer();
  other.items.add(new File(["another export"], "other.zip", { type: "application/zip" }));
  document.querySelector('input[type="file"]').files = other.files;

  await until(() => sent.length === 2 && text().includes("follow in 15 seconds"));
  const refused = { banner: banner(), progress: progress() };
  await new Promise((resolve) => setTimeout(resolve, 600));
  const sentDuringPause = sent.length;
  skipped += 15_000;
  await until(() => progress()?.startsWith("2,400"));
  await until(() => banner() === "Import finished");
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  return {
    first, refused, sentDuringPause, sent,
    items: [...document.querySelectorAll("s-list-item")].map((item) => item.textContent)
      .filter((item) => /purchase order|First note/.test(item)),
  };
}`;

const STOPS = PARTS + `
  answers.push(
    { ok: false, stopped: true, message: "Something went wrong.", waitMs: 0 },
    part(0, 1_000, 500),
    { ok: false, stopped: true, message: "Something went wrong.", waitMs: 0 },
    part(1_000, 500, 0),
  );
  press("Import");
  await until(() => button("Go on"));
  const atStart = { banner: banner(), progress: progress() };
  press("Go on");
  await until(() => sent.length === 3 && button("Go on"));
  const partway = { banner: banner(), progress: progress() };
  await new Promise((resolve) => setTimeout(resolve, 600));
  const sentWhileStopped = sent.length;
  skipped += 15_000;
  await until(() => !button("Go on").hasAttribute("disabled"));
  press("Go on");
  const goneAtOnce = !button("Go on");
  await until(() => banner() === "Import finished");
  return {
    atStart, partway, sentWhileStopped, goneAtOnce,
    intents: sent.map(({ intents }) => intents[0]),
    added: text().includes("1,500 purchase orders added"),
  };
}`;

const OFFLINE = PARTS + `
  answers.push(part(0, 1_000, 500), part(1_000, 500, 0));
  press("Import");
  await until(progress);
  online = false;
  const shown = [];
  for (const failure of [1, 2]) {
    await until(() => failed === failure && text().includes("follow in 15 seconds"));
    shown.push(banner() + ": " + progress());
    await new Promise((resolve) => setTimeout(resolve, 600));
    online = failure === 2;
    skipped += 15_000;
  }
  await until(() => banner() === "Import finished");
  return { shown, sent, added: text().includes("1,500 purchase orders added") };
}`;

it("stays on the page while there is no connection, and goes on by itself when it is back", async () => {
  const file = { file: "stocky.zip", text: "made-up export" };
  const running = "The import is running: 1,000 of 1,500 purchase orders are in ProPo";
  expect(await runInBrowser(PAGE + OFFLINE, __dirname)).toEqual({
    shown: [running, running],
    sent: ["import", "continue"].map((intent) => ({ intents: [intent], ...file })),
    added: true,
  });
}, 90_000);

it("adds a long history part by part after one press, with the same file, and sums it up", async () => {
  const file = { file: "stocky.zip", text: "made-up export" };
  expect(await runInBrowser(PAGE + GOES_ON, __dirname)).toEqual({
    first: {
      banner: "The import is running",
      progress: "1,500 of 2,500 purchase orders are in ProPo",
      next: true,
      stayOpen: true,
      off: ["true", "true"],
    },
    refused: { banner: "The import is running", progress: "1,500 of 2,500 purchase orders are in ProPo" },
    sentDuringPause: 2,
    sent: ["import", "continue", "continue", "continue"].map((intent) => ({ intents: [intent], ...file })),
    items: [
      "2,000 purchase orders added (5 still open, counted as incoming stock); 500 already imported and kept as they are.",
      "3 suppliers added for purchase orders Stocky made out to a vendor.",
      "2 open purchase orders are in another currency and came in without an exchange rate. The notes on each order say what to do.",
      "4 purchase orders had no receive location in this store and were set to Main street.",
      "suppliers.csv, line 2: First note",
    ],
  });
}, 90_000);

it("stops with what is in so far when a part fails, and goes on from there when asked", async () => {
  expect(await runInBrowser(PAGE + STOPS, __dirname)).toEqual({
    atStart: { banner: "The import stopped partway", progress: null },
    partway: {
      banner: "The import stopped partway",
      progress: "1,000 of 1,500 purchase orders are in ProPo",
    },
    sentWhileStopped: 3,
    goneAtOnce: true,
    intents: ["import", "import", "continue", "continue"],
    added: true,
  });
}, 90_000);

it("says whether an import stopped or never began, and saves the whole list of notes", async () => {
  expect(await runInBrowser(PAGE + OUTCOMES, __dirname)).toEqual({
    stopped: "The import stopped partway",
    refused: "The file was not imported",
    more: true,
    saved: ["File,Line,Note\r\n", "stocky-import-notes.csv"],
  });
}, 90_000);

it("sends what the pressed button says, once, with the chosen file, and nothing without one", async () => {
  const file = { file: "stocky.zip", text: "made-up export" };
  expect(await runInBrowser(PAGE + PRESSES, __dirname)).toEqual({
    sentWithoutFile: 0,
    sent: [
      { intents: ["check"], ...file },
      { intents: ["import"], ...file },
      { intents: ["check"], ...file },
    ],
    shown: ["What the import will do", "Import finished", "What the import will do"],
  });
}, 90_000);

it.each([
  ["a check", {}],
  ["a refused upload (R327-2)", { ok: false, message: "This is not a ZIP file." }],
])("keeps both buttons off and counts down while the store waits after %s", async (_, outcome) => {
  const script = PAGE + WAIT.replace("OUTCOME", JSON.stringify({ ...outcome, waitMs: 1_500 }));
  expect(await runInBrowser(script, __dirname)).toEqual({
    atFirst: { off: ["true", "true"], waiting: "You can send a file again in 2 seconds" },
    later: { off: ["true", "true"], waiting: "You can send a file again in 1 second" },
    after: { off: [null, null], waiting: null },
    intents: ["check", "import"],
  });
}, 90_000);
