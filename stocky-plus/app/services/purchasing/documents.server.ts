/**
 * Purchase-order documents: the PDF for the supplier, the receiving sheet for
 * the warehouse (no costs on it), the supplier email draft, and CSV exports.
 * Each renders from the purchase order's view model, so it shows the same
 * exact amounts as the order page.
 */
import { createElement as h, type ReactElement } from "react";
import type { DocumentProps } from "@react-pdf/renderer";
import { csvDownloadResponse, toCsv } from "../../lib/csv.server";
import { formatDecimal, formatMoney } from "../../lib/decimal-format";
import {
  PDF_STYLES,
  labelled,
  pageFooter,
  renderPdf,
  type ReactPdf,
} from "../../lib/pdf/document.server";
import {
  isLastPart,
  partFileSuffix,
  partRange,
  partTitle,
  pdfPart,
  pdfPartCount,
} from "../../lib/pdf/parts";
import { paperSizeForCountry, type PaperSize } from "../../lib/pdf/paper-size";
import { toFixed, UNIT_COST_SCALE } from "../../lib/purchasing/decimal";
import { formatDay } from "../../lib/purchasing/display";
import { isEnded } from "../../lib/purchasing/order-page";
import {
  STATUS_LABELS,
  type PurchaseOrderStatus,
} from "../../lib/purchasing/status";
import {
  CHARGE_KIND_LABELS,
  signedChargeAmount,
} from "../../lib/purchasing/totals";
import { shopTimeCell, timeColumn } from "../inventory-writes/shop-time";
import type { PurchaseOrderExport } from "./purchase-order-list.server";
import type {
  PurchaseOrderLineView,
  PurchaseOrderView,
} from "./purchase-order-view.server";

/**
 * The paper both documents of an order print on: the standard paper of the
 * country of the location the order is for, where the receiving sheet is
 * used. US Letter, as before, when that country is not known.
 */
function paperSize(order: PurchaseOrderView): PaperSize {
  return paperSizeForCountry(order.location?.countryCode);
}

/** Units the supplier is asked to ship: ordered less cancelled. */
function orderedUnits(line: PurchaseOrderLineView): number {
  return Math.max(0, line.orderedQty - line.cancelledQty);
}

function count(units: number): string {
  return units.toLocaleString("en-US");
}

/** The units left as the columns "Still expected" and "Not delivered". */
function unitsLeft(
  status: PurchaseOrderStatus,
  units: number,
): [expected: number, notDelivered: number] {
  return isEnded(status) ? [0, units] : [units, 0];
}

function isZero(amount: string): boolean {
  return /^-?0(?:\.0+)?$/.test(amount);
}

function present(...parts: Array<string | false | null | undefined>): string {
  return parts
    .filter(
      (part): part is string => typeof part === "string" && part.trim() !== "",
    )
    .join(" · ");
}

function productDetails(line: PurchaseOrderLineView): string {
  return present(
    line.vendorSku && `Supplier SKU ${line.vendorSku}`,
    line.sku && `SKU ${line.sku}`,
    line.packSize !== null && line.packSize > 1 && `Pack of ${line.packSize}`,
    line.orderUnit && `Ordered by ${line.orderUnit}`,
  );
}

/** The longest code, in characters, that fits the product column in one piece. */
const WHOLE_CODE_LENGTH = 40;

/**
 * Keeps a SKU in one piece. A word divided at the end of a line gets a hyphen,
 * and a supplier would read that hyphen as part of the code.
 */
function wholeCodes(
  word: string | null,
  divide?: (word: string | null) => string[],
): string[] {
  if (word === null || word.length <= WHOLE_CODE_LENGTH) return [word ?? ""];
  return divide?.(word) ?? [word];
}

function shipTo(order: PurchaseOrderView): string {
  return (
    order.header.shipToAddress ??
    present(order.location?.name, order.location?.address)
  );
}

/** The lines both PDFs print: those the supplier is still asked to ship. */
function printedLines(order: Pick<PurchaseOrderView, "lines">) {
  return order.lines.filter((line) => orderedUnits(line) > 0);
}

