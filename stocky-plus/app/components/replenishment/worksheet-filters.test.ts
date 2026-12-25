/** The Enter key in the bar above the replenishment table. */
import { Form } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { parseWorksheetView } from "../../lib/replenishment/worksheet/view";
import { submitOnEnter } from "../../lib/submit-on-enter";
import { WorksheetFilters } from "./WorksheetViewControls";

vi.mock("react-router", async (load) => ({
  ...(await load<typeof import("react-router")>()),
  useNavigate: () => vi.fn(),
}));

describe("WorksheetFilters", () => {
  it("searches on Enter only from the search field, so Enter opens Columns and Set levels", () => {
    const form = WorksheetFilters({
      view: parseWorksheetView(new URLSearchParams()),
      path: "/app/replenishment/live/f1",
      columnsModalId: "columns",
      levelsModalId: "levels",
    });

    expect(form.type).toBe(Form);
    // submit-on-enter.test.ts: a button keeps its own Enter.
    expect(form.props.onKeyDown).toBe(submitOnEnter);
  });
});
