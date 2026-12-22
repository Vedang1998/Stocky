import { useSyncExternalStore } from "react";
import { useStoredString } from "../../lib/use-stored-value";
import { variantLabel } from "../../lib/replenishment/worksheet/labels";
import type { WorksheetLine } from "../../lib/replenishment/worksheet/store.server";
import { quantity } from "./format";

/** Browser storage key: set once this browser has seen the explanation. */
export const WHY_THIS_NUMBER_SEEN_KEY = "propo:why-this-number-seen";

const noSubscription = () => () => {};

/** The first row on the page with something to order, to explain. */
export function firstSuggestedLine(
  lines: readonly WorksheetLine[],
): WorksheetLine | null {
  return (
    lines.find(
      (line) =>
        (line.suggestedQuantity ?? 0) > 0 && line.detail.trace.length > 0,
    ) ?? null
  );
}

/**
 * The steps behind one suggestion, written out above the table so a first-time
 * user sees that every number can be checked. "Got it" or opening the row's
 * detail hides it for good in this browser.
 */
export function WhyThisNumberBanner({
  line,
  detailModalId,
  onOpenDetail,
  onDismiss,
}: {
  line: WorksheetLine;
  detailModalId: string;
  onOpenDetail: (line: WorksheetLine) => void;
  onDismiss: () => void;
}) {
  return (
    <s-banner tone="info" heading="Why this number?">
      <s-stack direction="block" gap="small-200">
        <s-paragraph>
          ProPo shows the steps behind every suggestion. For{" "}
          {variantLabel(line)}, it suggests ordering{" "}
          {quantity(line.suggestedQuantity ?? 0)}:
        </s-paragraph>
        <s-ordered-list>
          {line.detail.trace.map((step, index) => (
            <s-list-item key={`${step.key}-${index}`}>{step.text}</s-list-item>
          ))}
        </s-ordered-list>
        <s-paragraph>
          Every row&apos;s View button shows the same steps for that variant.
        </s-paragraph>
      </s-stack>
      <s-button
        slot="secondary-actions"
        commandFor={detailModalId}
        command="--show"
        onClick={() => {
          onDismiss();
          onOpenDetail(line);
        }}
      >
        Open this row
      </s-button>
      <s-button slot="secondary-actions" onClick={onDismiss}>
        Got it
      </s-button>
    </s-banner>
  );
}

/**
 * Shown once per browser, on the first worksheet page that has a suggestion.
 * Nothing renders on the server or before the stored answer is read, so a
 * returning user never sees it flash.
 */
export function WhyThisNumber({
  lines,
  detailModalId,
  onOpenDetail,
}: {
  lines: readonly WorksheetLine[];
  detailModalId: string;
  onOpenDetail: (line: WorksheetLine) => void;
}) {
  const [seen, setSeen] = useStoredString(WHY_THIS_NUMBER_SEEN_KEY);
  // False while server rendering and hydrating, true once in the browser.
  const inBrowser = useSyncExternalStore(
    noSubscription,
    () => true,
    () => false,
  );
  const line = firstSuggestedLine(lines);
  if (!inBrowser || seen || !line) return null;
  return (
    <WhyThisNumberBanner
      line={line}
      detailModalId={detailModalId}
      onOpenDetail={onOpenDetail}
      onDismiss={() => setSeen(new Date().toISOString())}
    />
  );
}