/**
 * How many parts the order's PDFs print in. An order of up to 250 printed
 * lines is one document; a longer one prints 250 lines to a part.
 */
export function purchaseOrderPdfParts(
  order: Pick<PurchaseOrderView, "lines">,
): number {
  return pdfPartCount(printedLines(order).length);
}

/**
 * One part of the purchase order as the supplier receives it: lines, costs
 * and terms. The totals, charges and notes are on the last part.
 */
export function purchaseOrderPdf(
  order: PurchaseOrderView,
  shopName: string | null,
  part = 1,
): Promise<Uint8Array<ArrayBuffer>> {
  return renderPdf((pdf) => purchaseOrderDocument(pdf, order, shopName, part));
}

export function purchaseOrderDocument(
  pdf: ReactPdf,
  order: PurchaseOrderView,
  shopName: string | null,
  part = 1,
): ReactElement<DocumentProps> {
  const { Document, Page, Text, View } = pdf;
  const money = (amount: string) => formatMoney(amount, order.currency);
  // In full: quantity times a cost cut to cents is not the line's amount.
  const unitCost = (amount: string) =>
    formatMoney(amount, order.currency, {
      maximumFractionDigits: UNIT_COST_SCALE,
    });
  const shown = pdfPart(printedLines(order), part);
  const title = partTitle(`Purchase order ${order.poNumber}`, shown);
  const columns = {
    product: { width: "40%" },
    qty: { width: "9%", ...PDF_STYLES.number },
    cost: { width: "15%", ...PDF_STYLES.number },
    discount: { width: "9%", ...PDF_STYLES.number },
    tax: { width: "9%", ...PDF_STYLES.number },
    amount: { width: "18%", ...PDF_STYLES.number },
  };
  const percent = (value: string) =>
    value === "" || isZero(value)
      ? "—"
      : `${formatDecimal(value, { maximumFractionDigits: 3 })}%`;
  const { header } = order;
  const totalRow = (label: string, amount: string) =>
    h(
      View,
      { style: PDF_STYLES.totalRow, key: label },
      h(Text, null, label),
      h(Text, null, money(amount)),
    );

  return h(
    Document,
    { title, author: shopName ?? undefined },
    h(
      Page,
      { size: paperSize(order), style: PDF_STYLES.page },
      h(Text, { style: PDF_STYLES.title }, title),
      h(
        Text,
        { style: PDF_STYLES.subtitle },
        present(
          `Version ${order.version}`,
          header.issuedOn && `Issued ${formatDay(header.issuedOn)}`,
          order.status === "CANCELLED" && "Cancelled",
          partRange(shown, "Lines"),
        ),
      ),
      h(
        View,
        { style: PDF_STYLES.blocks },
        labelled(pdf, "Supplier", [
          order.supplier.name,
          order.supplier.contactEmail,
        ]),
        labelled(pdf, "Ship to", [shopName, shipTo(order)]),
        labelled(pdf, "Bill to", [shopName, header.billToAddress]),
      ),
      h(
        View,
        { style: PDF_STYLES.blocks },
        labelled(pdf, "Expected", [
          header.expectedOn && formatDay(header.expectedOn),
        ]),
        labelled(pdf, "Ship by", [header.shipOn && formatDay(header.shipOn)]),
        labelled(pdf, "Cancel if not shipped by", [
          header.cancelOn && formatDay(header.cancelOn),
        ]),
        labelled(pdf, "Payment terms", [header.paymentTerms]),
        labelled(pdf, "Shipping terms", [header.shippingTerms]),
        labelled(pdf, "Your order number", [header.supplierOrderNumber]),
        labelled(pdf, "Buyer", [header.buyerName]),
      ),
      h(
        View,
        { style: PDF_STYLES.headerRow, fixed: true },
        h(Text, { style: columns.product }, "Product"),
        h(Text, { style: columns.qty }, "Qty"),
        h(Text, { style: columns.cost }, "Unit cost"),
        h(Text, { style: columns.discount }, "Discount"),
        h(Text, { style: columns.tax }, "Tax"),
        h(Text, { style: columns.amount }, "Amount"),
      ),
      ...shown.lines.map((line) =>
        h(
          View,
          { style: PDF_STYLES.row, key: line.id, wrap: false },
          h(
            View,
            { style: columns.product },
            h(Text, null, line.name),
            productDetails(line)
              ? h(
                  Text,
                  { style: PDF_STYLES.detail, hyphenationCallback: wholeCodes },
                  productDetails(line),
                )
              : null,
            line.note ? h(Text, { style: PDF_STYLES.detail }, line.note) : null,
          ),
          h(Text, { style: columns.qty }, count(orderedUnits(line))),
          h(Text, { style: columns.cost }, unitCost(line.unitCost)),
          h(
            Text,
            { style: columns.discount },
            percent(line.discountPercentInput),
          ),
          h(Text, { style: columns.tax }, percent(line.taxRatePercentInput)),
          h(Text, { style: columns.amount }, money(line.netAmount)),
        ),
      ),
      // The totals are for the whole order, so they are printed once.
      isLastPart(shown)
        ? h(
            View,
            { style: PDF_STYLES.totals, wrap: false },
            totalRow(
              `Subtotal (${count(order.totals.units)} ${order.totals.units === 1 ? "unit" : "units"})`,
              order.totals.merchandiseAmount,
            ),
            isZero(order.totals.taxAmount)
              ? null
              : totalRow("Tax", order.totals.taxAmount),
            ...order.charges.map((charge) =>
              totalRow(
                charge.description || CHARGE_KIND_LABELS[charge.kind],
                toFixed(signedChargeAmount(charge)),
              ),
            ),
            h(
              View,
              { style: PDF_STYLES.grandTotal },
              h(Text, null, `Total (${order.currency})`),
              h(Text, null, money(order.totals.totalAmount)),
            ),
          )
        : h(
            Text,
            { style: PDF_STYLES.notes },
            `The order continues on the next part. Its totals are on part ${shown.parts}.`,
          ),
      isLastPart(shown) && header.supplierNotes
        ? h(
            View,
            { style: PDF_STYLES.notes },
            h(Text, { style: PDF_STYLES.label }, "Notes"),
            h(Text, null, header.supplierNotes),
          )
        : null,
      pageFooter(
        pdf,
        partTitle(
          `Purchase order ${order.poNumber}, version ${order.version}`,
          shown,
        ),
      ),
    ),
  );
}

