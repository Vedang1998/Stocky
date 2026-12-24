import type { OrderHistoryStatus } from "../../sync/sync-status.server";
import {
  beforeForecastText,
  forecastImportText,
  type SalesImport,
  type SalesImportText,
} from "../../lib/replenishment/sales-import";

function Warning({ heading, body }: SalesImportText) {
  return (
    <s-banner tone="warning" heading={heading}>
      <s-paragraph>{body}</s-paragraph>
    </s-banner>
  );
}

/** Above a forecast whose sales are missing orders. */
export function SalesImportNotice({ state }: { state: SalesImport | null }) {
  return state && <Warning {...forecastImportText(state)} />;
}

/** On a page that offers to run a forecast while orders are missing. */
export function BeforeForecastNotice({ orderHistory }: { orderHistory: OrderHistoryStatus }) {
  return orderHistory === "ready" ? null : <Warning {...beforeForecastText(orderHistory)} />;
}

/** Beside the button that turns such a forecast into purchase orders. */
export function LowQuantitiesWarning() {
  return (
    <Warning
      heading="These quantities can be too low"
      body="They were worked out before all of your orders were imported. A draft purchase order keeps them and does not change when the import finishes. Run the forecast again when all orders are in, or check each quantity first."
    />
  );
}

/** After drafts were made from such a forecast. */
export function CheckDraftsWarning() {
  return (
    <Warning
      heading="Check the quantities before you send"
      body="They were worked out before all of your orders were imported, so they can be too low, and drafts do not change when the import finishes."
    />
  );
}
