import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData } from "react-router";
import type { Prisma } from "@prisma/client";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { requireActivePlanSnapshot } from "../billing/entitlements.server";
import {
  parseBundleComponentForm,
  type BundleComponentErrors,
} from "../lib/bundles/component-form";
import { formatDecimal } from "../lib/decimal-format";
import { serializeDecimals } from "../lib/decimal-wire.server";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";
import { PlanRequiredBanner } from "../components/PlanRequiredBanner";
import { VariantSearchPicker } from "../components/bundles/VariantSearchPicker";
import { readPlanAccess } from "../services/inventory-writes/plan-access.server";

type Component = {
  id: string;
  bundleVariantId: string;
  componentVariantId: string;
  quantity: Prisma.Decimal;
};
type Variant = { shopifyVariantId: string; title: string };

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, db } = await requireAdminTenant({ request });
  const [components, { planActive, planEnded, overLimit }] = await Promise.all([
    db.bomComponent.findMany({
      where: {},
      orderBy: { bundleVariantId: "asc" },
      select: { id: true, bundleVariantId: true, componentVariantId: true, quantity: true },
    }) as Promise<Component[]>,
    readPlanAccess(db, admin),
  ]);
  // Names for the variants the mapped bundles name; the pickers find any
  // other variant by search.
  const named = [
    ...new Set(components.flatMap((c) => [c.bundleVariantId, c.componentVariantId])),
  ];
  const [cached, facts] = named.length
    ? await Promise.all([
        db.shopifyVariantCache.findMany({
          where: { shopifyVariantId: { in: named } },
          select: { shopifyVariantId: true, title: true },
        }) as Promise<Variant[]>,
        db.shopifyVariantFact.findMany({
          where: { shopifyGid: { in: named } },
          select: { shopifyGid: true, displayName: true },
        }) as Promise<Array<{ shopifyGid: string; displayName: string | null }>>,
      ])
    : [[], []];
  const fullNames = new Map(facts.map((f) => [f.shopifyGid, f.displayName]));
  const variants: Variant[] = cached.map((variant) => ({
    shopifyVariantId: variant.shopifyVariantId,
    title: fullNames.get(variant.shopifyVariantId) || variant.title,
  }));
  return { ...serializeDecimals({ components, variants }), planActive, planEnded, overLimit };
};

type ActionResult = { ok: true } | { ok: false; errors: BundleComponentErrors };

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
    return { ok: true };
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

export default function Bundles() {
  const { components, variants, planActive, planEnded, overLimit } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const errors = result && !result.ok ? result.errors : {};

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
      <s-section heading="Map a component">
        <s-paragraph>
          List what each bundle is made of. When a bundle sells, each
          component counts as sold in forecasts, in the sales pace on a purchase
          order and in the Dead stock, Overstock, Sell-through and Inventory
          turns reports, in the quantity set here. Sales reports count the
          bundle only, and the components&apos; stock in Shopify does not change.
        </s-paragraph>
        <s-paragraph>
          The list applies to past sales too. Leave a bundle off it when its app
          already puts the components on the order, or they count twice.
        </s-paragraph>
        <s-paragraph>
          Bundles made in the Shopify Bundles app need no list. Shopify puts
          their components on the order as items of their own, so ProPo already
          counts each one as sold.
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
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
