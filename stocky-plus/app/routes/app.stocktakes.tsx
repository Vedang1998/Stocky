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
import { EmptyState } from "../components/EmptyState";
import { PlanRequiredBanner } from "../components/PlanRequiredBanner";
import { chosen } from "../lib/chosen-option";
import { isInventoryWriteEnabled } from "../lib/feature-flags.server";
import { submitOnEnter } from "../lib/submit-on-enter";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";
import {
  requireAdminTenantWithActor,
  STAFF_REQUIRED_MESSAGE,
} from "../services/inventory-writes/actor.server";
import { readFormId } from "../services/inventory-writes/form-values";
import { listSyncedLocations } from "../services/inventory-writes/locations.server";
import { readPlanAccess } from "../services/inventory-writes/plan-access.server";
import { readShopTimeZone } from "../services/inventory-writes/shop-clock.server";
import { formatShopTime } from "../services/inventory-writes/shop-time";
import {
  listStocktakes,
  readListView,
  readPageNumber,
  type StocktakeListView,
} from "../services/stocktakes/stocktake-read.server";
import { createStocktake } from "../services/stocktakes/stocktake.server";
import { MAX_STOCKTAKE_NAME_LENGTH } from "../services/stocktakes/stocktake-limits";
import {
  MAX_SELECTION_CHOICES,
  MAX_SELECTION_VALUE_LENGTH,
  TAG_SCOPE,
  readCountScopeChoice,
  selectionOptionValue,
} from "../services/stocktakes/stocktake-selection";
import {
  listCountSelectionChoices,
  type CountSelectionChoices,
} from "../services/stocktakes/stocktake-selection.server";
import {
  STOCKTAKE_SCOPE_LABEL,
  STOCKTAKE_STATUS_BADGE,
} from "../services/stocktakes/stocktake-display";
import { SYNC_CATALOG_HINT } from "../lib/sync-copy";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, db, tenant } = await requireAdminTenant({ request });
  const params = new URL(request.url).searchParams;
  const view = readListView(params.get("view"));
  const page = readPageNumber(params.get("page"));

  const [
    { stocktakes, hasMore },
    locations,
    { planActive, planEnded, overLimit },
    timeZone,
    choices,
  ] = await Promise.all([
    listStocktakes(db, { view, page }),
    listSyncedLocations(db),
    readPlanAccess(db, admin),
    readShopTimeZone(tenant),
    // Read where counts are started from, the first page of open counts:
    // the lists cost a large catalog most of a second (SEC185-N3).
    view === "open" && page === 1 ? listCountSelectionChoices(db) : null,
  ]);
  return {
    stocktakes,
    hasMore,
    view,
    page,
    locations,
    planActive,
    planEnded,
    overLimit,
    timeZone,
    choices,
    writesEnabled: isInventoryWriteEnabled("stocktakeInventoryWrites"),
  };
};

interface CreateValues {
  name: string;
  locationId: string;
  scope: string;
  tag: string;
  blind: string;
}

const text = (value: FormDataEntryValue | null): string =>
  typeof value === "string" ? value : "";

/** The longest value a "What to count" option has: a kind, a colon and what it names. */
const MAX_SCOPE_VALUE_LENGTH = MAX_SELECTION_VALUE_LENGTH + 16;

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, tenant, db, actor } = await requireAdminTenantWithActor({
    request,
  });
  await requireActivePlanSnapshot(db, admin);
  const form = await request.formData();
  if (form.get("intent") !== "create") {
    return { error: "That action is not available." };
  }

  const values: CreateValues = {
    name: text(form.get("name")).slice(0, MAX_STOCKTAKE_NAME_LENGTH + 1),
    locationId: text(form.get("locationId")),
    scope: text(form.get("scope")).slice(0, MAX_SCOPE_VALUE_LENGTH),
    tag: text(form.get("tag")).slice(0, MAX_SELECTION_VALUE_LENGTH + 1),
    blind: text(form.get("blind")),
  };
  // Refused with what was entered, so the form is not emptied.
  if (!actor) return { error: STAFF_REQUIRED_MESSAGE, values };
  const choice = readCountScopeChoice(values.scope, values.tag);
  if (!choice) {
    return {
      error:
        values.scope === TAG_SCOPE
          ? `Type the tag to count, as it is written in Shopify, in at most ${MAX_SELECTION_VALUE_LENGTH} characters.`
          : "Choose what to count from the list.",
      values,
    };
  }
  const result = await createStocktake(db, admin, {
    shop: tenant.myshopifyDomain,
    locationId: readFormId(values.locationId),
    name: values.name,
    scope: choice.scope,
    selection: choice.selection,
    blind: values.blind === "hide",
    actor,
  });
  if (!result.ok) return { error: result.error, values };
  return redirect(`/app/stocktakes/${result.stocktakeId}`);
};

