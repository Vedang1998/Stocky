import type { SalesNotCounted } from "../../lib/replenishment/location-sales";
import { SALES_FROM_LABELS, type SalesFrom } from "../../lib/replenishment/types";
import { plural } from "./format";

type NoticeSummary = {
  salesPeriod: string;
  netUnits: number | null;
  salesNotCounted: SalesNotCounted | null;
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

/** Beside the quantities of a forecast for one location that come from sales. */
export function WholeStoreSalesWarning({ location }: { location: string }) {
  return (
    <s-banner tone="warning" heading={`These quantities cover the whole store's sales, not only ${location}'s`}>
      <s-paragraph>
        Each suggestion takes the stock at {location} and the sales of the whole store, so ordering
        like this for more than one location orders the same sales more than once.
      </s-paragraph>
      <s-paragraph>
        To order for the store, choose <s-text type="strong">All locations together</s-text>. To
        order for {location} alone, make a <s-text type="strong">Custom worksheet</s-text> and set{" "}
        <s-text type="strong">Sales to count</s-text> to{" "}
        <s-text type="strong">{SALES_FROM_LABELS.LOCATION}</s-text>.
      </s-paragraph>
    </s-banner>
  );
}

/**
 * Why a location's own forecast can be low: most of what sold was sold online
 * or without a store location, and is not in it.
 */
export function MostlyOnlineWarning({
  location,
  summary,
}: {
  location: string;
  summary: NoticeSummary | null;
}) {
  const left = summary?.salesNotCounted?.withoutLocation ?? 0;
  const counted = summary?.netUnits ?? 0;
  if (left <= 0 || left < counted) return null;
  return (
    <s-banner tone="warning" heading={`Most of these products sell online, not at ${location}`}>
      <s-paragraph>
        This forecast counts {plural(counted, "unit", "units")} sold at {location}. Another{" "}
        {plural(left, "unit was", "units were")} sold online or without a store location and{" "}
        {left === 1 ? "is" : "are"} not in these quantities, so they can be too low if {location}{" "}
        ships online orders.
      </s-paragraph>
      <s-paragraph>
        To count them, make a <s-text type="strong">Custom worksheet</s-text> for {location} and set{" "}
        <s-text type="strong">Sales to count</s-text> to{" "}
        <s-text type="strong">{SALES_FROM_LABELS.LOCATION_AND_ONLINE}</s-text>.
      </s-paragraph>
    </s-banner>
  );
}

const SALES_COUNTED: Record<SalesFrom, string> = {
  LOCATION: "this location only",
  LOCATION_AND_ONLINE: "this location and online",
  WHOLE_STORE: "the whole store",
};

function unitsOf(netUnits: number | null): string {
  return netUnits == null ? "" : `, ${plural(netUnits, "unit", "units")}`;
}

/** The sales period behind the numbers, and the orders and variants left out of it. */
export function SalesCounted({
  summary,
  salesFrom,
}: {
  summary: NoticeSummary | null;
  /** Whose sales were counted, for one of several locations. */
  salesFrom: SalesFrom | null;
}) {
  if (!summary) return null;
  const { excludedOrders: excluded, notStockedAtLocation, salesNotCounted: left } = summary;
  const parts = [
    `Sales period: ${summary.salesPeriod}`,
    salesFrom && `Sales counted: ${SALES_COUNTED[salesFrom]}${unitsOf(summary.netUnits)}`,
    left &&
      left.withoutLocation !== 0 &&
      `Not counted: ${plural(left.withoutLocation, "unit", "units")} sold online or without a store location`,
    left &&
      left.atOtherLocations !== 0 &&
      `Not counted: ${plural(left.atOtherLocations, "unit", "units")} sold at other locations`,
    excluded.test > 0 && `${plural(excluded.test, "test order", "test orders")} left out`,
    excluded.cancelled > 0 &&
      `${plural(excluded.cancelled, "cancelled order", "cancelled orders")} left out`,
    notStockedAtLocation > 0 &&
      `${plural(notStockedAtLocation, "variant", "variants")} not stocked at this location left out`,
  ];
  return <s-text color="subdued">{parts.filter(Boolean).join(" · ")}</s-text>;
}
