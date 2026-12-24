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
import StockyImport from "../../routes/app.stocky-import";

const counts = {
  suppliers: { created: 1, reused: 0, archived: 0, fromVendors: 0 },
  supplierProducts: { added: 0, alreadyLinked: 0, notInCatalog: 0 },
  purchaseOrders: { added: 1, open: 0, alreadyImported: 0, deleted: 0 },
  averageCosts: { set: 0, alreadySet: 0, notInCatalog: 0 },
  levels: { variants: 0, notInLocations: 0, notInCatalog: 0 },
};
const sent = [];
// What the server answers next, over the usual success.
let answer = {};
const router = createMemoryRouter([{
  path: "/",
  Component: StockyImport,
  loader: () => ({ planActive: true, planEnded: false, overLimit: null }),
  action: async ({ request }) => {
    const form = await request.formData();
    const file = form.get("export");
    sent.push({ intents: form.getAll("intent"), file: file.name, text: await file.text() });
    return { ok: true, intent: form.get("intent"), counts, problems: [], problemCount: 0, problemList: null, waitMs: 0, ...answer };
  },
}]);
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
