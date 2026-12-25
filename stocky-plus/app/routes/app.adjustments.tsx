import { randomUUID } from "node:crypto";
import { useState } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import {
  Form,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { ActionFeedback } from "../components/ActionFeedback";
import { AdjustmentItemSearch } from "../components/adjustments/ItemSearch";
import { OpenedPanel } from "../components/OpenedPanel";
import { PlanRequiredBanner } from "../components/PlanRequiredBanner";
import { chosen } from "../lib/chosen-option";
import { isInventoryWriteEnabled } from "../lib/feature-flags.server";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";
import {
  ADJUSTMENT_MODES,
  ADJUSTMENT_REASONS,
  MAX_ADJUSTMENT_LINES,
  MAX_ADJUSTMENT_NOTE_LENGTH,
  MAX_ADJUSTMENT_TEXT_LENGTH,
  REVERSAL_LABEL,
  adjustmentReasonLabel,
  ownReasonValue,
  type AdjustmentMode,
} from "../services/adjustments/adjustment-input";
import { listOwnAdjustmentReasons } from "../services/adjustments/adjustment-reasons.server";
import {
  formatAdjustmentCursor,
  readAdjustmentHistoryQuery,
} from "../services/adjustments/adjustment-history-query";
import {
  ADJUSTMENT_HISTORY_PAGE_SIZE,
  listAdjustments,
  resumeAdjustment,
  reverseAdjustment,
  submitAdjustment,
  type AdjustmentHistoryEntry,
  type AdjustmentResult,
} from "../services/adjustments/adjustment.server";
import {
  requireAdminTenantWithActor,
  STAFF_REQUIRED_MESSAGE,
} from "../services/inventory-writes/actor.server";
import { readFormId } from "../services/inventory-writes/form-values";
import {
  readPlanAccess,
  requirePlanFor,
} from "../services/inventory-writes/plan-access.server";
import { adjustmentPlanStep } from "../services/inventory-writes/plan-steps";
import { readShopTimeZone } from "../services/inventory-writes/shop-clock.server";
import { formatShopTime } from "../services/inventory-writes/shop-time";
import type {
  InventoryOperationLineStatus,
  InventoryOperationStatus,
} from "../services/inventory-writes/types";
import { listSyncedLocations } from "../services/inventory-writes/locations.server";
import { SYNC_CATALOG_HINT } from "../lib/sync-copy";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, db, tenant } = await requireAdminTenant({ request });
  // The history's "from" and "to" are days on the shop's clock.
  const timeZone = await readShopTimeZone(tenant);
  const query = readAdjustmentHistoryQuery(
    new URL(request.url).searchParams,
    timeZone,
  );

  const [synced, { planActive, planEnded, overLimit }, ownReasons, entries] =
    await Promise.all([
      // The shop's stored locations, all of them, deactivated ones included
      // so that older adjustments keep the name of their location.
      listSyncedLocations(db),
      readPlanAccess(db, admin),
      listOwnAdjustmentReasons(db),
      // One more than a page, to know whether an older page exists.
      listAdjustments(db, {
        from: query.from,
        to: query.to,
        after: query.after,
        take: ADJUSTMENT_HISTORY_PAGE_SIZE + 1,
      }),
    ]);
  const history = entries.slice(0, ADJUSTMENT_HISTORY_PAGE_SIZE);
  const last = history.at(-1);
  const locations = synced.map(({ id, name, isActive }) => ({
    id,
    name,
    isActive,
  }));

  return {
    // Identifies the adjustment the form on this page will record, so that
    // submitting the form twice records it once.
    submissionId: randomUUID(),
    planActive,
    planEnded,
    overLimit,
    timeZone,
    writesEnabled: isInventoryWriteEnabled("adjustmentWrites"),
    locations,
    ownReasons,
    history,
    olderCursor:
      entries.length > ADJUSTMENT_HISTORY_PAGE_SIZE && last
        ? formatAdjustmentCursor({
            createdAt: last.createdAt,
            operationId: last.operationId,
          })
        : null,
    filter: { from: query.fromDay, to: query.toDay },
  };
};

