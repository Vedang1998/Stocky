/**
 * The Import from Stocky page in a real browser, with its own buttons pressed:
 * Import once sent "check", because the button submits the form before its
 * click handler runs, and pressing Import without a file made the next Check
 * import (issue 418). Its buttons are off while the store waits for its next
 * turn (R327-1).
 */
import { expect, it } from "vitest";
import { runInBrowser } from "../../test-utils/browser-page";

const page = (start: object = {}) => `
import { createRoot } from "react-dom/client";
import { createMemoryRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import StockyImport, { clientAction, clientLoader, shouldRevalidate } from "../../routes/app.stocky-import";

const counts = {
  suppliers: { created: 1, reused: 0, archived: 0, fromVendors: 0 },
  supplierProducts: { added: 0, alreadyLinked: 0, notInCatalog: 0 },
  purchaseOrders: { added: 1, open: 0, alreadyImported: 0, deleted: 0, left: 0, next: null, withoutRate: 0, relocated: 0, relocatedTo: null },
  averageCosts: { set: 0, alreadySet: 0, notInCatalog: 0 },
  levels: { variants: 0, notInLocations: 0, notInCatalog: 0 },
};
const sent = [];
// Whether each file was sent after "Import anyway".
const confirmed = [];
// What the server answers next, over the usual success.
let answer = {};
// Answers to come first, one a turn.
const answers = [];
// What the server knows of the latest import, and how often the page asked.
let state = ${JSON.stringify(start)};
let asked = 0;
const askedAgain = async (times = 1) => {
  const before = asked;
  await until(() => asked >= before + times);
};
// The page asks every ten seconds; here it does not wait that long.
const everySoOften = window.setInterval.bind(window);
window.setInterval = (run, ms) => everySoOften(run, ms === 10_000 ? 100 : ms);
// Without a connection every request fails, also those of the app around the page.
let online = true;
let failed = 0;
const reach = (reached) => {
  if (!reached) throw new TypeError("Failed to fetch");
};
const page = {
  index: true,
  Component: StockyImport,
  shouldRevalidate,
  loader: () => clientLoader({ serverLoader: async () => {
    asked++;
    reach(online && state !== "unreachable");
    return { planActive: true, planEnded: false, overLimit: null, run: null, last: null, timeZone: "UTC", firstSync: "done", ...state };
  } }),
  action: ({ request }) => clientAction({ serverAction: async () => {
    if (!online) failed++;
    reach(online);
    const form = await request.formData();
    const file = form.get("export");
    sent.push({ intents: form.getAll("intent"), file: file.name, text: await file.text() });
    confirmed.push(form.get("anyway"));
    return { ok: true, intent: form.get("intent"), counts, problems: [], problemCount: 0, problemList: null, waitMs: 0, ...answer, ...answers.shift() };
  } }),
};
const app = { path: "/", loader: () => (reach(online && state !== "unreachable"), null), children: [page] };
const router = createMemoryRouter([app]);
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

const OTHER_STORE = `
  answers.push({ intent: "check", unknownProducts: 1_200 });
  chooseFile();
  const asks = await shownAfter("Import");
  const named = document.querySelector("s-page").textContent.includes("It names 1,200 products");
  press("Import anyway");
  await until(() => sent.length === 2 && banner() === "Import finished");
  return { asks, named, intents: sent.map(({ intents }) => intents[0]), confirmed };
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
    {
      ...part(2_400, 100, 0, { relocated: 4, relocatedTo: "Main street" }),
      problems: [{ where: "purchase_order_items.csv, line 9", message: "Late purchase order note" }],
      problemCount: 1,
    },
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

