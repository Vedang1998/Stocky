import { useState } from "react";
import { destinationName, formatDay } from "../../lib/purchasing/display";
import type { FieldErrors } from "../../lib/purchasing/form-input";
import { submitOnEnter } from "../../lib/submit-on-enter";
import { SaveBarForm } from "../SaveBarForm";
import type { PurchasingActionResult } from "../../services/purchasing/action-result.server";
import type { PurchaseOrderView } from "../../services/purchasing/purchase-order-view.server";

type HeaderKey = keyof PurchaseOrderView["header"];

const DATE_FIELDS: Array<{ name: HeaderKey; label: string }> = [
  { name: "issuedOn", label: "Order date" },
  { name: "expectedOn", label: "Expected date" },
  { name: "shipOn", label: "Ship date" },
  { name: "cancelOn", label: "Cancel if not shipped by" },
  { name: "invoiceOn", label: "Invoice date" },
  { name: "paymentDueOn", label: "Payment due" },
];

const TEXT_FIELDS: Array<{
  name: HeaderKey;
  label: string;
  maxLength: number;
}> = [
  {
    name: "supplierOrderNumber",
    label: "Supplier order number",
    maxLength: 128,
  },
  { name: "invoiceNumber", label: "Invoice number", maxLength: 128 },
  { name: "paymentTerms", label: "Payment terms", maxLength: 255 },
  { name: "shippingTerms", label: "Shipping terms", maxLength: 255 },
  { name: "buyerName", label: "Buyer", maxLength: 255 },
];

const LONG_TEXT_FIELDS: Array<{
  name: HeaderKey;
  label: string;
  maxLength: number;
  details?: string;
}> = [
  { name: "shipToAddress", label: "Ship-to address", maxLength: 2000 },
  { name: "billToAddress", label: "Bill-to address", maxLength: 2000 },
  {
    name: "supplierNotes",
    label: "Notes to supplier",
    maxLength: 4000,
    details: "Printed on the purchase order.",
  },
  {
    name: "notes",
    label: "Internal notes",
    maxLength: 4000,
    details: "Never shown to the supplier.",
  },
];

function ReadOnlyDetails({ order }: { order: PurchaseOrderView }) {
  const entries: Array<[string, string]> = [
    ["Deliver to", destinationName(order)],
    [
      "Currency",
      order.exchangeRateInput
        ? `${order.currency} at ${order.exchangeRateInput}`
        : order.currency,
    ],
  ];
  for (const field of DATE_FIELDS) {
    const value = order.header[field.name];
    if (value) entries.push([field.label, formatDay(value)]);
  }
  for (const field of [...TEXT_FIELDS, ...LONG_TEXT_FIELDS]) {
    const value = order.header[field.name];
    if (value) entries.push([field.label, value]);
  }
  return (
    <s-stack direction="block" gap="small-200">
      {entries.map(([label, value]) => (
        <s-stack key={label} direction="inline" gap="small-200">
          <s-text color="subdued">{label}</s-text>
          <s-text>{value}</s-text>
        </s-stack>
      ))}
    </s-stack>
  );
}

