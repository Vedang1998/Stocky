import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import {
  Form,
  redirect,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { requireActivePlanSnapshot } from "../billing/entitlements.server";
import { ActionFeedback } from "../components/ActionFeedback";
import { PlanRequiredBanner } from "../components/PlanRequiredBanner";
import { chosen } from "../lib/chosen-option";
import { SYNC_CATALOG_HINT } from "../lib/sync-copy";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";
import {
  requireAdminTenantWithActor,
  STAFF_REQUIRED_MESSAGE,
} from "../services/inventory-writes/actor.server";
import { readFormId } from "../services/inventory-writes/form-values";
import { listSyncedLocations } from "../services/inventory-writes/locations.server";
import { readPlanAccess } from "../services/inventory-writes/plan-access.server";
import { unitCount } from "../services/transfers/transfer-display";
import {
  ANY_SOURCE,
  MAX_OPEN_LINES_READ,
  MAX_OPEN_TRANSFERS_READ,
  MAX_SUGGESTED_LINES,
  MAX_SUGGESTION_ITEMS,
  groupSuggestionsBySource,
  suggestionsHref,
  type SuggestionGroup,
  type TransferSuggestion,
} from "../services/transfers/transfer-suggestions";
import {
  readTransferSuggestions,
  startSuggestedTransfer,
} from "../services/transfers/transfer-suggestions.server";

const REPLENISHMENT_PATH = "/app/replenishment/live";
/** The draft form's word for "the list was shown for one source". */
const ONE_SOURCE = "one";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, db } = await requireAdminTenant({ request });
  const query = new URL(request.url).searchParams;
  const to = readFormId(query.get("to"));
  // "Any location" travels as a word of its own: an option with an empty
  // value submits its label.
  const named = readFormId(query.get("from"));
  const from = named === ANY_SOURCE ? null : named;
  const [locations, { planActive, planEnded, overLimit }, read] =
    await Promise.all([
      listSyncedLocations(db),
      readPlanAccess(db, admin),
      to ? readTransferSuggestions(db, to, { sourceLocationId: from }) : null,
    ]);
  return {
    locations: locations
      .filter((location) => location.isActive)
      .map((location) => ({ id: location.id, name: location.name })),
    planActive,
    planEnded,
    overLimit,
    to,
    from,
    read,
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, tenant, db, actor } = await requireAdminTenantWithActor({
    request,
  });
  await requireActivePlanSnapshot(db, admin);
  const form = await request.formData();
  if (form.get("intent") !== "draft") {
    return { error: "That action is not available." };
  }
  if (!actor) return { error: STAFF_REQUIRED_MESSAGE };

  const result = await startSuggestedTransfer(db, {
    shop: tenant.myshopifyDomain,
    destinationLocationId: readFormId(form.get("to")),
    sourceLocationId: readFormId(form.get("from")),
    // The list was shown for this one source: the draft takes all it can give.
    onlyThisSource: form.get("sources") === ONE_SOURCE,
    actor,
  });
  if (!result.ok) return { error: result.error };
  return redirect(`/app/transfers/${result.transferId}`);
};

const count = (value: number) => value.toLocaleString("en-US");
const items = (value: number) =>
  `${count(value)} ${value === 1 ? "item" : "items"}`;

function SuggestionRows({
  lines,
  withSource,
}: {
  lines: readonly TransferSuggestion[];
  withSource: boolean;
}) {
  return (
    <s-table>
      <s-table-header-row>
        <s-table-header listSlot="primary">Item</s-table-header>
        <s-table-header>SKU</s-table-header>
        <s-table-header format="numeric">In stock here</s-table-header>
        <s-table-header format="numeric">Already coming</s-table-header>
        <s-table-header format="numeric">Minimum</s-table-header>
        <s-table-header format="numeric">Fill to</s-table-header>
        <s-table-header format="numeric">Missing</s-table-header>
        {withSource && (
          <s-table-header format="numeric">Spare there</s-table-header>
        )}
        {withSource && (
          <s-table-header listSlot="secondary" format="numeric">
            Suggested
          </s-table-header>
        )}
      </s-table-header-row>
      <s-table-body>
        {lines.map((line) => (
          <s-table-row key={line.variantId}>
            <s-table-cell>{line.title}</s-table-cell>
            <s-table-cell>{line.sku ?? ""}</s-table-cell>
            <s-table-cell>{count(line.available)}</s-table-cell>
            <s-table-cell>{count(line.coming)}</s-table-cell>
            <s-table-cell>{count(line.minimum)}</s-table-cell>
            <s-table-cell>{count(line.fillTo)}</s-table-cell>
            <s-table-cell>{count(line.needed)}</s-table-cell>
            {withSource && (
              <s-table-cell>{count(line.source?.spare ?? 0)}</s-table-cell>
            )}
            {withSource && (
              <s-table-cell>
                {count(line.quantity)}
                {line.quantity < line.needed ? " (all it can spare)" : ""}
              </s-table-cell>
            )}
          </s-table-row>
        ))}
      </s-table-body>
    </s-table>
  );
}

