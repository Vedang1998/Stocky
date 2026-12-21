/**
 * Takes over what a Stocky data export holds that ProPo keeps: suppliers,
 * the products each supplier sells with its terms, planning levels, and
 * each variant's average cost as its starting average.
 *
 * Running it again is safe. A supplier whose name matches one already in
 * ProPo (any case, active or archived) is reused and its details are left as
 * they are; only products it does not sell yet are added, without changing
 * the terms of those it already has. Levels are set to Stocky's values and
 * are recorded in the level history like any other bulk save. An average
 * cost is taken only by a variant with no average in ProPo yet. Products and
 * locations that are not in the synced Shopify catalog are counted and left
 * out. Nothing is written to Shopify.
 */
import type { Supplier } from "@prisma/client";
import type { TenantDb } from "../../tenant/tenant-db.server";
import { likeLiteral } from "../../lib/like-literal";
import { FormReader } from "../../lib/purchasing/form-input";
import {
  applyRuleChanges,
  MAX_BULK_RULE_VARIANTS,
  type VariantRuleValues,
} from "../../lib/replenishment/rules.server";
import { SHOP_SCOPE } from "../../lib/replenishment/scope";
import type { PurchasingActor } from "../purchasing/actor.server";
import { setOpeningAverages, variantsWithAverage } from "../purchasing/average-cost.server";
import { recordPurchasingEvent } from "../purchasing/events.server";
import {
  parseSupplierProfileForm,
  type SupplierProfileInput,
} from "../purchasing/suppliers.server";
import type {
  StockyExport,
  StockyProblem,
  StockySupplier,
  StockySupplierProduct,
} from "./stocky-export.server";

const LOOKUP_CHUNK = 500;
const INSERT_CHUNK = 1000;
// A supplier can sell tens of thousands of products, all added in one
// transaction; Prisma's 5 s default is too short for that.
const SUPPLIER_TRANSACTION = { timeout: 60_000, maxWait: 10_000 };
const NAME_CHUNK = 100;
const SUPPLIERS_FILE = "suppliers.csv";
/** Averages set per transaction; each one locks its variant's row. */
const AVERAGE_CHUNK = 100;
const AVERAGE_TRANSACTION = { timeout: 30_000, maxWait: 10_000 };

export type StockyImportCounts = {
  suppliers: { created: number; reused: number; archived: number };
  supplierProducts: { added: number; alreadyLinked: number; notInCatalog: number };
  levels: {
    /** Distinct catalog variants with Stocky levels. */
    variants: number;
    /** Of the level rows for those variants: store-wide ones, and per-location ones. */
    storeWide: number;
    atLocations: number;
    notInCatalog: number;
    /** After an import: every level already had Stocky's values, so nothing changed. */
    alreadySet: boolean;
  };
  averageCosts: { set: number; alreadySet: number; notInCatalog: number };
  problems: StockyProblem[];
};

type SupplierPlan = {
  source: StockySupplier;
  /** The ProPo supplier reused, or null when one is created. */
  existing: { id: string; name: string } | null;
  profile: SupplierProfileInput | null;
  products: StockySupplierProduct[];
};

function lowerName(name: string): string {
  return name.toLowerCase();
}

async function findSuppliersByName(
  db: TenantDb,
  names: readonly string[],
): Promise<Map<string, { id: string; name: string }>> {
  const found = new Map<string, { id: string; name: string; active: boolean }>();
  const unique = [...new Set(names.map(lowerName))];
  for (let i = 0; i < unique.length; i += NAME_CHUNK) {
    const rows: Array<Pick<Supplier, "id" | "name" | "status">> = await db.supplier.findMany({
      where: {
        OR: unique.slice(i, i + NAME_CHUNK).map((name) => ({
          name: { equals: likeLiteral(name), mode: "insensitive" as const },
        })),
      },
      select: { id: true, name: true, status: true },
      orderBy: { createdAt: "asc" },
    });
    for (const row of rows) {
      const key = lowerName(row.name);
      const active = row.status === "ACTIVE";
      const current = found.get(key);
      // An active supplier wins over an archived one of the same name.
      if (!current || (active && !current.active)) {
        found.set(key, { id: row.id, name: row.name, active });
      }
    }
  }
  return new Map([...found].map(([key, { id, name }]) => [key, { id, name }]));
}

