/** Frames to wait for an element to be laid out before giving up. */
const MAX_FRAMES = 30;

interface Measurable {
  getBoundingClientRect: () => { width: number; height: number };
  isConnected: boolean;
}

/**
 * Run `act` once `element` has a size, on the first animation frame where it
 * does. Polaris places an element a moment after React inserts it, so scrolling
 * to it or focusing it straight away acts on a box that is still empty. If it
 * never gets a size the action runs anyway after the last frame; if the
 * element is removed first it does not run. Returns a function
 * that cancels the wait.
 */
export function whenSized(
  element: Measurable,
  act: () => void,
  frame: (callback: () => void) => number = (callback) =>
    window.requestAnimationFrame(callback),
  cancelFrame: (id: number) => void = (id) => window.cancelAnimationFrame(id),
): () => void {
  let id = 0;
  let cancelled = false;
  let frames = 0;
  const check = () => {
    if (cancelled || !element.isConnected) return;
    const { width, height } = element.getBoundingClientRect();
    if (width > 0 && height > 0) {
      act();
      return;
    }
    frames += 1;
    if (frames < MAX_FRAMES) id = frame(check);
    else act();
  };
  id = frame(check);
  return () => {
    cancelled = true;
    cancelFrame(id);
  };
}