function SourceGroup({
  group,
  to,
  onlyThisSource,
  locked,
}: {
  group: SuggestionGroup;
  to: string;
  onlyThisSource: boolean;
  locked: boolean;
}) {
  return (
    <s-section heading={`From ${group.name}`}>
      <s-stack direction="block" gap="base">
        <s-paragraph>
          {items(group.lines.length)}, {unitCount(group.units)}.
          {group.more > 0
            ? ` ${items(group.more)} more can come from here; a draft takes ${count(MAX_SUGGESTED_LINES)} items, so start another one after this.`
            : ""}
        </s-paragraph>
        <SuggestionRows lines={group.lines} withSource />
        <Form method="post">
          <input type="hidden" name="intent" value="draft" />
          <input type="hidden" name="to" value={to} />
          <input type="hidden" name="from" value={group.locationId} />
          {onlyThisSource && (
            <input type="hidden" name="sources" value={ONE_SOURCE} />
          )}
          <s-button
            type="submit"
            variant="primary"
            {...(locked ? { disabled: true } : {})}
          >
            Start a draft transfer with these {items(group.lines.length)}
          </s-button>
        </Form>
      </s-stack>
    </s-section>
  );
}

export default function TransferSuggestions() {
  const { locations, planActive, planEnded, overLimit, to, from, read } =
    useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  // Nothing is submitted twice, and nothing at all without an active plan.
  const locked = useNavigation().state !== "idle" || !planActive;
  const grouped = read?.ok ? groupSuggestionsBySource(read.suggestions) : null;
  const only = read?.ok ? read.onlySource : null;

  return (
    <s-page heading="Suggested transfers">
      <s-link slot="breadcrumb-actions" href="/app/transfers">
        Transfers
      </s-link>
      {!planActive && (
        <PlanRequiredBanner
          records="Transfers"
          ended={planEnded}
          overLimit={overLimit}
        />
      )}
      <ActionFeedback data={actionData} errorHeading="Transfer issue" />

      <s-section heading="Which location needs stock?">
        {locations.length < 2 ? (
          <s-paragraph>
            A transfer moves stock between two locations, and fewer than two
            active locations are synced. {SYNC_CATALOG_HINT}, then come back.
          </s-paragraph>
        ) : (
          <s-stack direction="block" gap="base">
            <s-paragraph>
              Choose a location to see the items that are below the Minimum set
              for them there, and which other location can spare the units. With
              one location to take stock from, the list is everything that
              location can give. Minimums and shelf limits per location are set
              on the{" "}
              <s-link href={REPLENISHMENT_PATH}>Replenishment page</s-link>,
              with Set levels.
            </s-paragraph>
            <Form method="get">
              <s-stack direction="inline" gap="base" alignItems="end">
                <s-select label="Location to stock up" name="to" required>
                  {locations.map((location, index) => (
                    <s-option
                      key={location.id}
                      value={location.id}
                      {...chosen(to ? to === location.id : index === 0)}
                    >
                      {location.name}
                    </s-option>
                  ))}
                </s-select>
                <s-select label="Take stock from" name="from">
                  <s-option value={ANY_SOURCE} {...chosen(!from)}>
                    Any location
                  </s-option>
                  {locations.map((location) => (
                    <s-option
                      key={location.id}
                      value={location.id}
                      {...chosen(from === location.id)}
                    >
                      {location.name}
                    </s-option>
                  ))}
                </s-select>
                <s-button type="submit">Show suggestions</s-button>
              </s-stack>
            </Form>
          </s-stack>
        )}
      </s-section>

      {read && !read.ok && (
        <s-banner tone="warning" heading="Choose the locations again">
          <s-paragraph>{read.message}</s-paragraph>
        </s-banner>
      )}

      {read?.ok && grouped && (
        <>
          <s-section heading={`What ${read.destination.name} is short of`}>
            <s-stack direction="block" gap="base">
              {read.itemsChecked === 0 ? (
                <s-paragraph>
                  No item has a Minimum set for {read.destination.name}. Set one
                  on the{" "}
                  <s-link
                    href={`${REPLENISHMENT_PATH}?scope=${encodeURIComponent(read.destination.id)}`}
                  >
                    Replenishment page
                  </s-link>{" "}
                  for each item this location should always hold: run a forecast
                  for it there, then use Set levels. The items that fall below
                  it are listed here.
                </s-paragraph>
              ) : read.suggestions.length === 0 ? (
                <s-paragraph>
                  Nothing to move: every one of the {items(read.itemsChecked)}{" "}
                  with a Minimum here is at or above it, counting units already
                  on their way.
                </s-paragraph>
              ) : (
                <s-paragraph>
                  {items(read.suggestions.length)} of the{" "}
                  {count(read.itemsChecked)} with a Minimum here{" "}
                  {read.suggestions.length === 1 ? "is" : "are"} below it,
                  counting units already on their way.{" "}
                  {grouped.noSource.length === read.suggestions.length
                    ? only
                      ? `${only.name} cannot spare any of them.`
                      : "No other location can spare any of them."
                    : `${items(read.suggestions.length - grouped.noSource.length)} can come from ${only ? only.name : "another location"}.`}
                </s-paragraph>
              )}
              <s-text color="subdued">
                Stock figures are the available units as last synced from
                Shopify. Units already coming are those on draft transfers to
                this location and those in transit to it. A location never gives
                up units below its own Minimum or units it has promised to
                another transfer. Just after a shipment or a receipt the synced
                figures can be behind for a moment, so look a draft over before
                it ships; shipping checks the stock Shopify has at that moment.
                A draft changes no stock: you can edit it before it ships.
              </s-text>
              {read.capped && (
                <s-banner tone="info" heading="Only part of the items shown">
                  <s-paragraph>
                    More than {count(MAX_SUGGESTION_ITEMS)} items have a Minimum
                    at this location. The first {count(MAX_SUGGESTION_ITEMS)}{" "}
                    were worked through.
                  </s-paragraph>
                </s-banner>
              )}
              {read.openTransfersCapped && (
                <s-banner
                  tone="warning"
                  heading="Units on older transfers are not counted"
                >
                  <s-paragraph>
                    This shop has more open transfers, or more items on them,
                    than one page reads: the newest{" "}
                    {count(MAX_OPEN_TRANSFERS_READ)} transfers and{" "}
                    {count(MAX_OPEN_LINES_READ)} of their lines. Units on the
                    oldest ones are not counted as coming or promised, so check
                    a draft before it ships.
                  </s-paragraph>
                </s-banner>
              )}
              {read.leftOut > 0 && (
                <s-paragraph>
                  {items(read.leftOut)} with a Minimum here could not be judged
                  and {read.leftOut === 1 ? "is" : "are"} left out: no longer in
                  the catalog, not tracked in Shopify, or with no stock figure
                  synced for this location.
                </s-paragraph>
              )}
            </s-stack>
          </s-section>

          {grouped.groups.map((group) => (
            <SourceGroup
              key={group.locationId}
              group={group}
              to={read.destination.id}
              onlyThisSource={only != null}
              locked={locked}
            />
          ))}

          {grouped.noSource.length > 0 && (
            <s-section
              heading={
                only
                  ? `${only.name} cannot spare these`
                  : "No location can spare these"
              }
            >
              <s-stack direction="block" gap="base">
                <s-paragraph>
                  {items(grouped.noSource.length)} below{" "}
                  {grouped.noSource.length === 1 ? "its" : "their"} Minimum here
                  cannot come from {only ? only.name : "another location"}. They
                  are candidates for{only ? " another source or" : ""} a
                  purchase order:{" "}
                  <s-link href="/app/replenishment/live">
                    open replenishment
                  </s-link>
                  .
                </s-paragraph>
                <SuggestionRows lines={grouped.noSource} withSource={false} />
              </s-stack>
            </s-section>
          )}

          <s-link href={suggestionsHref()}>Choose another location</s-link>
        </>
      )}
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
