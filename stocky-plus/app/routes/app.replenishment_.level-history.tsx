/**
 * Level history: every bulk "Set levels" save made on a worksheet, and for
 * each one the levels it overwrote and what it set them to.
 */
import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import {
  getShopEntitlements,
  requireCapability,
} from "../billing/entitlements.server";
import {
  getLevelSave,
  LEVEL_SAVES_SHOWN,
  listLevelSaves,
  type LevelSave,
} from "../lib/replenishment/level-history.server";
import type { VariantRuleValues } from "../lib/replenishment/rules.server";
import { formatInstant } from "../lib/replenishment/worksheet/describe";
import { readShopReportingProfile } from "../tenant/bootstrap.server";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";

const FIELDS: ReadonlyArray<{
  key: keyof VariantRuleValues;
  label: string;
  unit: string;
}> = [
  { key: "minimumQuantity", label: "Minimum", unit: "" },
  { key: "shelfLimitQuantity", label: "Shelf limit", unit: "" },
  { key: "reorderPointQuantity", label: "Reorder point", unit: "" },
  { key: "safetyStockQuantity", label: "Safety stock", unit: "" },
  { key: "leadTimeDays", label: "Lead time", unit: " days" },
];

function level(value: number | null, unit: string): string {
  return value === null ? "none" : `${value.toLocaleString("en-US")}${unit}`;
}

/** "4", or "none → 6" when the save changed it. */
function cell(
  before: number | null,
  after: number | null,
  unit: string,
): string {
  if (before === after) return before === null ? "—" : level(before, unit);
  return `${level(before, unit)} → ${level(after, unit)}`;
}

function describeSave(save: LevelSave, timeZone: string) {
  return {
    batchId: save.batchId,
    savedAt: formatInstant(save.savedAt, timeZone),
    stock:
      save.scopeKey === "SHOP"
        ? "All locations"
        : (save.scopeName ?? "A location no longer synced"),
    variants: save.variants,
  };
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, tenant, db } = await requireAdminTenant({ request });
  requireCapability(
    await getShopEntitlements({ admin, db }),
    "core.replenishment",
  );
  const search = new URL(request.url).searchParams;
  const profile = await readShopReportingProfile(tenant);
  const timeZone = profile.ianaTimezone ?? "UTC";

  const batchId = search.get("save");
  if (batchId) {
    const page = Number.parseInt(search.get("page") ?? "1", 10);
    const found = await getLevelSave(
      db,
      batchId,
      Number.isSafeInteger(page) ? page : 1,
    );
    if (!found) throw new Response("Not found", { status: 404 });
    const current = Math.min(
      Math.max(1, Number.isSafeInteger(page) ? page : 1),
      found.pages,
    );
    return {
      kind: "save" as const,
      save: describeSave(found.save, timeZone),
      page: current,
      pages: found.pages,
      rows: found.changes.map((change) => ({
        variantGid: change.variantGid,
        name: change.name ?? "Variant no longer in your catalog",
        sku: change.sku ?? "",
        cells: FIELDS.map((field) =>
          cell(change.before[field.key], change.after[field.key], field.unit),
        ),
      })),
    };
  }

  const saves = await listLevelSaves(db);
  return {
    kind: "list" as const,
    shown: LEVEL_SAVES_SHOWN,
    saves: saves.map((save) => describeSave(save, timeZone)),
  };
};

export default function LevelHistory() {
  const data = useLoaderData<typeof loader>();

  if (data.kind === "save") {
    const { save, page, pages, rows } = data;
    const pageHref = (to: number) =>
      `/app/replenishment/level-history?save=${encodeURIComponent(save.batchId)}&page=${to}`;
    return (
      <s-page heading={`Levels set ${save.savedAt}`}>
        <s-link
          slot="breadcrumb-actions"
          href="/app/replenishment/level-history"
        >
          Level history
        </s-link>
        <s-section>
          <s-stack direction="block" gap="base">
            <s-paragraph>
              {save.stock}. {save.variants.toLocaleString("en-US")}{" "}
              {save.variants === 1 ? "variant" : "variants"} changed. Each cell
              shows the level before the save and the level it set; a cell
              without an arrow was not changed.
            </s-paragraph>
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">Product</s-table-header>
                <s-table-header>SKU</s-table-header>
                {FIELDS.map((field) => (
                  <s-table-header key={field.key}>{field.label}</s-table-header>
                ))}
              </s-table-header-row>
              <s-table-body>
                {rows.map((row) => (
                  <s-table-row key={row.variantGid}>
                    <s-table-cell>{row.name}</s-table-cell>
                    <s-table-cell>{row.sku}</s-table-cell>
                    {row.cells.map((text, index) => (
                      <s-table-cell key={FIELDS[index]!.key}>
                        {text}
                      </s-table-cell>
                    ))}
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
            {pages > 1 ? (
              <s-stack direction="inline" gap="base" alignItems="center">
                {page > 1 ? (
                  <s-link href={pageHref(page - 1)}>Previous</s-link>
                ) : null}
                <s-text color="subdued">
                  Page {page} of {pages}
                </s-text>
                {page < pages ? (
                  <s-link href={pageHref(page + 1)}>Next</s-link>
                ) : null}
              </s-stack>
            ) : null}
          </s-stack>
        </s-section>
      </s-page>
    );
  }

  return (
    <s-page heading="Level history">
      <s-link slot="breadcrumb-actions" href="/app/replenishment">
        Replenishment
      </s-link>
      <s-section>
        {data.saves.length === 0 ? (
          <s-paragraph>
            No levels have been set from a worksheet yet. When you use &quot;Set
            levels&quot; on a worksheet, each save is listed here with the
            levels it replaced.
          </s-paragraph>
        ) : (
          <s-stack direction="block" gap="base">
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">Saved</s-table-header>
                <s-table-header>Stock</s-table-header>
                <s-table-header format="numeric">
                  Variants changed
                </s-table-header>
              </s-table-header-row>
              <s-table-body>
                {data.saves.map((save) => (
                  <s-table-row key={save.batchId}>
                    <s-table-cell>
                      <s-link
                        href={`/app/replenishment/level-history?save=${encodeURIComponent(save.batchId)}`}
                      >
                        {save.savedAt}
                      </s-link>
                    </s-table-cell>
                    <s-table-cell>{save.stock}</s-table-cell>
                    <s-table-cell>
                      {save.variants.toLocaleString("en-US")}
                    </s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
            <s-text color="subdued">
              The {data.shown} most recent saves are shown. Levels changed one
              product at a time from a worksheet row are not listed here.
            </s-text>
          </s-stack>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