/**
 * One part of the sheet warehouse staff count a delivery against. It shows
 * what is still expected and the retail price for price tags, never what the
 * shop paid.
 */
export function receivingSheetPdf(
  order: PurchaseOrderView,
  shopCurrency: string | null,
  part = 1,
): Promise<Uint8Array<ArrayBuffer>> {
  return renderPdf((pdf) =>
    receivingSheetDocument(pdf, order, shopCurrency, part),
  );
}

export function receivingSheetDocument(
  pdf: ReactPdf,
  order: PurchaseOrderView,
  shopCurrency: string | null,
  part = 1,
): ReactElement<DocumentProps> {
  const { Document, Page, Text, View } = pdf;
  const shown = pdfPart(printedLines(order), part);
  const title = partTitle(`Receiving sheet ${order.poNumber}`, shown);
  const retail = (amount: string | null) =>
    amount === null
      ? "—"
      : shopCurrency
        ? formatMoney(amount, shopCurrency)
        : formatDecimal(amount, { maximumFractionDigits: 2 });
  const ended = isEnded(order.status);
  const columns = {
    product: { width: "34%" },
    barcode: { width: "20%" },
    ordered: { width: "9%", ...PDF_STYLES.number },
    received: { width: "9%", ...PDF_STYLES.number },
    expected: { width: ended ? "18%" : "9%", ...PDF_STYLES.number },
    retail: { width: "10%", ...PDF_STYLES.number },
    counted: { width: "9%", alignItems: "flex-end" as const },
  };

  return h(
    Document,
    { title },
    h(
      Page,
      { size: paperSize(order), style: PDF_STYLES.page },
      h(Text, { style: PDF_STYLES.title }, title),
      h(
        Text,
        { style: PDF_STYLES.subtitle },
        present(
          STATUS_LABELS[order.status],
          `${count(order.totals.remainingUnits)} of ${count(order.totals.units)} units ${ended ? "not delivered" : "still expected"}`,
          partRange(shown, "Lines"),
        ),
      ),
      h(
        View,
        { style: PDF_STYLES.blocks },
        labelled(pdf, "Supplier", [order.supplier.name]),
        labelled(pdf, "Destination", [
          order.location?.name ?? "Unknown location",
        ]),
        labelled(pdf, "Expected", [
          order.header.expectedOn
            ? formatDay(order.header.expectedOn)
            : "Not set",
        ]),
        labelled(pdf, "Supplier order number", [
          order.header.supplierOrderNumber,
        ]),
      ),
      h(
        View,
        { style: PDF_STYLES.headerRow, fixed: true },
        h(Text, { style: columns.product }, "Product"),
        h(Text, { style: columns.barcode }, "Barcode / SKU"),
        h(Text, { style: columns.ordered }, "Ordered"),
        h(Text, { style: columns.received }, "Received"),
        h(
          Text,
          { style: columns.expected },
          ended ? "Not delivered" : "Expected",
        ),
        h(Text, { style: columns.retail }, "Retail"),
        ended
          ? null
          : h(
              Text,
              { style: { ...columns.counted, textAlign: "right" as const } },
              "Counted",
            ),
      ),
      ...shown.lines.map((line) =>
        h(
          View,
          { style: PDF_STYLES.row, key: line.id, wrap: false },
          h(
            View,
            { style: columns.product },
            h(Text, null, line.name),
            line.vendorSku
              ? h(
                  Text,
                  { style: PDF_STYLES.detail },
                  `Supplier SKU ${line.vendorSku}`,
                )
              : null,
          ),
          h(
            View,
            { style: columns.barcode },
            h(Text, null, line.barcode || line.sku || "—"),
            line.barcode && line.sku
              ? h(Text, { style: PDF_STYLES.detail }, `SKU ${line.sku}`)
              : null,
          ),
          h(Text, { style: columns.ordered }, count(orderedUnits(line))),
          h(Text, { style: columns.received }, count(line.receivedQty)),
          h(Text, { style: columns.expected }, count(line.remainingQty)),
          h(Text, { style: columns.retail }, retail(line.retailPrice)),
          ended
            ? null
            : h(
                View,
                { style: columns.counted },
                h(View, {
                  style: {
                    width: 34,
                    height: 14,
                    borderWidth: 0.75,
                    borderColor: "#111",
                  },
                }),
              ),
        ),
      ),
      pageFooter(pdf, title),
    ),
  );
}

