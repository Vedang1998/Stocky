/** Frames to wait for a control to be usable again before giving up. */
const MAX_FRAMES = 30;

export interface Focusable {
  tagName: string;
  isConnected: boolean;
  getAttribute: (name: string) => string | null;
  focus: (options?: FocusOptions) => void;
}

interface Page {
  activeElement: unknown;
  body: unknown;
  hasFocus: () => boolean;
  getElementsByTagName: (tagName: string) => ArrayLike<Focusable>;
}

const labelOf = (control: Focusable) =>
  control.getAttribute("accessibilityLabel") ?? control.getAttribute("label");

/**
 * The control itself, or the one that took its place when its form was drawn
 * again. Only a label no other control has tells which one that is: taking the
 * first "Remove" could put focus on another item's.
 */
function current(control: Focusable, page: Page): Focusable | undefined {
  if (control.isConnected) return control;
  const label = labelOf(control);
  if (!label) return undefined;
  const alike = Array.from(page.getElementsByTagName(control.tagName)).filter(
    (candidate) => labelOf(candidate) === label,
  );
  return alike.length === 1 ? alike[0] : undefined;
}

/**
 * Give keyboard focus back to `control` once it can take it. The browser drops
 * focus to the page itself when a button is switched off while its form is
 * saved, or when a form is drawn again or closed. Focus that has already gone
 * somewhere, such as to a refusal or a scan field, stays there. Nothing stands
 * in for a control that is gone or stays switched off: Tab carries on from
 * where it stood, and the page's message is read out by itself. Returns a
 * function that calls it off.
 */
export function giveFocusBack(
  control: Focusable,
  page: Page,
  frame: (callback: () => void) => number = (callback) =>
    window.requestAnimationFrame(callback),
  cancelFrame: (id: number) => void = (id) => window.cancelAnimationFrame(id),
): () => void {
  let frames = 0;
  // Focus held by the admin around the app, such as in its save bar, is not ours.
  const isLost = () => page.hasFocus() && page.activeElement === page.body;
  const attempt = () => {
    if (!isLost()) return;
    const target = current(control, page);
    target?.focus({ preventScroll: true });
    if (!isLost()) return;
    frames += 1;
    if (target && frames < MAX_FRAMES) id = frame(attempt);
  };
  let id = frame(attempt);
  return () => cancelFrame(id);
}