type FormValues = {
  locationId: string;
  mode: string;
  reason: string;
  note: string;
  lines: string;
};

function failure(result: Extract<AdjustmentResult, { ok: false }>) {
  return {
    error: result.error,
    details: result.details,
    problems: result.problems,
  };
}

const text = (value: FormDataEntryValue | null): string =>
  typeof value === "string" ? value : "";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, db, actor } = await requireAdminTenantWithActor({ request });
  const form = await request.formData();
  const intent = form.get("intent");
  // Without an active plan an adjustment that stopped partway can still be
  // finished; a new one, and a reversal, need a plan.
  const step = adjustmentPlanStep(intent);
  await requirePlanFor(step, db, admin);

  if (intent !== "submit" && intent !== "resume" && intent !== "reverse") {
    return { error: "That action is not available." };
  }
  if (!actor) return { error: STAFF_REQUIRED_MESSAGE };

  if (intent === "submit") {
    const values: FormValues = {
      locationId: text(form.get("locationId")),
      mode: text(form.get("mode")),
      reason: text(form.get("reason")),
      note: text(form.get("note")),
      lines: text(form.get("lines")),
    };
    const result = await submitAdjustment(db, admin, actor, {
      submissionId: readFormId(form.get("submissionId")),
      locationId: readFormId(values.locationId),
      reason: values.reason,
      mode: values.mode,
      note: values.note,
      linesText: values.lines,
    });
    if (!result.ok) {
      return {
        ...failure(result),
        // What was typed is handed back only while none of it is in the
        // ledger; a recorded adjustment must not be entered a second time.
        values:
          !result.recorded && values.lines.length <= MAX_ADJUSTMENT_TEXT_LENGTH
            ? values
            : undefined,
      };
    }
    if (result.alreadySubmitted) {
      return {
        ok: true,
        notice:
          "This adjustment was already recorded. Nothing more was sent to Shopify.",
      };
    }
    return {
      ok: true,
      notice:
        result.changedLineCount === 0
          ? "Every quantity already matched Shopify. Nothing was changed."
          : `Adjustment applied to ${result.changedLineCount} ${result.changedLineCount === 1 ? "item" : "items"} in Shopify.`,
    };
  }

  const operationId = readFormId(form.get("operationId"));
  if (!operationId) return { error: "Adjustment not found" };

  if (intent === "resume") {
    const result = await resumeAdjustment(db, admin, operationId);
    return result.ok
      ? { ok: true, notice: "Shopify has now confirmed every change." }
      : failure(result);
  }

  const result = await reverseAdjustment(db, admin, actor, {
    operationId,
    note: text(form.get("note")),
  });
  if (!result.ok) return failure(result);
  return {
    ok: true,
    notice: result.alreadySubmitted
      ? "This adjustment was already reversed. Nothing more was sent to Shopify."
      : "Adjustment reversed. Its changes are undone in Shopify.",
  };
};

const MODE_LABEL: Record<AdjustmentMode, string> = {
  ADJUST: "Add or remove units",
  SET: "Set the available quantity",
};

const STATUS_BADGE: Record<
  InventoryOperationStatus,
  { tone: "success" | "warning" | "critical"; label: string }
> = {
  APPLIED: { tone: "success", label: "Applied" },
  PARTIALLY_APPLIED: { tone: "warning", label: "Partly applied" },
  FAILED: { tone: "critical", label: "Not applied" },
  BLOCKED: { tone: "warning", label: "Switched off" },
  PENDING: { tone: "warning", label: "Not finished" },
  APPLYING: { tone: "warning", label: "Not finished" },
  RETRY_PENDING: { tone: "warning", label: "Not finished" },
};

const LINE_RESULT: Record<InventoryOperationLineStatus, string> = {
  APPLIED: "Applied",
  FAILED: "Refused by Shopify",
  CONFLICT: "Not applied: the quantity changed in Shopify first",
  PENDING: "Not sent yet",
  IN_FLIGHT: "Waiting for Shopify to confirm",
};

const signed = (delta: number) => (delta > 0 ? `+${delta}` : String(delta));