/**
 * `PO-1001-receiving-v2.pdf`. A PDF that is one of several parts says which:
 * `PO-1001-v2-part-2-of-3.pdf`.
 */
export function purchaseOrderFilename(
  order: Pick<PurchaseOrderView, "poNumber" | "version">,
  suffix: string,
  extension: "pdf" | "csv",
  part?: { part: number; parts: number },
): string {
  const partSuffix = part ? partFileSuffix(part.part, part.parts) : "";
  return `${order.poNumber}${suffix}-v${order.version}${partSuffix}.${extension}`;
}

const LINE_COLUMNS = [
  "PO number",
  "Product",
  "Variant ID",
  "SKU",
  "Supplier SKU",
  "Barcode",
  "Ordered",
  "Cancelled",
  "Received",
  "Still expected",
  "Not delivered",
  "Currency",
  "Unit cost",
  "Discount %",
  "Tax %",
  "Net amount",
  "Tax amount",
  "Landed unit cost",
  "Retail price",
  "Note",
] as const;

/** One row per line, every amount as an exact decimal. */
export function purchaseOrderLinesCsv(order: PurchaseOrderView): Response {
  const csv = toCsv(
    LINE_COLUMNS,
    order.lines.map((line) => [
      order.poNumber,
      line.name,
      line.variantGid,
      line.sku,
      line.vendorSku,
      line.barcode,
      line.orderedQty,
      line.cancelledQty,
      line.receivedQty,
      ...unitsLeft(order.status, line.remainingQty),
      order.currency,
      line.unitCost,
      line.discountPercentInput || "0",
      line.taxRatePercentInput || "0",
      line.netAmount,
      line.taxAmount,
      line.landedUnitCost,
      line.retailPrice,
      line.note,
    ]),
  );
  return csvDownloadResponse(
    csv,
    purchaseOrderFilename(order, "-lines", "csv"),
  );
}

