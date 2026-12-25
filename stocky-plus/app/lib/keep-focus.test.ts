/** Where keyboard focus goes after a save, when the browser has dropped it. */
import { describe, expect, it, vi } from "vitest";
import { giveFocusBack, type Focusable } from "./keep-focus";

const SAVE_RED = "Save the count of Red";

function setUp() {
  const queue: Array<() => void> = [];
  const body = {};
  const controls: Array<ReturnType<typeof button>> = [];
  const page = {
    body,
    activeElement: body as object,
    hasFocus: vi.fn(() => true),
    getElementsByTagName: (tagName: string) =>
      controls.filter((control) => control.tagName === tagName),
  };
  function button(name: string) {
    const control = {
      tagName: "S-BUTTON",
      textContent: "Save",
      isConnected: true,
      switchedOff: false,
      getAttribute: (attribute: string) =>
        attribute === "accessibilityLabel" ? name : null,
      focus: vi.fn(() => {
        if (!control.switchedOff) page.activeElement = control;
      }),
    };
    return control;
  }
  const add = (name: string) => {
    const control = button(name);
    controls.push(control);
    return control;
  };
  const cancelFrame = vi.fn();
  return {
    page,
    add,
    removed: (name: string) => ({ ...button(name), isConnected: false }),
    cancelFrame,
    step: (times = 1) => {
      for (let i = 0; i < times; i += 1) queue.shift()?.();
    },
    waiting: () => queue.length,
    giveBack: (control: Focusable, name = SAVE_RED) =>
      giveFocusBack(
        control,
        name,
        page,
        (callback) => queue.push(callback),
        cancelFrame,
      ),
  };
}

describe("giveFocusBack", () => {
  it("waits until the button is switched on again, without scrolling the page", () => {
    const { page, add, giveBack, step, waiting } = setUp();
    const save = add(SAVE_RED);
    save.switchedOff = true;
    giveBack(save);
    step(3);
    expect(page.activeElement).toBe(page.body);

    save.switchedOff = false;
    step();
    expect(page.activeElement).toBe(save);
    expect(save.focus).toHaveBeenLastCalledWith({ preventScroll: true });
    expect(waiting()).toBe(0);
  });

  it("finds the same item's button when the form was drawn again", () => {
    const { page, add, removed, giveBack, step } = setUp();
    const pressed = removed(SAVE_RED);
    add("Save the count of Blue");
    const redrawn = add(SAVE_RED);
    giveBack(pressed);
    step();
    expect(page.activeElement).toBe(redrawn);
  });

  it("never goes to another item's button", () => {
    const { page, add, removed, giveBack, step, waiting } = setUp();
    const pressed = removed(SAVE_RED);
    add("Save the count of Blue");
    giveBack(pressed);
    step();
    expect(page.activeElement).toBe(page.body);
    expect(waiting()).toBe(0);
  });

  it("leaves focus that has gone to a refusal or a scan field", () => {
    const { page, add, giveBack, step } = setUp();
    const save = add(SAVE_RED);
    const refusal = {};
    page.activeElement = refusal;
    giveBack(save);
    step();
    expect(save.focus).not.toHaveBeenCalled();
    expect(page.activeElement).toBe(refusal);
  });

  it("does not take focus from the admin around the app", () => {
    const { page, add, giveBack, step } = setUp();
    const save = add(SAVE_RED);
    page.hasFocus.mockReturnValue(false);
    giveBack(save);
    step();
    expect(save.focus).not.toHaveBeenCalled();
  });

  it("gives up on a button that stays switched off, and when it is called off", () => {
    const { page, add, giveBack, step, waiting, cancelFrame } = setUp();
    const save = add(SAVE_RED);
    save.switchedOff = true;
    const callOff = giveBack(save);
    step(30);
    expect(waiting()).toBe(0);
    expect(page.activeElement).toBe(page.body);

    callOff();
    expect(cancelFrame).toHaveBeenCalled();
  });
});
