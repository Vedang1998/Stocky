import { useState } from "react";
import { useFetcher } from "react-router";
import type { TourStop } from "../lib/app-tour";
import { useStoredString } from "../lib/use-stored-value";

/** Browser-remembered stop, so a merchant who opens a screen comes back to it. */
const stopKey = (shop: string) => `propo:app-tour-stop:${shop}`;

/** Set while a tour opened again from Quick links is showing, so it survives a visit to another screen. */
const reopenedKey = (shop: string) => `propo:app-tour-reopened:${shop}`;

export const CLOSE_TOUR_INTENT = "closeTour";

/**
 * Whether Home shows the tour, and the two ways to change it. Closing hides
 * it at once and records it for the store; opening it again from Quick links
 * starts from the first stop and is remembered in this browser only, for this
 * store: one browser can have several stores open.
 */
export function useAppTour(shop: string, closed: boolean) {
  const fetcher = useFetcher();
  const [closedHere, setClosedHere] = useState(false);
  const [reopened, setReopened] = useStoredString(reopenedKey(shop));
  const [, setStop] = useStoredString(stopKey(shop));
  return {
    open: reopened === "1" || (!closed && !closedHere),
    close: () => {
      setClosedHere(true);
      setReopened("0");
      setStop("0");
      fetcher.submit({ intent: CLOSE_TOUR_INTENT }, { method: "post" });
    },
    reopen: () => {
      setStop("0");
      setReopened("1");
    },
  };
}

function clampStop(stored: string | null, count: number): number {
  const index = Number.parseInt(stored ?? "0", 10);
  if (!Number.isInteger(index) || index < 0) return 0;
  return Math.min(index, count - 1);
}

/** The tour card on Home. A card, not an overlay: the page stays usable. */
export function AppTour({
  shop,
  stops,
  onClose,
}: {
  shop: string;
  stops: TourStop[];
  onClose: () => void;
}) {
  const [stored, setStored] = useStoredString(stopKey(shop));
  const index = clampStop(stored, stops.length);
  const stop = stops[index];
  const last = index === stops.length - 1;
  const go = (next: number) => setStored(String(next));

  return (
    <s-section heading="Tour ProPo">
      <s-stack gap="base">
        <s-text color="subdued">
          Stop {index + 1} of {stops.length}
        </s-text>
        <s-heading>{stop.title}</s-heading>
        <s-paragraph>{stop.body}</s-paragraph>
        {stop.link && <s-link href={stop.link.href}>{stop.link.label}</s-link>}
        <s-stack direction="inline" gap="small-200">
          {index > 0 && <s-button onClick={() => go(index - 1)}>Back</s-button>}
          {last ? (
            <s-button variant="primary" onClick={onClose}>
              Done
            </s-button>
          ) : (
            <s-button variant="primary" onClick={() => go(index + 1)}>
              Next
            </s-button>
          )}
          {!last && (
            <s-button variant="tertiary" onClick={onClose}>
              Close tour
            </s-button>
          )}
        </s-stack>
      </s-stack>
    </s-section>
  );
}