/** The details as a form, on the order it is given and that order's version. */
export function PurchaseOrderDetailsForm({
  order,
  shopCurrency,
  refusal,
  onDiscard,
}: {
  order: PurchaseOrderView;
  shopCurrency: string | null;
  /** Why the server refused the last save of these details. */
  refusal?: { fieldErrors: FieldErrors };
  /** The save bar's Discard: start over from the order as loaded. */
  onDiscard: () => void;
}) {
  const { editTerms } = order.permissions;
  const fieldErrors = refusal?.fieldErrors ?? {};
  const destinationListed = order.locationOptions.some(
    (location) => location.gid === order.locationGid,
  );

  return (
    <s-section heading="Details">
      <SaveBarForm
        id="purchase-order-details-save-bar"
        failed={refusal !== undefined}
        onDiscard={onDiscard}
        onKeyDown={submitOnEnter}
      >
        <input type="hidden" name="intent" value="saveDetails" />
        <input type="hidden" name="version" value={order.version} />
        <input type="hidden" name="shownInternal" value={order.shownInternal} />
        <s-stack direction="block" gap="base">
          {editTerms && (
            <s-text color="subdued">
              The supplier of an order cannot be changed. To order from another
              one, download Lines (CSV) under Documents, create an order for the
              right supplier, import that file there and check its unit costs.
              Then {order.status === "DRAFT" ? "delete" : "cancel"} this order.
            </s-text>
          )}
          {editTerms ? (
            <s-stack direction="inline" gap="base">
              <s-select
                label="Deliver to"
                name="locationGid"
                value={order.locationGid}
                error={fieldErrors.locationGid}
              >
                {!destinationListed && (
                  <s-option value={order.locationGid}>
                    {destinationName(order)}
                  </s-option>
                )}
                {order.locationOptions.map((location) => (
                  <s-option key={location.gid} value={location.gid}>
                    {location.name}
                  </s-option>
                ))}
              </s-select>
              <s-text-field
                label="Currency"
                name="currency"
                value={order.currency}
                maxLength={3}
                details="Unit costs and charges keep their numbers. Check them after changing it."
                error={fieldErrors.currency}
                required
              />
              <s-number-field
                label="Exchange rate"
                name="exchangeRate"
                value={order.exchangeRateInput}
                min={0}
                step={0.000001}
                details={
                  shopCurrency && shopCurrency !== order.currency
                    ? `${shopCurrency} for one ${order.currency}.`
                    : "Only needed when the order is not in the shop's currency."
                }
                error={fieldErrors.exchangeRate}
              />
            </s-stack>
          ) : (
            <s-text color="subdued">
              Delivering to {destinationName(order)} in {order.currency}. The
              destination and currency are fixed once receiving has started.
              {(order.status === "PARTIAL" || order.status === "RECEIVED") &&
                " To change them, reverse the receipts first."}
            </s-text>
          )}

          <s-stack direction="inline" gap="base">
            {DATE_FIELDS.map((field) => (
              <s-date-field
                key={field.name}
                label={field.label}
                name={field.name}
                value={order.header[field.name] ?? ""}
                error={fieldErrors[field.name]}
              />
            ))}
          </s-stack>

          <s-stack direction="inline" gap="base">
            {TEXT_FIELDS.map((field) => (
              <s-text-field
                key={field.name}
                label={field.label}
                name={field.name}
                value={order.header[field.name] ?? ""}
                maxLength={field.maxLength}
                error={fieldErrors[field.name]}
              />
            ))}
          </s-stack>

          {LONG_TEXT_FIELDS.map((field) => (
            <s-text-area
              key={field.name}
              label={field.label}
              name={field.name}
              value={order.header[field.name] ?? ""}
              maxLength={field.maxLength}
              details={field.details}
              error={fieldErrors[field.name]}
            />
          ))}

          <s-stack direction="inline" gap="small-200">
            <s-button type="submit" variant="primary">
              Save details
            </s-button>
          </s-stack>
        </s-stack>
      </SaveBarForm>
    </s-section>
  );
}

/**
 * The details as a summary that opens into the form. The form works on the
 * order as it was when opened, so a refused save keeps what was typed and the
 * version it was typed on, whatever someone else changed meanwhile (PR 258
 * store test, item 8b). A saved change closes it, and so does any other change
 * to the order.
 */
export function PurchaseOrderDetailsPanel({
  order,
  shopCurrency,
  result,
}: {
  order: PurchaseOrderView;
  shopCurrency: string | null;
  /** The page's last action result. */
  result: PurchasingActionResult | undefined;
}) {
  const { editHeader } = order.permissions;
  const answer = result?.intent === "saveDetails" ? result : undefined;
  // The order the form was opened on, and why its last save was refused.
  const [opened, setOpened] = useState<{
    order: PurchaseOrderView;
    refusal?: Extract<PurchasingActionResult, { ok: false }>;
  } | null>(answer && !answer.ok ? { order, refusal: answer } : null);
  const open = () => setOpened({ order });
  // Some details are not part of the version, so a save is known by its result.
  const [seenAnswer, setSeenAnswer] = useState(answer);
  if (answer && answer !== seenAnswer) {
    setSeenAnswer(answer);
    setOpened(opened && (answer.ok ? null : { ...opened, refusal: answer }));
  }
  if (
    editHeader &&
    opened &&
    (opened.refusal || opened.order.version === order.version)
  ) {
    return (
      <>
        <PurchaseOrderDetailsForm
          key={opened.order.version}
          order={opened.order}
          shopCurrency={shopCurrency}
          refusal={opened.refusal}
          onDiscard={open}
        />
        <s-button variant="tertiary" onClick={() => setOpened(null)}>
          Close without saving
        </s-button>
      </>
    );
  }
  return (
    <s-section heading="Details">
      <s-stack direction="block" gap="base">
        <ReadOnlyDetails order={order} />
        {editHeader && <s-button onClick={open}>Edit details</s-button>}
      </s-stack>
    </s-section>
  );
}