async function catalogVariants(db: TenantDb, gids: Iterable<string>): Promise<Set<string>> {
  const all = [...new Set(gids)];
  const live = new Set<string>();
  for (let i = 0; i < all.length; i += LOOKUP_CHUNK) {
    const rows: Array<{ shopifyGid: string }> = await db.shopifyVariantFact.findMany({
      where: { shopifyGid: { in: all.slice(i, i + LOOKUP_CHUNK) }, existenceState: "LIVE" },
      select: { shopifyGid: true },
    });
    for (const row of rows) live.add(row.shopifyGid);
  }
  return live;
}

const PROFILE_FIELDS: Array<[keyof SupplierProfileInput, (s: StockySupplier) => string | null]> = [
  ["contactName", (s) => s.contactName],
  ["contactEmail", (s) => s.contactEmail],
  ["contactPhone", (s) => s.phone],
  ["website", (s) => s.website],
  ["addressLine1", (s) => s.addressLine1],
  ["addressLine2", (s) => s.addressLine2],
  ["city", (s) => s.city],
  ["region", (s) => s.region],
  ["postalCode", (s) => s.postalCode],
  ["paymentTerms", (s) => s.paymentTerms],
  ["accountNumber", (s) => s.accountNumber],
  ["defaultRestockDays", (s) => (s.orderForDays === null ? null : String(s.orderForDays))],
];

/**
 * The supplier's details through the same checks as the supplier form. A
 * value the form would refuse is left out and reported; the supplier is
 * still created with the rest. A country Stocky gives as a name rather than
 * a two-letter code is kept in the notes.
 */
function supplierProfile(
  source: StockySupplier,
  shopCurrency: string,
  problems: StockyProblem[],
): SupplierProfileInput | null {
  const form = new FormData();
  form.set("name", source.name);
  form.set("currency", source.currency ?? shopCurrency);
  for (const [field, value] of PROFILE_FIELDS) {
    const text = value(source);
    if (text !== null) form.set(field, text);
  }
  const notes = [source.notes];
  if (source.country !== null) {
    if (/^[A-Za-z]{2}$/.test(source.country)) form.set("countryCode", source.country.toUpperCase());
    else notes.push(`Country: ${source.country}`);
  }
  const noteText = notes.filter((note) => note !== null).join("\n\n");
  if (noteText) form.set("vendorNotes", noteText);

  let reader = new FormReader(form);
  let profile = parseSupplierProfileForm(reader);
  if (!profile && !("name" in reader.errors)) {
    for (const [field, message] of Object.entries(reader.errors)) {
      problems.push({
        file: SUPPLIERS_FILE,
        line: source.line,
        message: `${source.name}: ${message} It was left out.`,
      });
      if (field === "currency") form.set("currency", shopCurrency);
      else form.delete(field);
    }
    reader = new FormReader(form);
    profile = parseSupplierProfileForm(reader);
  }
  if (!profile) {
    problems.push({
      file: SUPPLIERS_FILE,
      line: source.line,
      message: `${source.name}: ${Object.values(reader.errors).join(" ")} The supplier was skipped.`,
    });
  }
  return profile;
}

type Plan = {
  suppliers: SupplierPlan[];
  live: Set<string>;
  problems: StockyProblem[];
};

async function plan(db: TenantDb, data: StockyExport, shopCurrency: string): Promise<Plan> {
  const problems = [...data.problems];
  const existing = await findSuppliersByName(db, data.suppliers.map((s) => s.name));
  const productsOf = new Map<string, StockySupplierProduct[]>();
  for (const product of data.supplierProducts) {
    const list = productsOf.get(product.supplierStockyId) ?? [];
    list.push(product);
    productsOf.set(product.supplierStockyId, list);
  }
  const suppliers: SupplierPlan[] = [];
  for (const source of data.suppliers) {
    const match = existing.get(lowerName(source.name)) ?? null;
    const profile = match ? null : supplierProfile(source, shopCurrency, problems);
    if (!match && !profile) continue;
    suppliers.push({ source, existing: match, profile, products: productsOf.get(source.stockyId) ?? [] });
  }
  const live = await catalogVariants(db, [
    ...data.supplierProducts.map((product) => product.variantGid),
    ...data.variantLevels.map((level) => level.variantGid),
    ...data.locationLevels.map((level) => level.variantGid),
    ...data.averageCosts.map((average) => average.variantGid),
  ]);
  return { suppliers, live, problems };
}