const FOLLOWS = PARTS + `
  answers.push({ running: "first" }, { running: "second" });
  // ProPo cannot be reached right after it took the file.
  state = "unreachable";
  press("Import");
  await askedAgain(2);
  const atFirst = banner();
  state = { run: { id: "first", outcome: null } };
  await askedAgain(2);
  const running = {
    banner: banner(),
    large: text().includes("it can take several minutes"),
    off: ["Check file", "Import"].map((label) => button(label).getAttribute("disabled")),
  };
  const known = state;
  state = "unreachable";
  await askedAgain(2);
  const unreachable = banner();
  state = known;
  const outcome = (part) => ({ ok: true, intent: "import", problems: [], problemCount: 0, problemList: null, ...part });
  state = { run: { id: "first", outcome: outcome(part(0, 1_000, 500)) } };
  await until(progress);
  const afterFirst = { progress: progress(), next: text().includes("The next ones follow in") };
  state = { run: { id: "second", outcome: null } };
  await until(() => sent.length === 2);
  await askedAgain(2);
  state = { run: { id: "second", outcome: outcome(part(1_000, 500, 0)) } };
  await until(() => banner() === "Import finished");
  return {
    atFirst, running, unreachable, afterFirst, sent,
    added: text().includes("1,500 purchase orders added"),
  };
}`;

const RESTARTED = PARTS + `
  answers.push({ running: "first" });
  state = { run: { id: "first", outcome: null } };
  press("Import");
  await askedAgain(2);
  state = { run: null, last: { at: new Date(), finished: false, orders: null } };
  await until(() => button("Go on"));
  const stopped = { banner: banner(), noDoubles: text().includes("only what is missing is added, and nothing twice") };
  press("Go on");
  await until(() => banner() === "Import finished");
  return { stopped, sent };
}`;

