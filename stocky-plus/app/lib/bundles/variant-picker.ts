/**
 * What the Bundles variant picker does with a key press, a search and a
 * choice. Kept apart from the component so each rule has a test.
 */

/** Shortest text the catalog search accepts. */
export const MIN_PICKER_SEARCH_LENGTH = 2;

export type PickedVariant = { gid: string; name: string };

export type PickerState = {
  picked: PickedVariant | null;
  /** The search results are on the page. */
  resultsOpen: boolean;
};

export const START_STATE: PickerState = { picked: null, resultsOpen: false };

/** A search was sent: its results are shown, and the choice so far stands. */
export const afterSearch = (state: PickerState): PickerState => ({
  ...state,
  resultsOpen: true,
});

/** A variant was chosen: the results close so the choice is what is left to see. */
export const afterChoose = (picked: PickedVariant): PickerState => ({
  picked,
  resultsOpen: false,
});

/** Why the typed text cannot be searched yet, or null when it can. */
export function searchProblem(text: string): string | null {
  const typed = text.trim();
  if (typed === "") return "Type a product name, SKU or barcode to search.";
  if (typed.length < MIN_PICKER_SEARCH_LENGTH) {
    return `Type at least ${MIN_PICKER_SEARCH_LENGTH} characters to search.`;
  }
  return null;
}

interface KeyEvent {
  key: string;
  isComposing?: boolean;
  preventDefault: () => void;
  stopPropagation: () => void;
}

/**
 * Enter in the search box runs the search. It must not submit the form the
 * picker sits in, which would add the component before it is complete; a
 * barcode scanner ends every code with Enter.
 */
export function searchOnEnter(event: KeyEvent, search: () => void): void {
  if (event.key !== "Enter" || event.isComposing) return;
  event.preventDefault();
  event.stopPropagation();
  search();
}