function levelGroups(data: StockyExport): Map<string, { scopeKey: string; changes: Partial<VariantRuleValues>; variantGids: string[] }> {
  const groups = new Map<string, { scopeKey: string; changes: Partial<VariantRuleValues>; variantGids: string[] }>();
  const add = (scopeKey: string, variantGid: string, changes: Partial<VariantRuleValues>) => {
    const key = JSON.stringify([scopeKey, Object.entries(changes).sort()]);
    const group = groups.get(key) ?? { scopeKey, changes, variantGids: [] };
    group.variantGids.push(variantGid);
    groups.set(key, group);
  };
  for (const level of data.variantLevels) add(SHOP_SCOPE, level.variantGid, level.changes);
  for (const level of data.locationLevels) add(level.locationGid, level.variantGid, level.changes);
  return groups;
}

function uniqueProducts(products: readonly StockySupplierProduct[], live: Set<string>) {
  const byVariant = new Map<string, StockySupplierProduct>();
  for (const product of products) {
    if (live.has(product.variantGid)) byVariant.set(product.variantGid, product);
  }
  return [...byVariant.values()];
}

/** What an import of this export would do, without changing anything. */
export async function previewStockyImport(
  db: TenantDb,
  data: StockyExport,
  shopCurrency: string,
): Promise<StockyImportCounts> {
  const { suppliers, live, problems } = await plan(db, data, shopCurrency);
  const counts = emptyCounts(problems);
  const reusedIds = suppliers.flatMap((s) => (s.existing ? [s.existing.id] : []));
  const linked = new Set<string>();
  for (let i = 0; i < reusedIds.length; i += LOOKUP_CHUNK) {
    const rows: Array<{ supplierId: string; shopifyVariantId: string }> =
      await db.supplierSkuMapping.findMany({
        where: { supplierId: { in: reusedIds.slice(i, i + LOOKUP_CHUNK) } },
        select: { supplierId: true, shopifyVariantId: true },
      });
    for (const row of rows) linked.add(`${row.supplierId} ${row.shopifyVariantId}`);
  }
  const seen = new Set<string>();
  for (const supplier of suppliers) {
    countSupplier(counts, supplier, seen);
    counts.supplierProducts.notInCatalog += supplier.products.filter((p) => !live.has(p.variantGid)).length;
    for (const product of uniqueProducts(supplier.products, live)) {
      if (supplier.existing && linked.has(`${supplier.existing.id} ${product.variantGid}`)) {
        counts.supplierProducts.alreadyLinked++;
      } else {
        counts.supplierProducts.added++;
      }
    }
  }
  countLevels(counts, data, live);
  const averages = liveAverages(data, live, counts);
  for (let i = 0; i < averages.length; i += LOOKUP_CHUNK) {
    const chunk = averages.slice(i, i + LOOKUP_CHUNK).map((average) => average.variantGid);
    const alreadySet = (await variantsWithAverage(db, chunk, shopCurrency)).size;
    counts.averageCosts.alreadySet += alreadySet;
    counts.averageCosts.set += chunk.length - alreadySet;
  }
  return counts;
}

/** The level rows that will be set, by catalog variant and by scope. */
function countLevels(counts: StockyImportCounts, data: StockyExport, live: Set<string>): void {
  const variants = new Set<string>();
  for (const group of levelGroups(data).values()) {
    for (const gid of group.variantGids) {
      if (!live.has(gid)) {
        counts.levels.notInCatalog++;
        continue;
      }
      variants.add(gid);
      if (group.scopeKey === SHOP_SCOPE) counts.levels.storeWide++;
      else counts.levels.atLocations++;
    }
  }
  counts.levels.variants = variants.size;
}

/** The average costs of catalog variants, one per variant; counts the rest. */
function liveAverages(data: StockyExport, live: Set<string>, counts: StockyImportCounts) {
  const byVariant = new Map<string, StockyExport["averageCosts"][number]>();
  for (const average of data.averageCosts) {
    if (live.has(average.variantGid)) byVariant.set(average.variantGid, average);
    else counts.averageCosts.notInCatalog++;
  }
  return [...byVariant.values()];
}

function emptyCounts(problems: StockyProblem[]): StockyImportCounts {
  return {
    suppliers: { created: 0, reused: 0, archived: 0 },
    supplierProducts: { added: 0, alreadyLinked: 0, notInCatalog: 0 },
    levels: { variants: 0, storeWide: 0, atLocations: 0, notInCatalog: 0, alreadySet: false },
    averageCosts: { set: 0, alreadySet: 0, notInCatalog: 0 },
    problems,
  };
}