const OPENED_LATER = PARTS + `
  await until(() => banner());
  await askedAgain();
  const running = banner();
  state = { run: { id: "other", outcome: { ok: true, intent: "import", problems: [], problemCount: 0, problemList: null, ...part(0, 1_000, 500, { next: "2001" }) } } };
  await until(() => banner() !== running);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  return {
    running,
    banners: [...document.querySelectorAll("s-banner")].map((each) => each.getAttribute("heading")),
    missing: text().includes("1,000 of 1,500 purchase orders are in ProPo. 500 are missing, from purchase order 2001 in the file on."),
    whatToDo: text().includes("Choose the same file and press Import. ProPo adds only what is missing, and nothing twice."),
    sent: sent.length,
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

it("asks before it imports a file that names no product of this store", async () => {
  expect(await runInBrowser(page() + OTHER_STORE, __dirname)).toEqual({
    asks: "This export may be from another store",
    named: true,
    intents: ["import", "import"],
    confirmed: [null, "yes"],
  });
}, 90_000);

const ANSWER_LOST = PARTS + `
  const lost = { ok: false, stopped: true, retry: true, message: "The connection broke." };
  answers.push(
    lost,
    { ok: false, retry: true, message: "This store's import is still running." },
    // The orders of this turn are in, but its answer never came.
    lost,
    part(2_000, 500, 0),
  );
  press("Import");
  await until(() => button("Go on"));
  state = { run: { id: "first", outcome: null } };
  press("Go on");
  await until(() => banner() === "The import is running" && sent.length === 2);
  await askedAgain(2);
  state = { run: { id: "first", outcome: { ok: true, intent: "import", problems: [], problemCount: 0, problemList: null, ...part(0, 1_000, 1_500) } } };
  await until(() => sent.length === 3 && text().includes("follow in 15 seconds"));
  skipped += 15_000;
  await until(() => banner() === "Import finished");
  return { intents: sent.map(({ intents }) => intents[0]), added: text().match(/[0-9,]+ purchase orders added/)[0] };
}`;

const FIRST_SYNC = PARTS + `
  await until(() => banner());
  const page = () => ({
    banner: banner(),
    off: ["Check file", "Import"].map((label) => button(label).getAttribute("disabled")),
  });
  const reading = page();
  answers.push({ intent: "check" });
  press("Check file");
  await until(() => sent.length === 1);
  state = { firstSync: "stopped" };
  await until(() => banner() !== reading.banner);
  const stopped = { ...page(), whatToDo: text().includes("Choose Sync catalog on the Home page") };
  return { reading, stopped, sent: sent.map(({ intents }) => intents[0]) };
}`;

const FIRST_SYNC_ENDS = PARTS + `
  await until(() => banner());
  const before = banner();
  state = {};
  await until(() => !banner());
  press("Import");
  await until(() => sent.length === 1);
  return { before, sent: sent.map(({ intents }) => intents[0]) };
}`;

it("keeps Import off until the store's products are read, and says what to do when that stopped", async () => {
  expect(await runInBrowser(page({ firstSync: "under_way" }) + FIRST_SYNC, __dirname)).toEqual({
    reading: { banner: "ProPo is still reading your products from Shopify", off: [null, "true"] },
    stopped: {
      banner: "Your products have not been read from Shopify yet",
      off: [null, "true"],
      whatToDo: true,
    },
    sent: ["check"],
  });
}, 90_000);

it("switches Import on by itself once the products are read", async () => {
  expect(await runInBrowser(page({ firstSync: "under_way" }) + FIRST_SYNC_ENDS, __dirname)).toEqual({
    before: "ProPo is still reading your products from Shopify",
    sent: ["import"],
  });
}, 90_000);

it("keeps the file and counts every order when answers are lost on the way", async () => {
  expect(await runInBrowser(page() + ANSWER_LOST, __dirname)).toEqual({
    intents: ["import", "import", "continue", "continue"],
    added: "2,500 purchase orders added",
  });
}, 90_000);

it("stays on the page while there is no connection, and goes on by itself when it is back", async () => {
  const file = { file: "stocky.zip", text: "made-up export" };
  const running = "The import is running: 1,000 of 1,500 purchase orders are in ProPo";
  expect(await runInBrowser(page() + OFFLINE, __dirname)).toEqual({
    shown: [running, running],
    sent: ["import", "continue"].map((intent) => ({ intents: [intent], ...file })),
    added: true,
  });
}, 90_000);

it("follows a part that outlasts its request, through a lost connection, and sends the next one", async () => {
  const file = { file: "stocky.zip", text: "made-up export" };
  expect(await runInBrowser(page() + FOLLOWS, __dirname)).toEqual({
    atFirst: "The import is running",
    running: { banner: "The import is running", large: true, off: ["true", "true"] },
    unreachable: "The import is running",
    afterFirst: { progress: "1,000 of 1,500 purchase orders are in ProPo", next: true },
    sent: ["import", "continue"].map((intent) => ({ intents: [intent], ...file })),
    added: true,
  });
}, 90_000);

it("says that an import stopped when the server running it is gone, and starts it again when asked", async () => {
  const file = { file: "stocky.zip", text: "made-up export" };
  expect(await runInBrowser(page() + RESTARTED, __dirname)).toEqual({
    stopped: { banner: "The import stopped partway", noDoubles: true },
    sent: ["import", "import"].map((intent) => ({ intents: [intent], ...file })),
  });
}, 90_000);

it("shows a running import on a page opened later, and then which orders are missing and what to do", async () => {
  const start = { run: { id: "other", outcome: null } };
  expect(await runInBrowser(page(start) + OPENED_LATER, __dirname)).toEqual({
    running: "The import is running",
    banners: ["Some purchase orders are not in ProPo yet", "What was added"],
    missing: true,
    whatToDo: true,
    sent: 0,
  });
}, 90_000);

it("adds a long history part by part after one press, with the same file, and sums it up", async () => {
  const file = { file: "stocky.zip", text: "made-up export" };
  expect(await runInBrowser(page() + GOES_ON, __dirname)).toEqual({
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
      "purchase_order_items.csv, line 9: Late purchase order note",
    ],
  });
}, 90_000);

it("stops with what is in so far when a part fails, and goes on from there when asked", async () => {
  expect(await runInBrowser(page() + STOPS, __dirname)).toEqual({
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
  expect(await runInBrowser(page() + OUTCOMES, __dirname)).toEqual({
    stopped: "The import stopped partway",
    refused: "The file was not imported",
    more: true,
    saved: ["File,Line,Note\r\n", "stocky-import-notes.csv"],
  });
}, 90_000);

it("sends what the pressed button says, once, with the chosen file, and nothing without one", async () => {
  const file = { file: "stocky.zip", text: "made-up export" };
  expect(await runInBrowser(page() + PRESSES, __dirname)).toEqual({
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
  const script = page() + WAIT.replace("OUTCOME", JSON.stringify({ ...outcome, waitMs: 1_500 }));
  expect(await runInBrowser(script, __dirname)).toEqual({
    atFirst: { off: ["true", "true"], waiting: "You can send a file again in 2 seconds" },
    later: { off: ["true", "true"], waiting: "You can send a file again in 1 second" },
    after: { off: [null, null], waiting: null },
    intents: ["check", "import"],
  });
}, 90_000);
