/**
 * Receiving and rejections: one row per line of every delivery received
 * against a purchase order. Quantities are read as recorded at the door and as
 * Shopify confirmed them; nothing here is worked out again.
 */
import { localDateOf, type LocalDate } from "../analytics/shop-calendar";
import type {
  ReceiptLine,
  ReceiptStatus,
} from "../analytics/stock-documents.server";
import type { StockLocation } from "../analytics/stock-levels.server";
import { Decimal } from "../analytics/money";
import { countOf, formatCell } from "./present";
import { lineInfo } from "./purchase-order-reports";
import { IDENTITY_SEARCH_KEYS, identityColumns } from "./sales-reports";
import type { ReportData, ReportNotice } from "./types";
import type { VariantDirectory, VariantInfo } from "./variant-directory";

const UNKNOWN_LOCATION = "Unknown location";

const STATUS_LABELS: Record<ReceiptStatus, string> = {
  PENDING: "Waiting for Shopify",
  POSTED: "In stock",
  PARTIALLY_POSTED: "Partly in stock",
  FAILED: "Failed",
  REVERSING: "Being taken back",
  REVERSED: "Taken back",
  PARTIALLY_REVERSED: "Partly taken back",
  REVERSAL_FAILED: "Take-back failed",
};

/** Receipts whose stock change Shopify has confirmed in full, or that were taken back in full. */
const SETTLED = new Set<ReceiptStatus>(["POSTED", "REVERSED"]);

const CHANNEL_LABELS: Record<string, string> = {
  ADMIN: "Admin",
  POS: "POS",
  SYSTEM: "System",
};

export type ReceiptRow = {
  line: ReceiptLine;
  info: VariantInfo;
  status: string;
  receivedDate: LocalDate;
  location: string;
  receivedBy: string;
  rejected: boolean;
};

export type ReceiptsInput = {
  lines: readonly ReceiptLine[];
  directory: VariantDirectory;
  locations: readonly StockLocation[];
  timeZone: string;
};

function count(value: number): string {
  return formatCell("integer", value, "");
}

function sumOf<Row>(rows: readonly Row[], value: (row: Row) => number): number {
  return rows.reduce((total, row) => total + value(row), 0);
}

