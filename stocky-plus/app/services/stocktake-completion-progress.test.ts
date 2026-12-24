import { describe, expect, it } from "vitest";
import {
  advanceCarryOn,
  carryOnFields,
  completionProgressText,
  MAX_AUTOMATIC_COMPLETIONS,
  NOT_CARRYING_ON,
  readCompletionRemainder,
  restartCarryOn,
  type CarryOn,
  type CompletionRemainder,
} from "./stocktakes/completion-progress";

const reading = (remaining: number, acceptUncounted = false) => ({
  error: "Shopify's current quantities still have to be read.",
  continues: { step: "READ", remaining } satisfies CompletionRemainder,
  acceptUncounted,
});
const sending = (remaining: number) => ({
  error: "More remain to be sent.",
  continues: { step: "SEND", remaining } satisfies CompletionRemainder,
  acceptUncounted: false,
});

/** Feeds the results in, one request after another, as the page does. */
function run(results: unknown[], from: CarryOn = NOT_CARRYING_ON) {
  let state = from;
  const sent: Array<Record<string, string>> = [];
  for (const result of results) {
    state = advanceCarryOn(state, result, false);
    const fields = carryOnFields(state);
    if (fields) sent.push(fields);
  }
  return { state, sent };
}

describe("completing a large count from one press", () => {
  it("sends the next request itself while each one gets further, until the count is completed", () => {
    const { state, sent } = run([
      reading(48_000),
      reading(46_000),
      reading(1_000),
      sending(30_000),
      sending(20_000),
      { ok: true, notice: "Count completed." },
    ]);

    expect(sent).toEqual(Array(5).fill({ intent: "complete" }));
    expect(state).toMatchObject({ goesOn: false, left: null, automatic: 0 });
  });

  it("keeps the merchant's choice to leave uncounted items unchanged", () => {
    expect(run([reading(4_000, true)]).sent).toEqual([
      { intent: "complete", acceptUncounted: "1" },
    ]);
  });

  it("stops at a result that needs the merchant", () => {
    for (const result of [
      { error: "Stock moved in Shopify for 2 items.", blocker: "MOVEMENT" },
      { error: "Shopify did not accept 1 of 2 changes.", blocker: null },
      { error: "1 item waits for a recount.", blocker: "RECOUNT" },
      undefined,
    ]) {
      const { state, sent } = run([reading(4_000), result]);
      expect(sent).toHaveLength(1);
      expect(state.goesOn).toBe(false);
    }
  });

  it("stops when a request leaves as much to do as the one before", () => {
    const { state, sent } = run([
      reading(4_000),
      reading(2_000),
      reading(2_000),
    ]);

    expect(sent).toHaveLength(2);
    expect(state).toMatchObject({
      goesOn: false,
      left: { step: "READ", remaining: 2_000 },
    });
  });

  it("carries on from reading to sending whatever the two numbers are", () => {
    expect(run([reading(500), sending(9_000)]).sent).toHaveLength(2);
  });

  it("runs again from the merchant's next press, as far as that gets", () => {
    const stalled = run([reading(2_000), reading(2_000)]).state;
    expect(stalled.goesOn).toBe(false);

    // Still stuck: one more request finds that out, and it stops again.
    const stuck = run(
      [reading(2_000), reading(2_000)],
      restartCarryOn(stalled),
    );
    expect(stuck.sent).toHaveLength(1);
    expect(stuck.state.goesOn).toBe(false);

    const unstuck = run(
      [reading(1_500), { ok: true }],
      restartCarryOn(stalled),
    );
    expect(unstuck.sent).toHaveLength(1);
  });

  it("sends nothing beside the merchant's own press", () => {
    const going = run([reading(4_000)]).state;

    expect(carryOnFields(going)).not.toBeNull();
    expect(carryOnFields(restartCarryOn(going))).toBeNull();
  });

  it("sends nothing more once paused, and shows the request's message", () => {
    const going = run([reading(4_000)]).state;

    const paused = advanceCarryOn(going, reading(2_000), true);

    expect(carryOnFields(paused)).toBeNull();
    expect(paused).toMatchObject({
      goesOn: false,
      left: { step: "READ", remaining: 2_000 },
    });
  });

  it("asks the merchant again after a hundred requests of its own", () => {
    const results = Array.from({ length: 150 }, (_, i) => reading(1_000 - i));

    const { state, sent } = run(results);

    expect(sent).toHaveLength(MAX_AUTOMATIC_COMPLETIONS);
    expect(state.goesOn).toBe(false);
    // Their press starts the allowance again.
    expect(run([reading(100)], restartCarryOn(state)).sent).toHaveLength(1);
  });

  it("reads a remainder only when it is one", () => {
    expect(readCompletionRemainder(reading(3))).toEqual({
      step: "READ",
      remaining: 3,
    });
    for (const data of [
      undefined,
      null,
      "x",
      {},
      { continues: null },
      { continues: { step: "WAIT", remaining: 3 } },
      { continues: { step: "READ", remaining: 0 } },
      { continues: { step: "READ", remaining: -1 } },
      { continues: { step: "READ", remaining: 1.5 } },
      { continues: { step: "SEND", remaining: "3" } },
    ]) {
      expect(readCompletionRemainder(data), JSON.stringify(data)).toBeNull();
    }
  });

  it("says what is left in plain words", () => {
    expect(completionProgressText({ step: "READ", remaining: 46_000 })).toBe(
      "Shopify's current quantity is still to be read for 46,000 items. Nothing is sent to Shopify until every item is read.",
    );
    expect(completionProgressText({ step: "READ", remaining: 1 })).toContain(
      "for 1 item.",
    );
    expect(completionProgressText({ step: "SEND", remaining: 1 })).toBe(
      "1 difference is still to be sent to Shopify. Differences Shopify has confirmed are not sent twice.",
    );
    expect(
      completionProgressText({ step: "SEND", remaining: 9_000 }),
    ).toContain("9,000 differences are still to be sent");
  });
});
