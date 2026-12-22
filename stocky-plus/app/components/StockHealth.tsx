type StockHealthProps = {
  hasWorksheet: boolean;
  outOfStock: number;
  atRisk: number;
  healthy: number;
  overstocked: number;
  overstockDays: number;
};

// Same tones the Stock status badges use elsewhere: critical, warning,
// success, and a neutral blue for stock that is more than needed.
const SEGMENTS = [
  { key: "outOfStock", label: "Out of stock", color: "#e51c00" },
  { key: "atRisk", label: "At risk", color: "#ffb800" },
  { key: "healthy", label: "Healthy", color: "#29845a" },
  { key: "overstocked", label: "Overstocked", color: "#5c6ac4" },
] as const;

/**
 * One bar of how the catalogue stands, from the latest replenishment
 * worksheet, so Home agrees with the worksheet the merchant orders from.
 * Without a worksheet there is nothing to count, so it offers to make one.
 */
export function StockHealth(props: StockHealthProps) {
  if (!props.hasWorksheet) {
    return (
      <s-section heading="Stock health">
        <s-stack direction="block" gap="small-200">
          <s-paragraph>
            Make a replenishment worksheet to see which products are out of
            stock, running low or overstocked.
          </s-paragraph>
          <s-stack direction="inline">
            <s-button variant="primary" href="/app/replenishment">
              Open replenishment
            </s-button>
          </s-stack>
        </s-stack>
      </s-section>
    );
  }

  const counts = SEGMENTS.map((segment) => ({
    ...segment,
    count: props[segment.key],
  }));
  const total = counts.reduce((sum, segment) => sum + segment.count, 0);
  const needsOrder = props.outOfStock + props.atRisk;

  return (
    <s-section heading="Stock health">
      <s-stack direction="block" gap="base">
        {total > 0 && (
          <div
            role="img"
            aria-label={counts
              .map((segment) => `${segment.count} ${segment.label.toLowerCase()}`)
              .join(", ")}
            style={{
              display: "flex",
              height: "0.75rem",
              borderRadius: "0.375rem",
              overflow: "hidden",
            }}
          >
            {counts
              .filter((segment) => segment.count > 0)
              .map((segment) => (
                <div
                  key={segment.key}
                  style={{
                    flexGrow: segment.count,
                    background: segment.color,
                  }}
                />
              ))}
          </div>
        )}
        <s-query-container>
          <s-grid
            gridTemplateColumns="@container (inline-size > 480px) 1fr 1fr 1fr 1fr, 1fr 1fr"
            gap="base"
          >
            {counts.map((segment) => (
              <s-box
                key={segment.key}
                padding="base"
                borderWidth="base"
                borderRadius="base"
              >
                <s-heading>{segment.count}</s-heading>
                <s-paragraph>{segment.label}</s-paragraph>
              </s-box>
            ))}
          </s-grid>
        </s-query-container>
        <s-text color="subdued">
          Overstocked means more than {props.overstockDays} days of stock at the
          current pace.
        </s-text>
        {needsOrder > 0 && (
          <s-stack direction="inline">
            <s-button variant="primary" href="/app/replenishment">
              View products to reorder
            </s-button>
          </s-stack>
        )}
      </s-stack>
    </s-section>
  );
}
