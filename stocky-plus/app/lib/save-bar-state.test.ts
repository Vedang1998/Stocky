import { describe, expect, it } from "vitest";
import {
  createSubmitGuard,
  initialSaveBarState,
  saveBarReducer,
  type SaveBarEvent,
  type SaveBarState,
} from "./save-bar-state";

const run = (...events: SaveBarEvent[]): SaveBarState =>
  events.reduce(saveBarReducer, initialSaveBarState);

const edited: SaveBarEvent = { type: "edited" };
const submitted: SaveBarEvent = { type: "submitted" };
const busy: SaveBarEvent = { type: "navigation", busy: true, failed: false };
const savedOk: SaveBarEvent = {
  type: "navigation",
  busy: false,
  failed: false,
};
const refused: SaveBarEvent = { type: "navigation", busy: false, failed: true };

describe("contextual save bar state", () => {
  it("stays hidden until the merchant edits a field", () => {
    expect(run().dirty).toBe(false);
    expect(run(edited).dirty).toBe(true);
  });

  it("hides after a save the server accepted", () => {
    const state = run(edited, submitted, busy, savedOk);
    expect(state).toMatchObject({ dirty: false, saving: false });
  });

  it("stays up, with the merchant's values, after a refused save", () => {
    const state = run(edited, submitted, busy, refused);
    expect(state).toMatchObject({ dirty: true, saving: false });
    expect(state.generation).toBe(0);
  });

  it("shows Save as working until the router settles", () => {
    expect(run(edited, submitted).saving).toBe(true);
    expect(run(edited, submitted, busy).saving).toBe(true);
  });

  it("does not end a save the router has not started yet", () => {
    // The submit can render once before the router reports it is busy.
    const state = run(edited, submitted, savedOk);
    expect(state).toMatchObject({ dirty: true, saving: true });
    expect(saveBarReducer(state, busy).saving).toBe(true);
  });

  it("keeps an edit made while a save was in flight", () => {
    const state = run(edited, submitted, busy, edited, savedOk);
    expect(state).toMatchObject({ dirty: true, saving: false });
  });

  it("ignores other forms' navigation when no save is in flight", () => {
    expect(run(edited, busy, savedOk)).toMatchObject({ dirty: true });
    expect(run(busy, refused)).toEqual(initialSaveBarState);
  });

  it("Discard hides the bar and remounts the form with the loaded values", () => {
    const state = run(edited, submitted, busy, refused, { type: "discarded" });
    expect(state).toEqual({ ...initialSaveBarState, generation: 1 });
  });

  it("a save from the page's own button with no edits leaves it hidden", () => {
    expect(run(submitted, busy, refused).dirty).toBe(false);
  });

  it("hides after two quick submits once the router settles (R258-1)", () => {
    // Enter pressed twice: the router stays busy across both submissions.
    const state = run(edited, submitted, busy, submitted, savedOk);
    expect(state).toMatchObject({ dirty: false, saving: false });
  });
});

describe("createSubmitGuard", () => {
  it("lets the first submit through and holds back Enter pressed again while it is on its way", () => {
    const guard = createSubmitGuard();
    expect(guard.allow()).toBe(true);
    expect(guard.allow()).toBe(false);
    expect(guard.allow()).toBe(false);
  });

  it("lets the next save through once the router is idle again", () => {
    const guard = createSubmitGuard();
    guard.allow();
    guard.release();
    expect(guard.allow()).toBe(true);
  });
});

describe("a save sent while the router is busy with something else", () => {
  it("ends when the router is idle again, so the next save is not blocked", () => {
    const state = run(
      edited,
      { type: "submitted", busy: true },
      { type: "navigation", busy: true, failed: false },
      { type: "navigation", busy: false, failed: false },
    );
    expect(state.saving).toBe(false);
    expect(state.dirty).toBe(false);
  });

  it("still ends when the router was busy at the submit and stays busy until the save is done", () => {
    const state = run(
      edited,
      { type: "submitted", busy: true },
      { type: "navigation", busy: false, failed: false },
    );
    expect(state.saving).toBe(false);
  });

  it("keeps the save bar up when that save is refused", () => {
    const state = run(
      edited,
      { type: "submitted", busy: true },
      { type: "navigation", busy: false, failed: true },
    );
    expect(state.saving).toBe(false);
    expect(state.dirty).toBe(true);
  });
});