export function buildReceiptsReport(
  input: ReceiptsInput,
): ReportData<ReceiptRow> {
  const locationNames = new Map(
    input.locations.map((l) => [l.locationGid, l.name]),
  );
  const rows = input.lines.map((line): ReceiptRow => ({
    line,
    info: lineInfo(line, input.directory),
    status: STATUS_LABELS[line.status] ?? line.status,
    receivedDate: localDateOf(line.createdAt, input.timeZone),
    location: locationNames.get(line.locationGid) ?? UNKNOWN_LOCATION,
    receivedBy: CHANNEL_LABELS[line.actorChannel] ?? line.actorChannel,
    rejected: line.rejectedQty > 0,
  }));

  const unsettled = new Set(
    input.lines.filter((l) => !SETTLED.has(l.status)).map((l) => l.receiptId),
  );
  const notices: ReportNotice[] =
    unsettled.size === 0
      ? []
      : [
          {
            tone: "warning",
            heading: "Some receipts are not settled in Shopify",
            body: `${countOf(unsettled.size, "receipt is", "receipts are")} waiting for Shopify, partly in stock, failed or being taken back. "Counted in stock" shows what Shopify confirmed; filter by Status to see them.`,
          },
        ];

  return {
    columns: [
      {
        key: "received",
        label: "Received",
        kind: "date",
        definition:
          "The day the receipt was recorded, in your store's time zone.",
        value: (r) => r.receivedDate,
      },
      {
        key: "po",
        label: "Purchase order",
        kind: "text",
        value: (r) => r.line.poNumber,
      },
      {
        key: "receipt",
        label: "Receipt",
        kind: "integer",
        definition:
          "1, 2, 3 for the deliveries received against the same purchase order.",
        value: (r) => r.line.receiptNumber,
      },
      {
        key: "supplier",
        label: "Supplier",
        kind: "text",
        value: (r) => r.line.supplierName,
      },
      { key: "status", label: "Status", kind: "text", value: (r) => r.status },
      {
        key: "location",
        label: "Location",
        kind: "text",
        value: (r) => r.location,
      },
      ...identityColumns<ReceiptRow>(),
      {
        key: "ordered",
        label: "Ordered",
        kind: "integer",
        definition: "Units on the order line, less units cancelled.",
        value: (r) => r.line.orderedQty,
      },
      {
        key: "accepted",
        label: "Accepted",
        kind: "integer",
        definition: "Units the receiver accepted into stock on this delivery.",
        value: (r) => r.line.acceptedQty,
      },
      {
        key: "rejected",
        label: "Rejected",
        kind: "integer",
        definition:
          "Units refused at the door. They are never stocked and are still owed by the supplier.",
        value: (r) => r.line.rejectedQty,
      },
      {
        key: "reason",
        label: "Reject reason",
        kind: "text",
        value: (r) => r.line.rejectReason,
      },
      {
        key: "counted",
        label: "Counted in stock",
        kind: "integer",
        definition:
          "Accepted units Shopify confirmed, less any taken back. Lower than Accepted while Shopify has not confirmed the receipt.",
        value: (r) => r.line.countedQty,
      },
      {
        key: "reference",
        label: "Packing slip",
        kind: "text",
        definition: "The packing slip or delivery note number on the receipt.",
        value: (r) => r.line.supplierReference,
      },
      {
        key: "by",
        label: "Received in",
        kind: "text",
        value: (r) => r.receivedBy,
      },
    ],
    rows,
    rowKey: (row) => row.line.lineId,
    defaultSort: { key: "received", direction: "desc" },
    facets: [
      { key: "status", label: "Status", value: (row) => row.status },
      {
        key: "supplier",
        label: "Supplier",
        value: (row) => row.line.supplierName,
      },
      { key: "location", label: "Location", value: (row) => row.location },
      {
        key: "rejections",
        label: "Rejections",
        value: (row) => (row.rejected ? "With rejections" : "None"),
      },
      {
        key: "reason",
        label: "Reject reason",
        value: (row) => row.line.rejectReason,
      },
    ],
    searchKeys: [
      "po",
      "supplier",
      "reference",
      "reason",
      ...IDENTITY_SEARCH_KEYS,
    ],
    summarize: (shown) => {
      const accepted = sumOf(shown, (r) => r.line.acceptedQty);
      const rejected = sumOf(shown, (r) => r.line.rejectedQty);
      const delivered = accepted + rejected;
      return [
        {
          label: "Receipts",
          value: count(new Set(shown.map((r) => r.line.receiptId)).size),
        },
        { label: "Lines", value: count(shown.length) },
        { label: "Units accepted", value: count(accepted) },
        { label: "Units rejected", value: count(rejected) },
        {
          label: "Rejection rate",
          value:
            delivered === 0
              ? formatCell("percent", null, "")
              : formatCell("percent", new Decimal(rejected).div(delivered), ""),
          detail: "Rejected units out of all units delivered",
        },
        {
          label: "Lines with rejections",
          value: count(shown.filter((r) => r.rejected).length),
        },
      ];
    },
    notices,
    dataAsOf: "live",
    methodNotes: [
      "A receipt is listed by the day it was recorded, in your store's time zone.",
      "Quantities are as recorded when the goods were received. Shopify's confirmation of the stock change decides the Counted in stock column.",
      "The rejection rate is rejected units divided by accepted plus rejected units on the lines shown. A line with nothing delivered has no rate.",
      "Units accepted and the rejection rate count every receipt shown, including receipts that were later taken back. Filter by status to leave them out. The Counted in stock column shows what is left in stock after a take-back.",
      "An item's name is today's name in Shopify. An item that has since been deleted keeps the name it had when it was added to the order.",
    ],
  };
}