function listHref(view: StocktakeListView, page: number): string {
  const params = new URLSearchParams();
  if (view !== "open") params.set("view", view);
  if (page > 1) params.set("page", String(page));
  const query = params.toString();
  return `/app/stocktakes${query ? `?${query}` : ""}`;
}

/** The vendors, product types and collections a count can start from, as groups of options. */
function selectionGroups(choices: CountSelectionChoices) {
  return [
    {
      label: "One vendor",
      options: choices.vendors.map((name) => ({
        name,
        value: selectionOptionValue({ kind: "VENDOR", value: name }),
      })),
    },
    {
      label: "One product type",
      options: choices.productTypes.map((name) => ({
        name,
        value: selectionOptionValue({ kind: "PRODUCT_TYPE", value: name }),
      })),
    },
    {
      label: "One collection",
      options: choices.collections.map((collection) => ({
        name: collection.title,
        value: selectionOptionValue({
          kind: "COLLECTION",
          value: collection.id,
        }),
      })),
    },
  ].filter((group) => group.options.length > 0);
}

export default function Stocktakes() {
  const {
    stocktakes,
    hasMore,
    view,
    page,
    locations,
    planActive,
    planEnded,
    overLimit,
    timeZone,
    choices,
    writesEnabled,
  } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  // Nothing is submitted twice, and nothing at all without an active plan.
  const locked = useNavigation().state !== "idle" || !planActive;
  // Enter in a field submits too, so it is taken away with the buttons.
  const onEnter = planActive ? submitOnEnter : undefined;

  const values: Partial<CreateValues> =
    actionData && "values" in actionData ? (actionData.values ?? {}) : {};
  const activeLocations = locations.filter((location) => location.isActive);
  const locationName = (id: string) =>
    locations.find((location) => location.id === id)?.name ??
    "Location no longer in Shopify";

  return (
    <s-page heading="Stocktakes">
      <s-button slot="primary-action" variant="primary" href="#start-count">
        Start a count
      </s-button>
      {!planActive && (
        <PlanRequiredBanner
          records="Stocktakes"
          ended={planEnded}
          overLimit={overLimit}
        />
      )}
      {!writesEnabled && (
        <s-banner
          tone="warning"
          heading="Stock changes from counts are switched off"
        >
          <s-paragraph>
            Counts can be started and counted. Completing a count, which changes
            stock in Shopify, stays unavailable until it is switched on for this
            app.
          </s-paragraph>
        </s-banner>
      )}
      <ActionFeedback data={actionData} errorHeading="Stocktake issue" />

      <s-section heading={view === "open" ? "Open counts" : "Closed counts"}>
        <s-stack direction="block" gap="base">
          <s-stack direction="inline" gap="base">
            {view === "open" ? (
              <s-link href={listHref("closed", 1)}>
                Show completed and cancelled counts
              </s-link>
            ) : (
              <s-link href={listHref("open", 1)}>Show open counts</s-link>
            )}
          </s-stack>

          {stocktakes.length === 0 ? (
            view === "open" && page === 1 ? (
              <EmptyState
                heading="No count in progress"
                primary={{ label: "Start a count", href: "#start-count" }}
              >
                Count the stock on your shelves, review the differences, then
                apply them to Shopify.
              </EmptyState>
            ) : (
              <s-paragraph>
                {view === "open"
                  ? "No count is in progress."
                  : page > 1
                    ? "No more counts."
                    : "No count has been completed or cancelled yet."}
              </s-paragraph>
            )
          ) : (
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">Count</s-table-header>
                <s-table-header listSlot="labeled">Location</s-table-header>
                <s-table-header listSlot="secondary">Status</s-table-header>
                <s-table-header listSlot="labeled">Type</s-table-header>
                <s-table-header listSlot="labeled">Counted</s-table-header>
                <s-table-header listSlot="labeled">Started</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {stocktakes.map((stocktake) => {
                  const badge = STOCKTAKE_STATUS_BADGE[stocktake.status];
                  return (
                    <s-table-row key={stocktake.id}>
                      <s-table-cell>
                        <s-link href={`/app/stocktakes/${stocktake.id}`}>
                          {stocktake.name}
                        </s-link>
                      </s-table-cell>
                      <s-table-cell>
                        {locationName(stocktake.locationId)}
                      </s-table-cell>
                      <s-table-cell>
                        <s-badge tone={badge.tone}>{badge.label}</s-badge>
                      </s-table-cell>
                      <s-table-cell>
                        {STOCKTAKE_SCOPE_LABEL[stocktake.scope]}
                        {stocktake.blind ? ", blind" : ""}
                      </s-table-cell>
                      <s-table-cell>
                        {stocktake.countedCount.toLocaleString("en-US")} of{" "}
                        {stocktake.lineCount.toLocaleString("en-US")}
                      </s-table-cell>
                      <s-table-cell>
                        {formatShopTime(
                          stocktake.startedAt ?? stocktake.createdAt,
                          timeZone,
                        )}
                      </s-table-cell>
                    </s-table-row>
                  );
                })}
              </s-table-body>
            </s-table>
          )}

          {(page > 1 || hasMore) && (
            <s-stack direction="inline" gap="base">
              {page > 1 && (
                <s-link href={listHref(view, page - 1)}>Newer counts</s-link>
              )}
              {hasMore && (
                <s-link href={listHref(view, page + 1)}>Older counts</s-link>
              )}
            </s-stack>
          )}
        </s-stack>
      </s-section>

      <div id="start-count">
        <s-section heading="Start a count">
          {activeLocations.length === 0 ? (
            <s-paragraph>
              No active locations are synced yet. {SYNC_CATALOG_HINT}, then
              start a count.
            </s-paragraph>
          ) : (
            <Form method="post" onKeyDown={onEnter}>
              <input type="hidden" name="intent" value="create" />
              <s-stack direction="block" gap="base">
                <s-grid
                  gridTemplateColumns="repeat(auto-fit, minmax(220px, 1fr))"
                  gap="base"
                >
                  <s-text-field
                    label="Name"
                    name="name"
                    placeholder="Monthly count"
                    maxLength={MAX_STOCKTAKE_NAME_LENGTH}
                    value={values.name ?? ""}
                  />
                  <s-select label="Location" name="locationId" required>
                    {activeLocations.map((location) => (
                      <s-option
                        key={location.id}
                        value={location.id}
                        {...chosen(values.locationId === location.id)}
                      >
                        {location.name}
                      </s-option>
                    ))}
                  </s-select>
                  <s-select label="What to count" name="scope">
                    <s-option
                      value="FULL"
                      {...chosen(!values.scope || values.scope === "FULL")}
                    >
                      Everything stocked at the location
                    </s-option>
                    <s-option
                      value="PARTIAL"
                      {...chosen(values.scope === "PARTIAL")}
                    >
                      Only the items scanned or added
                    </s-option>
                    <s-option
                      value={TAG_SCOPE}
                      {...chosen(values.scope === TAG_SCOPE)}
                    >
                      Items with the tag typed below
                    </s-option>
                    {(choices ? selectionGroups(choices) : []).map((group) => (
                      <s-option-group key={group.label} label={group.label}>
                        {group.options.map((option) => (
                          <s-option
                            key={option.value}
                            value={option.value}
                            {...chosen(values.scope === option.value)}
                          >
                            {option.name}
                          </s-option>
                        ))}
                      </s-option-group>
                    ))}
                  </s-select>
                  <s-text-field
                    label="Tag (only for a count by tag)"
                    name="tag"
                    maxLength={MAX_SELECTION_VALUE_LENGTH}
                    value={values.tag ?? ""}
                  />
                  <s-select label="Expected quantities" name="blind">
                    <s-option value="show" {...chosen(values.blind !== "hide")}>
                      Show while counting
                    </s-option>
                    <s-option value="hide" {...chosen(values.blind === "hide")}>
                      Hide while counting (blind count)
                    </s-option>
                  </s-select>
                </s-grid>
                <s-stack direction="inline" gap="base" alignItems="center">
                  <s-button
                    type="submit"
                    variant="primary"
                    {...(locked ? { disabled: true } : {})}
                  >
                    Start count
                  </s-button>
                  <s-text color="subdued">
                    Expected quantities are frozen from Shopify&apos;s on-hand
                    stock at the location when the count starts.
                  </s-text>
                </s-stack>
                <s-text color="subdued">
                  A count of one vendor, product type, collection or tag starts
                  with the items of it that are stocked at the location.
                  {choices?.truncated
                    ? ` The list shows the first ${MAX_SELECTION_CHOICES} of each kind by name.`
                    : ""}
                  {!choices && (
                    <>
                      {" "}
                      Vendors, product types and collections are listed on{" "}
                      <s-link href="/app/stocktakes">
                        the first page of open counts
                      </s-link>
                      .
                    </>
                  )}
                </s-text>
              </s-stack>
            </Form>
          )}
        </s-section>
      </div>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