function countSupplier(counts: StockyImportCounts, supplier: SupplierPlan, seen: Set<string>): void {
  const key = lowerName(supplier.source.name);
  if (seen.has(key)) return;
  seen.add(key);
  if (supplier.existing) counts.suppliers.reused++;
  else {
    counts.suppliers.created++;
    if (supplier.source.hidden) counts.suppliers.archived++;
  }
}

/** Imports the export. See the file comment for what is and is not changed. */
export async function applyStockyImport(
  db: TenantDb,
  actor: PurchasingActor,
  data: StockyExport,
  shopCurrency: string,
): Promise<StockyImportCounts> {
  const { suppliers, live, problems } = await plan(db, data, shopCurrency);
  const counts = emptyCounts(problems);
  const seen = new Set<string>();
  // Two Stocky suppliers with one name become one ProPo supplier.
  const createdByName = new Map<string, string>();

  for (const supplier of suppliers) {
    counts.supplierProducts.notInCatalog += supplier.products.filter((p) => !live.has(p.variantGid)).length;
    const products = uniqueProducts(supplier.products, live);
    const key = lowerName(supplier.source.name);
    const reuseId = supplier.existing?.id ?? createdByName.get(key) ?? null;
    countSupplier(counts, supplier, seen);

    const result = await db.$transaction(async (tx) => {
      let supplierId = reuseId;
      if (supplierId === null) {
        const archived = supplier.source.hidden;
        const created: Supplier = await tx.supplier.create({
          data: {
            ...supplier.profile!,
            ...(archived ? { status: "ARCHIVED" as const, archivedAt: new Date() } : {}),
          },
        });
        supplierId = created.id;
      }
      let added = 0;
      for (let i = 0; i < products.length; i += INSERT_CHUNK) {
        const created: { count: number } = await tx.supplierSkuMapping.createMany({
          data: products.slice(i, i + INSERT_CHUNK).map((product) => ({
            supplierId: supplierId!,
            shopifyVariantId: product.variantGid,
            vendorSku: product.supplierCode,
            supplierCost: product.cost,
            moq: product.moq ?? 1,
            packSize: product.packSize ?? 1,
          })),
          // Products the supplier already sells keep the terms they have.
          skipDuplicates: true,
        });
        added += created.count;
      }
      if (reuseId === null) {
        await recordPurchasingEvent(tx, {
          subjectType: "SUPPLIER",
          subjectId: supplierId,
          action: "supplier.imported",
          actor,
          details: { name: supplier.source.name, source: "stocky", products: added },
        });
      } else if (added > 0) {
        await recordPurchasingEvent(tx, {
          subjectType: "SUPPLIER",
          subjectId: supplierId,
          action: "supplier.products_added",
          actor,
          details: { count: added, source: "stocky" },
        });
      }
      return { supplierId, added };
    }, SUPPLIER_TRANSACTION);
    if (reuseId === null) createdByName.set(key, result.supplierId);
    counts.supplierProducts.added += result.added;
    counts.supplierProducts.alreadyLinked += products.length - result.added;
  }

  countLevels(counts, data, live);
  let levelsChanged = false;
  for (const group of levelGroups(data).values()) {
    for (let i = 0; i < group.variantGids.length; i += MAX_BULK_RULE_VARIANTS) {
      const outcome = await applyRuleChanges(db, {
        variantGids: group.variantGids.slice(i, i + MAX_BULK_RULE_VARIANTS),
        scopeKey: group.scopeKey,
        changes: group.changes,
        byUserId: actor.id,
      });
      if (outcome.batchId !== null) levelsChanged = true;
      if (outcome.missed > 0) {
        problems.push({
          file: "levels",
          line: 0,
          message: `${outcome.missed} variants were changed by someone else at the same moment and were not updated. Import the file again to set them.`,
        });
      }
    }
  }

  const averages = liveAverages(data, live, counts);
  for (let i = 0; i < averages.length; i += AVERAGE_CHUNK) {
    const outcome = await db.$transaction(
      (tx) =>
        setOpeningAverages(tx, {
          costs: averages.slice(i, i + AVERAGE_CHUNK),
          currencyCode: shopCurrency,
          source: "stocky_import",
          actor,
        }),
      AVERAGE_TRANSACTION,
    );
    counts.averageCosts.set += outcome.set;
    counts.averageCosts.alreadySet += outcome.kept;
  }
  counts.levels.alreadySet = counts.levels.variants > 0 && !levelsChanged;
  return counts;
}
