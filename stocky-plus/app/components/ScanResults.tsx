import {
  MAX_LISTED_REFUSALS,
  type ScanResult,
  type UnfinishedScan,
} from "../lib/scan-queue";

/**
 * What the scan field below the page title has done so far: how many codes
 * are still being saved, the codes that were refused (kept until cleared, so
 * a refusal is never hidden by the scans after it), and the latest success.
 */
export function ScanResults({
  pending,
  refused,
  last,
  onClear,
  leftOver,
  onClearLeftOver,
  leaving = null,
}: {
  pending: number;
  refused: ScanResult[];
  last: ScanResult | null;
  onClear: () => void;
  leftOver: UnfinishedScan[];
  onClearLeftOver: () => void;
  /** A link away from the page is waiting for the merchant's choice. */
  leaving?: { stay: () => void; leave: () => void } | null;
}) {
  return (
    <s-stack direction="block" gap="small-200">
      {pending > 0 && (
        <div role="status">
          <s-text color="subdued">
            {pending === 1
              ? "Saving the last scan…"
              : `Saving scans… ${pending} left`}
          </s-text>
        </div>
      )}
      {leaving && (
        <s-banner tone="warning" heading="Scans are still being saved">
          <s-paragraph>
            Leaving now drops the {pending === 1 ? "scan" : `${pending} scans`}{" "}
            that {pending === 1 ? "has" : "have"} not been sent. Stay until they
            are saved.
          </s-paragraph>
          <s-button slot="primary-action" onClick={leaving.stay}>
            Stay on this page
          </s-button>
          <s-button slot="secondary-actions" onClick={leaving.leave}>
            Leave anyway
          </s-button>
        </s-banner>
      )}
      {leftOver.length > 0 && (
        <s-banner tone="warning" heading="Some scans were not finished">
          <s-paragraph>
            The page was left or stopped before these codes were answered. Check
            the count before scanning them again. They are not sent again by
            themselves.
          </s-paragraph>
          <s-unordered-list>
            {leftOver.map((entry, index) => (
              <s-list-item key={`${entry.id}-${index}`}>
                {entry.code}
                {entry.quantity !== "" && entry.quantity !== "1"
                  ? ` × ${entry.quantity}`
                  : ""}
                {entry.sent
                  ? " — sent, no answer seen: it may have been counted"
                  : " — not sent"}
              </s-list-item>
            ))}
          </s-unordered-list>
          <s-button slot="secondary-actions" onClick={onClearLeftOver}>
            Dismiss
          </s-button>
        </s-banner>
      )}
      {refused.length > 0 && (
        <s-banner tone="critical" heading="Not counted">
          <s-unordered-list>
            {refused.slice(0, MAX_LISTED_REFUSALS).map((entry, index) => (
              <s-list-item key={`${entry.code}-${index}`}>
                {entry.code === ""
                  ? entry.text
                  : `${entry.code}: ${entry.text}`}
              </s-list-item>
            ))}
            {refused.length > MAX_LISTED_REFUSALS && (
              <s-list-item>
                …and {refused.length - MAX_LISTED_REFUSALS} more codes that were
                not counted.
              </s-list-item>
            )}
          </s-unordered-list>
          <s-button slot="secondary-actions" onClick={onClear}>
            Clear
          </s-button>
        </s-banner>
      )}
      {last && (
        <div role="status">
          <s-text>
            {last.code === "" ? last.text : `${last.code}: ${last.text}`}
          </s-text>
        </div>
      )}
    </s-stack>
  );
}