function exportHref(filter: { from: string; to: string }): string {
  const params = new URLSearchParams();
  if (filter.from) params.set("from", filter.from);
  if (filter.to) params.set("to", filter.to);
  const query = params.toString();
  return `/app/adjustments/export${query ? `?${query}` : ""}`;
}

function olderHref(filter: { from: string; to: string }, cursor: string) {
  const params = new URLSearchParams({ after: cursor });
  if (filter.from) params.set("from", filter.from);
  if (filter.to) params.set("to", filter.to);
  return `/app/adjustments?${params.toString()}`;
}

const reverseButtonId = (operationId: string) => `reverse-${operationId}`;

function HistoryEntry({
  entry,
  locationName,
  timeZone,
  busy,
  locked,
}: {
  entry: AdjustmentHistoryEntry;
  locationName: (id: string | null) => string;
  timeZone: string | null;
  /** A request is on its way; nothing is submitted twice. */
  busy: boolean;
  /** `busy`, or the shop has no active plan. */
  locked: boolean;
}) {
  const [confirmingReversal, setConfirmingReversal] = useState(false);
  const badge = STATUS_BADGE[entry.status];
  const isReversal = entry.kind === "REVERSAL";

  return (
    <s-box
      padding="base"
      borderWidth="base"
      borderRadius="base"
      background="base"
    >
      <s-stack direction="block" gap="small">
        <s-stack direction="inline" gap="small" alignItems="center">
          <s-text type="strong">
            {isReversal
              ? REVERSAL_LABEL
              : (entry.reasonLabel ?? adjustmentReasonLabel(entry.reason))}
          </s-text>
          <s-badge tone={badge.tone}>{badge.label}</s-badge>
          {entry.reversedByOperationId && <s-badge>Reversed</s-badge>}
        </s-stack>
        <s-text color="subdued">
          {formatShopTime(entry.createdAt, timeZone)} ·{" "}
          {locationName(entry.locationId)} ·{" "}
          {entry.staffId ? `Staff ID ${entry.staffId}` : "Staff not recorded"}
          {entry.reasonLabel &&
            ` · In Shopify: ${adjustmentReasonLabel(entry.reason)}`}
        </s-text>
        {entry.note && <s-paragraph>{entry.note}</s-paragraph>}

        <s-table>
          <s-table-header-row>
            <s-table-header listSlot="primary">Item</s-table-header>
            <s-table-header>SKU</s-table-header>
            <s-table-header format="numeric">Change</s-table-header>
            <s-table-header format="numeric">Available after</s-table-header>
            <s-table-header>Result</s-table-header>
          </s-table-header-row>
          <s-table-body>
            {entry.lines.map((line, index) => (
              <s-table-row key={index}>
                <s-table-cell>{line.title}</s-table-cell>
                <s-table-cell>{line.sku ?? ""}</s-table-cell>
                <s-table-cell>{signed(line.delta)}</s-table-cell>
                <s-table-cell>
                  {line.quantityAfterChange ??
                    (line.status === "APPLIED" ? (
                      <s-text color="subdued">Not reported by Shopify</s-text>
                    ) : (
                      ""
                    ))}
                </s-table-cell>
                <s-table-cell>
                  {LINE_RESULT[line.status]}
                  {line.status === "FAILED" && line.errorMessage
                    ? `: ${line.errorMessage}`
                    : ""}
                </s-table-cell>
              </s-table-row>
            ))}
          </s-table-body>
        </s-table>

        {entry.canResume && (
          <Form method="post">
            <input type="hidden" name="intent" value="resume" />
            <input type="hidden" name="operationId" value={entry.operationId} />
            <s-stack direction="inline" gap="small" alignItems="center">
              {/* Open without a plan too: it finishes what is recorded. */}
              <s-button
                type="submit"
                variant="primary"
                {...(busy ? { disabled: true } : {})}
              >
                Finish applying
              </s-button>
              <s-text color="subdued">
                Sends only the changes Shopify has not confirmed.
              </s-text>
            </s-stack>
          </Form>
        )}

        {entry.canReverse && !confirmingReversal && (
          <s-stack direction="inline">
            <s-button
              id={reverseButtonId(entry.operationId)}
              variant="tertiary"
              tone="critical"
              onClick={() => setConfirmingReversal(true)}
            >
              Reverse this adjustment
            </s-button>
          </s-stack>
        )}
        {entry.canReverse && confirmingReversal && (
          <OpenedPanel openerId={reverseButtonId(entry.operationId)}>
            <Form method="post" onSubmit={() => setConfirmingReversal(false)}>
              <input type="hidden" name="intent" value="reverse" />
              <input
                type="hidden"
                name="operationId"
                value={entry.operationId}
              />
              <s-stack direction="block" gap="small">
                <s-paragraph>
                  Reversing applies the opposite of every applied line above. It
                  can be done once and cannot itself be reversed.
                </s-paragraph>
                <s-text-field
                  label="Why it is being reversed (optional)"
                  name="note"
                  maxLength={MAX_ADJUSTMENT_NOTE_LENGTH}
                />
                <s-stack direction="inline" gap="small">
                  <s-button
                    type="submit"
                    variant="primary"
                    tone="critical"
                    {...(locked ? { disabled: true } : {})}
                  >
                    Reverse in Shopify
                  </s-button>
                  <s-button
                    variant="secondary"
                    onClick={() => setConfirmingReversal(false)}
                  >
                    Keep it
                  </s-button>
                </s-stack>
              </s-stack>
            </Form>
          </OpenedPanel>
        )}
      </s-stack>
    </s-box>
  );
}

