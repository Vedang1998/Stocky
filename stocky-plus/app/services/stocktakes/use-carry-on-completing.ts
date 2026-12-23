import { useEffect, useState } from "react";
import { useSubmit } from "react-router";
import {
  advanceCarryOn,
  carryOnFields,
  NOT_CARRYING_ON,
  restartCarryOn,
} from "./completion-progress";

/**
 * Completing a large count takes several requests: each reads or sends only
 * so much. After a press of Complete that got part of the way, this sends the
 * next request itself, with the same choice for uncounted items, until the
 * count is completed, a request needs the merchant (stock moved, a refusal),
 * a request gets no further than the one before, or the merchant pauses.
 * Leaving the page stops it; pressing Complete again picks it up.
 */
export function useCarryOnCompleting(actionData: unknown) {
  const submit = useSubmit();
  const [paused, setPaused] = useState(false);
  const [carryOn, setCarryOn] = useState(NOT_CARRYING_ON);
  // Worked out while rendering the new result, so its "complete again"
  // message never shows for a request the page is about to send itself.
  if (carryOn.result !== actionData) {
    setCarryOn(advanceCarryOn(carryOn, actionData, paused));
  }

  useEffect(() => {
    const fields = carryOnFields(carryOn);
    if (fields) submit(fields, { method: "post" });
  }, [carryOn, submit]);

  return {
    /** What is left, while the page is carrying on by itself. */
    left: carryOn.goesOn ? carryOn.left : null,
    /** The request in flight finishes; nothing is sent after it. */
    pause: () => setPaused(true),
    /** The merchant pressed Complete: a new run, whatever was paused. */
    pressed: () => {
      setPaused(false);
      setCarryOn(restartCarryOn);
    },
  };
}