const LIST_COLUMNS = [
  "PO number",
  "Status",
  "Archived",
  "Supplier",
  "Destination",
  "Expected",
  "Overdue",
  "Ordered units",
  "Received units",
  "Still expected",
  "Not delivered",
  "Currency",
  "Total",
] as const;

export function purchaseOrderListCsv(
  list: PurchaseOrderExport,
  locationNames: ReadonlyMap<string, string>,
  filename: string,
  timeZone: string | null,
): Response {
  const csv = toCsv(
    [...LIST_COLUMNS, timeColumn("Updated", timeZone)],
    list.items.map((po) => [
      po.poNumber,
      STATUS_LABELS[po.status],
      po.archived ? "Yes" : "No",
      po.supplierName,
      locationNames.get(po.locationGid) ?? "Unknown location",
      po.expectedOn,
      po.overdue ? "Yes" : "No",
      po.orderedUnits,
      po.receivedUnits,
      ...unitsLeft(po.status, po.remainingUnits),
      po.currency,
      po.total,
      shopTimeCell(new Date(po.updatedAt), timeZone),
    ]),
  );
  return csvDownloadResponse(csv, filename);
}

/**
 * Longest email link offered, as the browser gets it: a space counts three
 * characters there and a Cyrillic letter six. Chrome on Windows does nothing
 * with a link over 2,046 characters, and mail apps have similar limits.
 */
const EMAIL_LINK_LIMIT = 2_000;

/**
 * A draft email to the supplier, opened in the merchant's own mail app. It
 * lists the order and asks the merchant to attach the PDF; nothing is sent
 * from the app. What does not fit in the link is left to the PDF. Null when
 * the supplier has no email address.
 */
export function supplierEmailHref(
  order: PurchaseOrderView,
  shopName: string | null,
): string | null {
  const to = order.supplier.contactEmail?.trim();
  if (!to) return null;
  const { header } = order;
  const address = encodeURIComponent(to).replace(/%40/g, "@");
  const subject = `Purchase order ${order.poNumber}${shopName ? ` from ${shopName}` : ""}`;

  const parts = purchaseOrderPdfParts(order);
  const intro = [
    `Hello ${order.supplier.name},`,
    "",
    `Please find our purchase order ${order.poNumber} (version ${order.version}) attached${parts > 1 ? ` in ${parts} parts` : ""}.`,
    "",
  ];
  let destination = shipTo(order);
  let notes = header.supplierNotes;
  const lines = printedLines(order).map(
    (line) =>
      `- ${orderedUnits(line)} × ${line.name}${line.vendorSku ? ` (${line.vendorSku})` : ""}`,
  );
  /** The link with the first `count` lines, and how many more there are. */
  const link = (count: number): string => {
    const more = lines.length - count;
    const body = [
      ...intro,
      ...lines.slice(0, count),
      ...(more > 0
        ? [`- and ${more} more ${more === 1 ? "line" : "lines"}; see the attached PDF`]
        : []),
      "",
      `Total: ${formatMoney(order.totals.totalAmount, order.currency)}`,
      ...(header.expectedOn
        ? [`Expected: ${formatDay(header.expectedOn)}`]
        : []),
      ...(destination ? [`Ship to: ${destination}`] : []),
      ...(notes ? ["", notes] : []),
      "",
      "Thank you,",
      shopName ?? "",
    ]
      .join("\n")
      .trimEnd();
    return `mailto:${address}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  };
  const fits = (href: string) => href.length <= EMAIL_LINK_LIMIT;

  if (notes && !fits(link(0))) notes = "Our notes are in the attached PDF.";
  if (destination && !fits(link(0))) destination = "see the attached PDF";
  if (fits(link(lines.length))) return link(lines.length);
  let count = 0;
  while (count + 1 < lines.length && fits(link(count + 1))) count++;
  return link(count);
}
