/** Frames to wait for a control to be usable again before giving up. */
const MAX_FRAMES = 30;

export interface Focusable {
  tagName: string;
  textContent: string | null;
  isConnected: boolean;
  getAttribute: (name: string) => string | null;
  focus: (options?: FocusOptions) => void;
}

interface Page<Control> {
  activeElement: unknown;
  body: unknown;
  hasFocus: () => boolean;
  getElementsByTagName: (tagName: string) => ArrayLike<Control>;
}

export function controlName(control: Focusable): string {
  return (
    control.getAttribute("accessibilityLabel") ??
    control.getAttribute("label") ??
    (control.textContent ?? "").trim()
  );
}

/** The control itself, or the one that took its place when the form was drawn again. */
function current<Control extends Focusable>(
  control: Control,
  name: string,
  page: Page<Control>,
): Control | undefined {
  if (control.isConnected) return control;
  return Array.from(page.getElementsByTagName(control.tagName)).find(
    (candidate) => controlName(candidate) === name,
  );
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
export function giveFocusBack<Control extends Focusable>(
  control: Control,
  name: string,
  page: Page<Control>,
  frame: (callback: () => void) => number = (callback) =>
    window.requestAnimationFrame(callback),
  cancelFrame: (id: number) => void = (id) => window.cancelAnimationFrame(id),
): () => void {
  let frames = 0;
  // Focus held by the admin around the app, such as in its save bar, is not ours.
  const isLost = () => page.hasFocus() && page.activeElement === page.body;
  const attempt = () => {
    if (!isLost()) return;
    const target = current(control, name, page);
    target?.focus({ preventScroll: true });
    if (!isLost()) return;
    frames += 1;
    if (target && frames < MAX_FRAMES) id = frame(attempt);
  };
  let id = frame(attempt);
  return () => cancelFrame(id);
}
