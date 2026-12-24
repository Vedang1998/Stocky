import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { requireActivePlanSnapshot } from "../billing/entitlements.server";
import { listBundles } from "../lib/bundles/bundle-list.server";
import {
  parseBundleComponentForm,
  type BundleComponentErrors,
} from "../lib/bundles/component-form";
import { formatDecimal } from "../lib/decimal-format";
import { serializeDecimals } from "../lib/decimal-wire.server";
import { stripControlCharacters } from "../lib/scanning/barcode";
import { submitOnEnter } from "../lib/submit-on-enter";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";
import { PlanRequiredBanner } from "../components/PlanRequiredBanner";
import { VariantSearchPicker } from "../components/bundles/VariantSearchPicker";
import { readFormId } from "../services/inventory-writes/form-values";
import { readPlanAccess } from "../services/inventory-writes/plan-access.server";
import { readPageNumber } from "../services/stocktakes/stocktake-read.server";

const MAX_SEARCH_LENGTH = 100;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, db } = await requireAdminTenant({ request });
  const query = new URL(request.url).searchParams;
  const onlyBundle = readFormId(query.get("bundle"));
  const search = onlyBundle
    ? ""
    : stripControlCharacters(query.get("q") ?? "")
        .trim()
        .slice(0, MAX_SEARCH_LENGTH);
  const [list, { planActive, planEnded, overLimit }] = await Promise.all([
    listBundles(db, {
      bundleVariantId: onlyBundle,
      search,
      page: readPageNumber(query.get("page")),
    }),
    readPlanAccess(db, admin),
  ]);
  return {
    ...serializeDecimals(list),
    onlyBundle,
    search,
    planActive,
    planEnded,
    overLimit,
  };
};

type ActionResult =
  | { ok: true; addedTo?: string }
  | { ok: false; errors: BundleComponentErrors };

export const action = async ({ request }: ActionFunctionArgs): Promise<ActionResult> => {
  const { admin, tenant, db } = await requireAdminTenant({ request });
  await requireActivePlanSnapshot(db, admin);
  const shop = tenant.myshopifyDomain;
  const form = await request.formData();
  const intent = form.get("intent");

  if (intent === "add") {
    const parsed = parseBundleComponentForm(form);
    if (!parsed.ok) return { ok: false, errors: parsed.errors };
    const { bundleVariantId, componentVariantId, quantity } = parsed.values;

    const known = (await db.shopifyVariantCache.findMany({
      where: { shopifyVariantId: { in: [bundleVariantId, componentVariantId] } },
      select: { shopifyVariantId: true },
    })) as Array<{ shopifyVariantId: string }>;
    const knownIds = new Set(known.map((variant) => variant.shopifyVariantId));
    const errors: BundleComponentErrors = {};
    if (!knownIds.has(bundleVariantId)) {
      errors.bundleVariantId = "This variant is not in your synced catalog.";
    }
    if (!knownIds.has(componentVariantId)) {
      errors.componentVariantId = "This variant is not in your synced catalog.";
    }
    if (Object.keys(errors).length > 0) return { ok: false, errors };

    await db.bomComponent.upsert({
      where: {
        shop_bundleVariantId_componentVariantId: { shop, bundleVariantId, componentVariantId },
      },
      create: { shop, bundleVariantId, componentVariantId, quantity },
      update: { quantity },
    });
    return { ok: true, addedTo: bundleVariantId };
  }

  if (intent === "delete") {
    const id = form.get("id");
    if (typeof id === "string" && id !== "") {
      await db.bomComponent.deleteMany({ where: { id } });
    }
    return { ok: true };
  }

  throw new Response("Unknown form", { status: 400 });
};

const bundleHref = (bundleVariantId: string) =>
  `/app/bundles?${new URLSearchParams({ bundle: bundleVariantId })}`;

function pageHref(search: string, page: number): string {
  const params = new URLSearchParams();
  if (search) params.set("q", search);
  if (page > 1) params.set("page", String(page));
  const query = params.toString();
  return query ? `/app/bundles?${query}` : "/app/bundles";
}

