/**
 * The Import from Stocky page in a real browser, with its own buttons pressed:
 * Import once sent "check", because the button submits the form before its
 * click handler runs, and pressing Import without a file made the next Check
 * import (issue 418). Each press here is a double click.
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
const router = createMemoryRouter([{
  path: "/",
  Component: StockyImport,
  loader: () => ({ planActive: true, planEnded: false, overLimit: null }),
  action: async ({ request }) => {
    const form = await request.formData();
    const file = form.get("export");
    sent.push({ intents: form.getAll("intent"), file: file.name, text: await file.text() });
    return { ok: true, intent: form.get("intent"), counts, problems: [], problemCount: 0 };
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
  await until(() => sent.length > before && button(label).getAttribute("disabled") === "false");
  return banner();
};

(async () => {
  await until(() => button("Import"));
  press("Import");
  await new Promise((resolve) => setTimeout(resolve, 200));
  const sentWithoutFile = sent.length;

  const chosen = new DataTransfer();
  chosen.items.add(new File(["made-up export"], "stocky.zip", { type: "application/zip" }));
  document.querySelector('input[type="file"]').files = chosen.files;
  const shown = [];
  for (const label of ["Check file", "Import", "Check file"]) shown.push(await shownAfter(label));
  report({ sentWithoutFile, sent, shown });
})();
`;

it("sends what the pressed button says, once, with the chosen file, and nothing without one", async () => {
  const file = { file: "stocky.zip", text: "made-up export" };
  expect(await runInBrowser(PAGE, __dirname)).toEqual({
    sentWithoutFile: 0,
    sent: [
      { intents: ["check"], ...file },
      { intents: ["import"], ...file },
      { intents: ["check"], ...file },
    ],
    shown: ["What the import will do", "Import finished", "What the import will do"],
  });
}, 90_000);
