import { describe, expect, it, vi } from "vitest";
import { whenSized } from "./when-sized";

/** A frame clock the test steps by hand. */
function clock() {
  const queue: Array<() => void> = [];
  return {
    frame: (callback: () => void) => queue.push(callback),
    cancel: vi.fn(),
    step: (times = 1) => {
      for (let i = 0; i < times; i += 1) queue.shift()?.();
    },
    waiting: () => queue.length,
  };
}

const box = (height: number) => ({
  isConnected: true,
  size: { width: 100, height },
  getBoundingClientRect() {
    return this.size;
  },
});

describe("whenSized", () => {
  it("waits while the element has no height, then acts on the first frame it has one", () => {
    const frames = clock();
    const element = box(0);
    const act = vi.fn();
    whenSized(element, act, frames.frame, frames.cancel);

    frames.step(3);
    expect(act).not.toHaveBeenCalled();

    element.size = { width: 100, height: 40 };
    frames.step();
    expect(act).toHaveBeenCalledTimes(1);
    expect(frames.waiting()).toBe(0);
  });

  it("acts on the first frame when the element is already laid out", () => {
    const frames = clock();
    const act = vi.fn();
    whenSized(box(40), act, frames.frame, frames.cancel);
    frames.step();
    expect(act).toHaveBeenCalledTimes(1);
  });

  it("acts anyway after the last frame if the element never gets a size", () => {
    const frames = clock();
    const act = vi.fn();
    whenSized(box(0), act, frames.frame, frames.cancel);
    frames.step(29);
    expect(act).not.toHaveBeenCalled();
    frames.step();
    expect(act).toHaveBeenCalledTimes(1);
  });

  it("does nothing once cancelled or when the element has been removed", () => {
    const frames = clock();
    const act = vi.fn();
    const cancel = whenSized(box(0), act, frames.frame, frames.cancel);
    cancel();
    frames.step(2);
    expect(act).not.toHaveBeenCalled();
    expect(frames.cancel).toHaveBeenCalled();

    const gone = { ...box(40), isConnected: false };
    whenSized(gone, act, frames.frame, frames.cancel);
    frames.step();
    expect(act).not.toHaveBeenCalled();
  });
});