export default function Adjustments() {
  const {
    submissionId,
    planActive,
    planEnded,
    overLimit,
    timeZone,
    writesEnabled,
    locations,
    ownReasons,
    history,
    olderCursor,
    filter,
  } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  // Names of products picked in the search, kept here because the form is
  // rebuilt after each answer and would lose them.
  const [pickedNames, setPickedNames] = useState<Record<string, string>>({});
  // Nothing is submitted twice, and without an active plan nothing but
  // "Finish applying" on an adjustment that stopped partway.
  const busy = navigation.state !== "idle";
  const locked = busy || !planActive;

  const values: Partial<FormValues> =
    (actionData && "values" in actionData ? actionData.values : undefined) ??
    {};
  // Only active locations can take an adjustment; the others only name history.
  const activeLocations = locations.filter((l) => l.isActive);
  const locationName = (id: string | null) =>
    id ? (locations.find((l) => l.id === id)?.name ?? id) : "Unknown location";
  const filtered = Boolean(filter.from || filter.to);

  return (
    <s-page heading="Adjustments">
      {!planActive && (
        <PlanRequiredBanner
          records="Adjustments"
          ended={planEnded}
          finishing={
            history.some((entry) => entry.canResume)
              ? "An adjustment that stopped partway can still be finished."
              : undefined
          }
          overLimit={overLimit}
        />
      )}
      {!writesEnabled && (
        <s-banner tone="warning" heading="Adjustments are switched off">
          <s-paragraph>
            Inventory adjustments are switched off for this app, so a new
            adjustment is not sent to Shopify. Past adjustments can still be
            reviewed and downloaded.
          </s-paragraph>
        </s-banner>
      )}
      <ActionFeedback data={actionData} errorHeading="Adjustment issue" />

      <s-section heading="New adjustment">
        {activeLocations.length === 0 ? (
          <s-paragraph>
            No Shopify locations were found for this shop. Add a location in
            Shopify admin. {SYNC_CATALOG_HINT}, then come back.
          </s-paragraph>
        ) : (
          // Remounted for each new submission ID so a recorded adjustment
          // leaves an empty form behind.
          <Form method="post" key={submissionId}>
            <input type="hidden" name="intent" value="submit" />
            <input type="hidden" name="submissionId" value={submissionId} />
            <s-stack direction="block" gap="base">
              <s-stack direction="inline" gap="base">
                <s-select label="Location" name="locationId" required>
                  {activeLocations.map((l) => (
                    <s-option
                      key={l.id}
                      value={l.id}
                      {...chosen(l.id === values.locationId)}
                    >
                      {l.name}
                    </s-option>
                  ))}
                </s-select>
                <s-select label="Reason" name="reason" required>
                  {ADJUSTMENT_REASONS.map((reason) => (
                    <s-option
                      key={reason.code}
                      value={reason.code}
                      {...chosen(reason.code === values.reason)}
                    >
                      {reason.label}
                    </s-option>
                  ))}
                  {ownReasons.map((reason) => (
                    <s-option
                      key={reason.id}
                      value={ownReasonValue(reason.id)}
                      {...chosen(ownReasonValue(reason.id) === values.reason)}
                    >
                      {reason.name}
                    </s-option>
                  ))}
                </s-select>
                <s-select label="Type of change" name="mode" required>
                  {ADJUSTMENT_MODES.map((mode) => (
                    <s-option
                      key={mode}
                      value={mode}
                      {...chosen(mode === values.mode)}
                    >
                      {MODE_LABEL[mode]}
                    </s-option>
                  ))}
                </s-select>
              </s-stack>
              <AdjustmentItemSearch
                textareaName="lines"
                names={pickedNames}
                onPick={(code, name) =>
                  setPickedNames((known) => ({ ...known, [code]: name }))
                }
              />
              <s-text-area
                label="Items"
                name="lines"
                rows={8}
                value={values.lines ?? ""}
                placeholder={"ABC-123, 5\n0123456789012, -2"}
                details={`One item per line: its SKU or barcode, a comma, then the quantity. Use a minus sign to remove units. Two columns copied from a spreadsheet can be pasted as they are. Up to ${MAX_ADJUSTMENT_LINES} items.`}
                required
              />
              <s-text-field
                label="Note (optional)"
                name="note"
                value={values.note ?? ""}
                maxLength={MAX_ADJUSTMENT_NOTE_LENGTH}
              />
              <s-stack direction="inline" gap="small" alignItems="center">
                <s-button
                  type="submit"
                  variant="primary"
                  {...(navigation.state === "submitting"
                    ? { loading: true }
                    : {})}
                  {...(planActive && writesEnabled ? {} : { disabled: true })}
                >
                  Apply adjustment
                </s-button>
                <s-text color="subdued">
                  Setting a quantity is refused for an item whose stock changes
                  in Shopify while the adjustment is being applied.
                </s-text>
              </s-stack>
              <s-text color="subdued">
                Need a reason that is not in the list?{" "}
                <s-link href="/app/adjustments/reasons">
                  Add your own reasons
                </s-link>
              </s-text>
            </s-stack>
          </Form>
        )}
      </s-section>

      <s-section heading="Adjustment history">
        <s-stack direction="block" gap="base">
          <Form method="get">
            <s-stack direction="inline" gap="base" alignItems="end">
              <s-date-field
                label={timeZone ? "From" : "From (UTC)"}
                name="from"
                value={filter.from}
              />
              <s-date-field
                label={timeZone ? "To" : "To (UTC)"}
                name="to"
                value={filter.to}
              />
              <s-button type="submit" variant="secondary">
                Show
              </s-button>
              {filtered && (
                <s-button href="/app/adjustments" variant="tertiary">
                  Clear dates
                </s-button>
              )}
              <s-button
                href={exportHref(filter)}
                target="_blank"
                variant="secondary"
              >
                Download CSV
              </s-button>
            </s-stack>
          </Form>

          {history.length === 0 ? (
            <s-paragraph>
              {filtered
                ? "No adjustments were recorded between these dates."
                : "No adjustments have been recorded yet. The first one you apply appears here with the result Shopify gave for each item."}
            </s-paragraph>
          ) : (
            history.map((entry) => (
              <HistoryEntry
                key={entry.operationId}
                entry={entry}
                locationName={locationName}
                timeZone={timeZone}
                busy={busy}
                locked={locked}
              />
            ))
          )}

          {olderCursor && (
            <s-stack direction="inline">
              <s-button
                href={olderHref(filter, olderCursor)}
                variant="secondary"
              >
                Older adjustments
              </s-button>
            </s-stack>
          )}
        </s-stack>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
