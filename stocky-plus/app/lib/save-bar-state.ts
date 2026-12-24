/**
 * When the contextual save bar shows for one form (Built for Shopify 4.1.5).
 *
 * The bar shows once the merchant edits a field and hides after a save the
 * server accepted or after Discard. A refused save keeps it up, so the
 * merchant's values stay guarded until they fix the highlighted fields.
 */
export type SaveBarState = {
  dirty: boolean;
  saving: boolean;
  /** The router has left idle since the submit, so a later idle ends it. */
  sawBusy: boolean;
  /** An edit landed while the save was in flight; that save does not cover it. */
  editedWhileSaving: boolean;
  /** Bumped by Discard to remount the form with the loaded values. */
  generation: number;
};

export type SaveBarEvent =
  | { type: "edited" }
  | { type: "submitted"; busy?: boolean }
  | { type: "navigation"; busy: boolean; failed: boolean }
  | { type: "discarded" };

export const initialSaveBarState: SaveBarState = {
  dirty: false,
  saving: false,
  sawBusy: false,
  editedWhileSaving: false,
  generation: 0,
};

export function saveBarReducer(
  state: SaveBarState,
  event: SaveBarEvent,
): SaveBarState {
  switch (event.type) {
    case "edited":
      return {
        ...state,
        dirty: true,
        editedWhileSaving: state.saving,
      };
    case "submitted":
      return {
        ...state,
        saving: true,
        // A second submit while one is in flight: the router stays busy and
        // reports no new busy, so keep waiting for the idle that ends it. A
        // submit while the router was already busy with something else will
        // not report a new busy either, so that busy counts.
        sawBusy: event.busy === true || (state.saving && state.sawBusy),
        editedWhileSaving: false,
      };
    case "navigation":
      if (!state.saving) return state;
      if (event.busy)
        return state.sawBusy ? state : { ...state, sawBusy: true };
      // React can render the submit before the router reports it started.
      if (!state.sawBusy) return state;
      return {
        ...state,
        saving: false,
        sawBusy: false,
        dirty: event.failed || state.editedWhileSaving ? state.dirty : false,
        editedWhileSaving: false,
      };
    case "discarded":
      return {
        ...initialSaveBarState,
        generation: state.generation + 1,
      };
  }
}

/**
 * Lets one submit through at a time. The Save button is disabled while a save
 * is on its way, but Enter in a field submits the form again, and the server
 * would take that for a second save.
 */
export function createSubmitGuard() {
  let sent = false;
  return {
    /** True for the first submit; false for any after it until `release`. */
    allow(): boolean {
      if (sent) return false;
      sent = true;
      return true;
    },
    release() {
      sent = false;
    },
  };
}
