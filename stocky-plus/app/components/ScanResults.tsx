import type { ScanResult, UnfinishedScan } from "../lib/scan-queue";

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
}: {
  pending: number;
  refused: ScanResult[];
  last: ScanResult | null;
  onClear: () => void;
  leftOver: UnfinishedScan[];
  onClearLeftOver: () => void;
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
      {leftOver.length > 0 && (
        <s-banner tone="warning" heading="Some scans were not finished">
          <s-paragraph>
            The page was left or stopped before these codes were answered. Check
            the count before scanning them again. They are not sent again by
            themselves.
          </s-paragraph>
          <s-unordered-list>
            {leftOver.map((entry) => (
              <s-list-item key={entry.id}>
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
            {refused.map((entry, index) => (
              <s-list-item key={`${entry.code}-${index}`}>
                {entry.code === ""
                  ? entry.text
                  : `${entry.code}: ${entry.text}`}
              </s-list-item>
            ))}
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
