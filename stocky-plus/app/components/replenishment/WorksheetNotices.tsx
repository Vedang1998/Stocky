import { plural } from "./format";

type NoticeSummary = {
  salesPeriod: string;
  coverage: "FULL" | "PARTIAL" | "NONE";
  historyStart: string | null;
  notStockedAtLocation: number;
  excludedOrders: {
    test: number;
    cancelled: number;
    inconsistentUnits: number;
    missingSalesRecords: number;
  };
};

/**
 * Why a worksheet's numbers may be incomplete: settings this version can't
 * recalculate, sales history that doesn't cover the period, or orders whose
 * sales records could not be counted.
 */
export function WorksheetNotices({
  readable,
  summary,
}: {
  readable: boolean;
  summary: NoticeSummary | null;
}) {
  const excluded = summary?.excludedOrders;
  const unreadableSales = excluded ? excluded.inconsistentUnits + excluded.missingSalesRecords : 0;
  return (
    <>
      {!readable && (
        <s-banner tone="warning" heading="This worksheet can't be recalculated">
          <s-paragraph>
            It was saved by another version of the app. The quantities are shown as saved; generate
            a new worksheet to change the method or period.
          </s-paragraph>
        </s-banner>
      )}
      {summary?.coverage === "NONE" && (
        <s-banner tone="warning" heading="No sales history for this period">
          <s-paragraph>
            {summary.historyStart
              ? `The app's order history starts on ${summary.historyStart}, after the sales period (${summary.salesPeriod}).`
              : `The app has no order history yet for the sales period (${summary.salesPeriod}).`}{" "}
            Sales figures are blank rather than zero, and nothing is suggested from sales.
          </s-paragraph>
        </s-banner>
      )}
      {summary?.coverage === "PARTIAL" && (
        <s-banner tone="warning" heading="Sales history covers only part of this period">
          <s-paragraph>
            The app&apos;s order history starts on {summary.historyStart ?? "a later date"}, inside
            the sales period ({summary.salesPeriod}). Sales before that date are not counted, so
            suggestions may be low.
          </s-paragraph>
        </s-banner>
      )}
      {unreadableSales > 0 && (
        <s-banner tone="warning" heading="Some orders could not be counted">
          <s-paragraph>
            {plural(unreadableSales, "order", "orders")} in the sales period{" "}
            {unreadableSales === 1 ? "has" : "have"} sales records that are missing or don&apos;t
            add up, so {unreadableSales === 1 ? "its" : "their"} units are left out. They are picked
            up once the order sync has caught up.
          </s-paragraph>
        </s-banner>
      )}
    </>
  );
}

/** The sales period behind the numbers, and the orders and variants left out of it. */
export function SalesCounted({ summary }: { summary: NoticeSummary | null }) {
  if (!summary) return null;
  const { excludedOrders: excluded, notStockedAtLocation } = summary;
  const parts = [
    `Sales period: ${summary.salesPeriod}`,
    excluded.test > 0 && `${plural(excluded.test, "test order", "test orders")} left out`,
    excluded.cancelled > 0 &&
      `${plural(excluded.cancelled, "cancelled order", "cancelled orders")} left out`,
    notStockedAtLocation > 0 &&
      `${plural(notStockedAtLocation, "variant", "variants")} not stocked at this location left out`,
  ];
  return <s-text color="subdued">{parts.filter(Boolean).join(" · ")}</s-text>;
}