export default function Bundles() {
  const {
    components,
    variants,
    page,
    hasNextPage,
    onlyBundle,
    search,
    planActive,
    planEnded,
    overLimit,
  } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const errors = result && !result.ok ? result.errors : {};
  const addedTo = result?.ok ? result.addedTo : undefined;
  const narrowed = search !== "" || onlyBundle !== null;

  const titles = new Map(variants.map((variant) => [variant.shopifyVariantId, variant.title]));
  const variantTitle = (id: string) => titles.get(id) ?? id;

  const bundles = new Map<string, typeof components>();
  for (const component of components) {
    const list = bundles.get(component.bundleVariantId) ?? [];
    list.push(component);
    bundles.set(component.bundleVariantId, list);
  }

  return (
    <s-page heading="Bundles / Bill of Materials">
      {!planActive && (
        <PlanRequiredBanner records="Bundles" ended={planEnded} overLimit={overLimit} />
      )}
      {addedTo && (
        <s-banner tone="success">
          Component added.{" "}
          {addedTo !== onlyBundle && (
            <s-link href={bundleHref(addedTo)}>Show this bundle</s-link>
          )}
        </s-banner>
      )}
      <s-section heading="Map a component">
        <s-paragraph>
          When a bundle sells, each of its components is counted as sold too,
          in the quantity set here.
        </s-paragraph>
        <Form method="post">
          <input type="hidden" name="intent" value="add" />
          <s-stack direction="block" gap="base">
            <VariantSearchPicker
              label="Bundle variant"
              name="bundleVariantId"
              error={errors.bundleVariantId}
            />
            <VariantSearchPicker
              label="Component variant"
              name="componentVariantId"
              error={errors.componentVariantId}
            />
            <s-number-field
              label="Qty per bundle"
              name="quantity"
              value="1"
              min={0.0001}
              step={0.0001}
              error={errors.quantity}
            />
            <s-button
              type="submit"
              variant="primary"
              {...(planActive ? {} : { disabled: true })}
            >
              Add component
            </s-button>
          </s-stack>
        </Form>
      </s-section>

      {(bundles.size > 0 || narrowed || page > 1) && (
        <s-section heading="Mapped bundles">
          <s-stack direction="block" gap="base">
            <Form method="get" onKeyDown={submitOnEnter}>
              <s-stack direction="inline" gap="small-200" alignItems="end">
                <s-search-field
                  label="Search bundles"
                  labelAccessibilityVisibility="exclusive"
                  name="q"
                  value={search}
                  placeholder="Name, SKU or barcode of a bundle or component"
                />
                <s-button type="submit">Search</s-button>
                {narrowed && (
                  <s-button href={pageHref("", 1)} variant="tertiary">
                    Show all
                  </s-button>
                )}
              </s-stack>
            </Form>
            {bundles.size === 0 && (
              <s-paragraph>
                {search
                  ? `No bundles match “${search}”.`
                  : onlyBundle
                    ? "This bundle has no components."
                    : "No more bundles."}
              </s-paragraph>
            )}
          </s-stack>
        </s-section>
      )}

      {[...bundles.entries()].map(([bundleId, parts]) => (
        <s-section key={bundleId} heading={variantTitle(bundleId)}>
          <s-table>
            <s-table-header-row>
              <s-table-header>Component</s-table-header>
              <s-table-header format="numeric">Qty per bundle</s-table-header>
              <s-table-header>Actions</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {parts.map((part) => (
                <s-table-row key={part.id}>
                  <s-table-cell>{variantTitle(part.componentVariantId)}</s-table-cell>
                  <s-table-cell>{formatDecimal(part.quantity)}</s-table-cell>
                  <s-table-cell>
                    <Form method="post">
                      <input type="hidden" name="intent" value="delete" />
                      <input type="hidden" name="id" value={part.id} />
                      <s-button
                        type="submit"
                        tone="critical"
                        variant="tertiary"
                        {...(planActive ? {} : { disabled: true })}
                      >
                        Remove
                      </s-button>
                    </Form>
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        </s-section>
      ))}

      {(page > 1 || hasNextPage) && (
        <s-stack direction="inline" gap="small-200" alignItems="center">
          {page > 1 && <s-button href={pageHref(search, page - 1)}>Previous</s-button>}
          <s-text color="subdued">Page {page}</s-text>
          {hasNextPage && <s-button href={pageHref(search, page + 1)}>Next</s-button>}
        </s-stack>
      )}
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
