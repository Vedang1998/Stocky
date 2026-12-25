/**
 * Takes over what a Stocky data export holds that ProPo keeps: suppliers,
 * the products each supplier sells with its terms, planning levels, purchase
 * orders, and each variant's average cost as its starting average.
 *
 * Running it again is safe. A supplier whose name matches one already in
 * ProPo (any case, active or archived) is reused and its details are left as
 * they are, and so is one an earlier import made that has been renamed since;
 * only products it does not sell yet are added, without changing
 * the terms of those it already has. Levels are set to Stocky's values and
 * are recorded in the level history like any other bulk save, so a level
 * changed in ProPo since the last import is set back to Stocky's value.
 * Products and locations that are not in the synced Shopify catalog are
 * counted and left out. A supplier's product costs are kept only when they
 * are in the currency the supplier has in ProPo. Purchase orders are imported
 * as stocky-purchase-orders.server.ts describes; an order made out to a vendor
 * goes to the supplier of that name, created when there is none. An average
 * cost is taken only by a variant with no average in ProPo yet. Nothing is
 * written to Shopify.
 */
import type { Prisma, Supplier } from "@prisma/client";
import type { TenantDb } from "../../tenant/tenant-db.server";
import { likeLiteral } from "../../lib/like-literal";
import { FormReader } from "../../lib/purchasing/form-input";
import {
  applyRuleChanges,
  MAX_BULK_RULE_VARIANTS,
  ReplenishmentRuleError,
  type RuleChangeOutcome,
  type VariantRuleValues,
} from "../../lib/replenishment/rules.server";
import { numericIdFromGid } from "../../lib/shopify-gid";
import { SHOP_SCOPE } from "../../lib/replenishment/scope";
import type { PurchasingActor } from "../purchasing/actor.server";
import { setOpeningAverages, variantsWithAverage } from "../purchasing/average-cost.server";
import { isUniqueViolation } from "../purchasing/errors";
import { recordPurchasingEvent } from "../purchasing/events.server";
import {
  parseSupplierProfileForm,
  type SupplierProfileInput,
} from "../purchasing/suppliers.server";
import type {
  StockyExport,
  StockyProblem,
  StockyPurchaseOrder,
  StockySupplier,
  StockySupplierProduct,
} from "./stocky-export.server";
import {
  applyStockyPurchaseOrders,
  previewStockyPurchaseOrders,
  SUPPLIER_SKIPPED,
  type PurchaseOrderSuppliers,
  type StockyPurchaseOrderCounts,
} from "./stocky-purchase-orders.server";

const LOOKUP_CHUNK = 500;
const INSERT_CHUNK = 1000;
// A supplier can sell tens of thousands of products, all added in one
// transaction; Prisma's 5 s default is too short for that.
const SUPPLIER_TRANSACTION = { timeout: 60_000, maxWait: 10_000 };
const NAME_CHUNK = 100;
const SUPPLIERS_FILE = "suppliers.csv";
const LOCATION_LEVELS_FILE = "min_max_available.csv";
/** Averages set per transaction, which holds their rows until it ends. */
const AVERAGE_CHUNK = 500;
const AVERAGE_TRANSACTION = { timeout: 30_000, maxWait: 10_000 };

export type StockyImportCounts = {
  /** fromVendors: created for purchase orders Stocky made out to a vendor. */
  suppliers: { created: number; reused: number; archived: number; fromVendors: number };
  supplierProducts: { added: number; alreadyLinked: number; notInCatalog: number };
  levels: {
    /** Distinct catalog variants with Stocky levels. */
    variants: number;
    /** Of the level rows for those variants: store-wide ones, and per-location ones. */
    storeWide: number;
    atLocations: number;
    notInCatalog: number;
    /** Per-location level rows for locations that are not in the synced locations. */
    notInLocations: number;
    /** After an import: every level already had Stocky's values, so nothing changed. */
    alreadySet: boolean;
  };
  purchaseOrders: StockyPurchaseOrderCounts;
  averageCosts: { set: number; alreadySet: number; notInCatalog: number };
  problems: StockyProblem[];
};

const SUPPLIER_IMPORTED = "supplier.imported";

type FoundSupplier = { id: string; name: string; currency: string };

type SupplierPlan = {
  source: StockySupplier;
  /** The ProPo supplier reused, or null when one is created. */
  existing: FoundSupplier | null;
  profile: SupplierProfileInput | null;
  products: StockySupplierProduct[];
  /** Stocky's costs are in another currency than the supplier's in ProPo. */
  dropCosts: boolean;
};

function lowerName(name: string): string {
  return name.toLowerCase();
}

async function findSuppliersByName(
  db: TenantDb,
  names: readonly string[],
): Promise<Map<string, FoundSupplier>> {
  const found = new Map<string, FoundSupplier & { active: boolean }>();
  const unique = [...new Set(names.map(lowerName))];
  for (let i = 0; i < unique.length; i += NAME_CHUNK) {
    const rows: Array<Pick<Supplier, "id" | "name" | "status" | "currency">> = await db.supplier.findMany({
      where: {
        OR: unique.slice(i, i + NAME_CHUNK).map((name) => ({
          name: { equals: likeLiteral(name), mode: "insensitive" as const },
        })),
      },
      select: { id: true, name: true, status: true, currency: true },
      orderBy: { createdAt: "asc" },
    });
    for (const row of rows) {
      const key = lowerName(row.name);
      const active = row.status === "ACTIVE";
      const current = found.get(key);
      // An active supplier wins over an archived one of the same name.
      if (!current || (active && !current.active)) {
        found.set(key, { id: row.id, name: row.name, currency: row.currency, active });
      }
    }
  }
  const suppliers = new Map<string, FoundSupplier>(
    [...found].map(([key, { id, name, currency }]) => [key, { id, name, currency }]),
  );
  const missing = new Set(unique.filter((name) => !suppliers.has(name)));
  for (const [key, supplier] of await renamedSinceImport(db, missing)) suppliers.set(key, supplier);
  return suppliers;
}

/**
 * Suppliers an earlier import created under one of these names and that have
 * another name in ProPo now, so that importing again does not add them twice.
 */
async function renamedSinceImport(
  db: TenantDb,
  names: ReadonlySet<string>,
): Promise<Map<string, FoundSupplier>> {
  if (names.size === 0) return new Map();
  const imported: Array<{ subjectId: string; details: Prisma.JsonValue }> =
    await db.purchasingEvent.findMany({
      where: { subjectType: "SUPPLIER", action: SUPPLIER_IMPORTED },
      select: { subjectId: true, details: true },
      orderBy: { createdAt: "asc" },
    });
  const importedAs = new Map<string, string>();
  for (const { subjectId, details } of imported) {
    const name = (details as { name?: unknown } | null)?.name;
    if (typeof name === "string" && names.has(lowerName(name))) importedAs.set(subjectId, lowerName(name));
  }
  const ids = [...importedAs.keys()];
  const byId = new Map<string, FoundSupplier>();
  for (let i = 0; i < ids.length; i += LOOKUP_CHUNK) {
    const rows: FoundSupplier[] = await db.supplier.findMany({
      where: { id: { in: ids.slice(i, i + LOOKUP_CHUNK) } },
      select: { id: true, name: true, currency: true },
    });
    for (const row of rows) byId.set(row.id, row);
  }
  // The newest one of a name counts among those still here. A supplier deleted
  // since then is not found, and is added again.
  return new Map(
    [...importedAs].flatMap(([id, name]) => (byId.has(id) ? [[name, byId.get(id)!]] : [])),
  );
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

async function syncedLocations(db: TenantDb, gids: Iterable<string>): Promise<Set<string>> {
  const all = [...new Set(gids)];
  if (all.length === 0) return new Set();
  // The same test applyRuleChanges makes before it sets a level at a location.
  const rows: Array<{ shopifyGid: string }> = await db.shopifyLocationFact.findMany({
    where: { shopifyGid: { in: all }, existenceState: "LIVE" },
    select: { shopifyGid: true },
  });
  return new Set(rows.map((row) => row.shopifyGid));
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

/** What becomes of each Stocky supplier; one ProPo cannot take is reported and left out. */
async function planSuppliers(
  db: TenantDb,
  data: StockyExport,
  shopCurrency: string,
  problems: StockyProblem[],
): Promise<SupplierPlan[]> {
  const existing = await findSuppliersByName(db, data.suppliers.map((s) => s.name));
  const productsOf = new Map<string, StockySupplierProduct[]>();
  for (const product of data.supplierProducts) {
    const list = productsOf.get(product.supplierStockyId) ?? [];
    list.push(product);
    productsOf.set(product.supplierStockyId, list);
  }
  const suppliers: SupplierPlan[] = [];
  // Two Stocky suppliers with one name become one ProPo supplier, in the
  // currency of the first.
  const currencyByName = new Map<string, string>();
  for (const source of data.suppliers) {
    const key = lowerName(source.name);
    const match = existing.get(key) ?? null;
    if (currencyByName.has(key)) {
      problems.push({
        file: SUPPLIERS_FILE,
        line: source.line,
        message: `${source.name}: Stocky has more than one supplier with this name. They become one supplier in ProPo, and the contact details on this line are not used.`,
      });
    } else if (match && lowerName(match.name) !== key) {
      problems.push({
        file: SUPPLIERS_FILE,
        line: source.line,
        message: `${source.name} is called ${match.name} in ProPo now, so its products and purchase orders go there.`,
      });
    }
    const profile = match || currencyByName.has(key) ? null : supplierProfile(source, shopCurrency, problems);
    const currency = match?.currency ?? currencyByName.get(key) ?? profile?.currency;
    if (currency === undefined) continue;
    currencyByName.set(key, currency);
    const products = productsOf.get(source.stockyId) ?? [];
    const costCurrency = source.currency ?? shopCurrency;
    const dropCosts = currency !== costCurrency && products.some((product) => product.cost !== null);
    if (dropCosts) {
      problems.push({
        file: SUPPLIERS_FILE,
        line: source.line,
        message: `${source.name}: Stocky lists its costs in ${costCurrency}, but the supplier in ProPo uses ${currency}, so its product costs were left empty.`,
      });
    }
    suppliers.push({ source, existing: match, profile, products, dropCosts });
  }
  return suppliers;
}

type Plan = {
  suppliers: SupplierPlan[];
  live: Set<string>;
  locations: Set<string>;
  problems: StockyProblem[];
};

async function plan(db: TenantDb, data: StockyExport, shopCurrency: string): Promise<Plan> {
  const problems = [...data.problems];
  const suppliers = await planSuppliers(db, data, shopCurrency, problems);
  const live = await catalogVariants(db, [
    ...data.supplierProducts.map((product) => product.variantGid),
    ...data.variantLevels.map((level) => level.variantGid),
    ...data.locationLevels.map((level) => level.variantGid),
    ...data.averageCosts.map((average) => average.variantGid),
  ]);
  const locations = await syncedLocations(db, data.locationLevels.map((level) => level.locationGid));
  const leftOut = new Map<string, number>();
  for (const level of data.locationLevels) {
    if (!locations.has(level.locationGid)) {
      leftOut.set(level.locationGid, (leftOut.get(level.locationGid) ?? 0) + 1);
    }
  }
  for (const [gid, rows] of leftOut) {
    problems.push({
      file: LOCATION_LEVELS_FILE,
      line: 0,
      message: `Location ${numericIdFromGid(gid)} is not in your synced locations, so its ${rows.toLocaleString("en-US")} level ${rows === 1 ? "row was" : "rows were"} left out.`,
    });
  }
  return { suppliers, live, locations, problems };
}

type LevelGroup = { scopeKey: string; changes: Partial<VariantRuleValues>; variantGids: string[] };

/**
 * The levels to set, as few saves as it takes: each save sets the same
 * values for many variants, so variants are grouped either by all their
 * levels together or by each level and value on its own, whichever needs
 * fewer saves (R251-4). Levels that differ from variant to variant usually
 * repeat one level at a time. Rows of variants or locations that are not
 * synced are left out.
 */
function levelGroups(data: StockyExport, live: Set<string>, locations: Set<string>): LevelGroup[] {
  const rows: Array<{ scopeKey: string; variantGid: string; changes: Partial<VariantRuleValues> }> = [];
  for (const level of data.variantLevels) {
    if (live.has(level.variantGid)) rows.push({ scopeKey: SHOP_SCOPE, ...level });
  }
  for (const level of data.locationLevels) {
    if (live.has(level.variantGid) && locations.has(level.locationGid)) {
      rows.push({ scopeKey: level.locationGid, variantGid: level.variantGid, changes: level.changes });
    }
  }
  const group = (split: boolean): LevelGroup[] => {
    const groups = new Map<string, LevelGroup>();
    for (const { scopeKey, variantGid, changes } of rows) {
      const parts: Array<Partial<VariantRuleValues>> = split
        ? Object.entries(changes).map(([field, value]) => ({ [field]: value }))
        : [changes];
      for (const part of parts) {
        const key = JSON.stringify([scopeKey, Object.entries(part).sort()]);
        const entry: LevelGroup = groups.get(key) ?? { scopeKey, changes: part, variantGids: [] };
        entry.variantGids.push(variantGid);
        groups.set(key, entry);
      }
    }
    return [...groups.values()];
  };
  const together = group(false);
  const apart = group(true);
  return apart.length < together.length ? apart : together;
}

function uniqueProducts(supplier: SupplierPlan, live: Set<string>) {
  const byVariant = new Map<string, StockySupplierProduct>();
  for (const product of supplier.products) {
    if (live.has(product.variantGid)) {
      byVariant.set(product.variantGid, supplier.dropCosts ? { ...product, cost: null } : product);
    }
  }
  return [...byVariant.values()];
}

/** What an import of this export would do, without changing anything. */
export async function previewStockyImport(
  db: TenantDb,
  data: StockyExport,
  shopCurrency: string,
): Promise<StockyImportCounts> {
  const { suppliers, live, locations, problems } = await plan(db, data, shopCurrency);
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
    // Two Stocky suppliers with one name share their products.
    const owner = supplier.existing?.id ?? lowerName(supplier.source.name);
    for (const product of uniqueProducts(supplier, live)) {
      const link = `${owner} ${product.variantGid}`;
      if (linked.has(link)) counts.supplierProducts.alreadyLinked++;
      else counts.supplierProducts.added++;
      linked.add(link);
    }
  }
  countLevels(counts, data, live, locations);
  const planned = new Set(suppliers.map((s) => s.source.stockyId));
  const preview = await previewStockyPurchaseOrders(
    db,
    data.purchaseOrders,
    data.deletedPurchaseOrders,
    (stockyId) => planned.has(stockyId),
    problems,
  );
  counts.purchaseOrders = preview.counts;
  const { vendors, existing } = await vendorSuppliers(db, preview.orders, suppliers);
  counts.suppliers.fromVendors = new Set(
    vendors.map(lowerName).filter((name) => !existing.has(name)),
  ).size;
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
function countLevels(
  counts: StockyImportCounts,
  data: StockyExport,
  live: Set<string>,
  locations: Set<string>,
): void {
  const variants = new Set<string>();
  for (const level of data.variantLevels) {
    if (!live.has(level.variantGid)) {
      counts.levels.notInCatalog++;
      continue;
    }
    variants.add(level.variantGid);
    counts.levels.storeWide++;
  }
  for (const level of data.locationLevels) {
    if (!locations.has(level.locationGid)) counts.levels.notInLocations++;
    else if (!live.has(level.variantGid)) counts.levels.notInCatalog++;
    else {
      variants.add(level.variantGid);
      counts.levels.atLocations++;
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

/**
 * Vendors purchase orders are made out to that no supplier in the export is
 * named after, with the ProPo suppliers already named after them.
 */
async function vendorSuppliers(
  db: TenantDb,
  orders: readonly StockyPurchaseOrder[],
  suppliers: readonly SupplierPlan[],
) {
  const names = new Set(suppliers.map((s) => lowerName(s.source.name)));
  const vendors = [
    ...new Set(
      orders.flatMap((order) =>
        order.vendorName !== null && !names.has(lowerName(order.vendorName)) ? [order.vendorName] : [],
      ),
    ),
  ];
  return { vendors, existing: await findSuppliersByName(db, vendors) };
}

function emptyCounts(problems: StockyProblem[]): StockyImportCounts {
  return {
    suppliers: { created: 0, reused: 0, archived: 0, fromVendors: 0 },
    supplierProducts: { added: 0, alreadyLinked: 0, notInCatalog: 0 },
    levels: {
      variants: 0,
      storeWide: 0,
      atLocations: 0,
      notInCatalog: 0,
      notInLocations: 0,
      alreadySet: false,
    },
    purchaseOrders: {
      added: 0,
      alreadyImported: 0,
      open: 0,
      deleted: 0,
      left: 0,
      next: null,
      withoutRate: 0,
      relocated: 0,
      relocatedTo: null,
    },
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
  const { suppliers, live, locations, problems } = await plan(db, data, shopCurrency);
  const counts = emptyCounts(problems);
  const seen = new Set<string>();
  // Two Stocky suppliers with one name become one ProPo supplier.
  const createdByName = new Map<string, string>();
  const idByStockyId = new Map<string, string>();

  for (const supplier of suppliers) {
    counts.supplierProducts.notInCatalog += supplier.products.filter((p) => !live.has(p.variantGid)).length;
    const products = uniqueProducts(supplier, live);
    const key = lowerName(supplier.source.name);
    countSupplier(counts, supplier, seen);

    let reuseId = supplier.existing?.id ?? createdByName.get(key) ?? null;
    let result: { supplierId: string; added: number };
    try {
      result = await importSupplier(db, actor, supplier, products, reuseId);
    } catch (error) {
      // Another import created an active supplier of this name in the
      // meantime (the unique active name index refused ours): use it (R251-7).
      if (reuseId !== null || !isUniqueViolation(error)) throw error;
      const taken = (await findSuppliersByName(db, [supplier.source.name])).get(key);
      if (!taken) throw error;
      reuseId = taken.id;
      result = await importSupplier(db, actor, supplier, products, reuseId);
    }
    if (reuseId === null) createdByName.set(key, result.supplierId);
    idByStockyId.set(supplier.source.stockyId, result.supplierId);
    counts.supplierProducts.added += result.added;
    counts.supplierProducts.alreadyLinked += products.length - result.added;
  }

  countLevels(counts, data, live, locations);
  let levelsChanged = false;
  for (const group of levelGroups(data, live, locations)) {
    for (let i = 0; i < group.variantGids.length; i += MAX_BULK_RULE_VARIANTS) {
      let outcome: RuleChangeOutcome;
      try {
        outcome = await applyRuleChanges(db, {
          variantGids: group.variantGids.slice(i, i + MAX_BULK_RULE_VARIANTS),
          scopeKey: group.scopeKey,
          changes: group.changes,
          byUserId: actor.id,
        });
      } catch (error) {
        // The location was removed from Shopify after the export was checked.
        if (!(error instanceof ReplenishmentRuleError) || error.code !== "location_not_found") throw error;
        problems.push({
          file: LOCATION_LEVELS_FILE,
          line: 0,
          message: `Location ${numericIdFromGid(group.scopeKey)} is no longer in your synced locations, so some of its levels were left out.`,
        });
        break;
      }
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

  await importOrders(db, actor, data, shopCurrency, suppliers, idByStockyId, counts);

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

/**
 * Goes on with an import whose first part is done: adds the next purchase
 * orders and leaves everything else as it is, so that a level the merchant
 * changes meanwhile stays. What the file has wrong was reported by the first
 * part and is not repeated; orders whose supplier has gone since are.
 */
export async function continueStockyImport(
  db: TenantDb,
  actor: PurchasingActor,
  data: StockyExport,
  shopCurrency: string,
): Promise<StockyImportCounts> {
  const suppliers = await planSuppliers(db, data, shopCurrency, []);
  const counts = emptyCounts([]);
  const idByStockyId = new Map<string, string>();
  for (const { source, existing } of suppliers) {
    // Deleted since the first part: its orders are left for a new import.
    if (existing) idByStockyId.set(source.stockyId, existing.id);
  }
  const planned = new Set(suppliers.map(({ source }) => source.stockyId));
  await importOrders(
    db,
    actor,
    data,
    shopCurrency,
    suppliers.filter((supplier) => supplier.existing),
    idByStockyId,
    counts,
    (stockyId) => (planned.has(stockyId) ? SUPPLIER_DELETED : null),
  );
  return counts;
}

const SUPPLIER_DELETED =
  "its supplier was deleted in ProPo while the import ran. Import the file again to add both.";

/** The next purchase orders, and the suppliers of those made out to a vendor. */
async function importOrders(
  db: TenantDb,
  actor: PurchasingActor,
  data: StockyExport,
  shopCurrency: string,
  suppliers: readonly SupplierPlan[],
  idByStockyId: ReadonlyMap<string, string>,
  counts: StockyImportCounts,
  missing: PurchaseOrderSuppliers["missing"] = () => SUPPLIER_SKIPPED,
): Promise<void> {
  const stockyCurrency = new Map(data.suppliers.map((s) => [s.stockyId, s.currency]));
  const { existing: existingVendors } = await vendorSuppliers(db, data.purchaseOrders, suppliers);
  const idByName = new Map([
    ...[...existingVendors].map(([key, supplier]) => [key, supplier.id] as const),
    ...suppliers.map((s) => [lowerName(s.source.name), idByStockyId.get(s.source.stockyId)!] as const),
  ]);
  counts.purchaseOrders = await applyStockyPurchaseOrders(
    db,
    actor,
    data.purchaseOrders,
    data.deletedPurchaseOrders,
    {
      forSupplier: (stockyId) => idByStockyId.get(stockyId) ?? null,
      currencyOf: (stockyId) => stockyCurrency.get(stockyId) ?? null,
      forVendor: async (name) => {
        const key = lowerName(name);
        let id = idByName.get(key);
        if (id === undefined) {
          try {
            id = await createVendorSupplier(db, actor, name, shopCurrency);
            counts.suppliers.fromVendors++;
          } catch (error) {
            // Created by someone else in the meantime: use theirs (R251-7).
            if (!isUniqueViolation(error)) throw error;
            id = (await findSuppliersByName(db, [name])).get(key)?.id;
            if (id === undefined) throw error;
          }
        }
        idByName.set(key, id);
        return id;
      },
      missing,
    },
    shopCurrency,
    counts.problems,
  );
}

async function createVendorSupplier(
  db: TenantDb,
  actor: PurchasingActor,
  name: string,
  currency: string,
): Promise<string> {
  return db.$transaction(async (tx) => {
    const created: Supplier = await tx.supplier.create({ data: { name, currency } });
    await recordPurchasingEvent(tx, {
      subjectType: "SUPPLIER",
      subjectId: created.id,
      action: SUPPLIER_IMPORTED,
      actor,
      details: { name, source: "stocky", products: 0 },
    });
    return created.id;
  });
}

/** One supplier and the products it does not sell yet, in one transaction. */
function importSupplier(
  db: TenantDb,
  actor: PurchasingActor,
  supplier: SupplierPlan,
  products: readonly StockySupplierProduct[],
  reuseId: string | null,
): Promise<{ supplierId: string; added: number }> {
  return db.$transaction(async (tx) => {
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
        action: SUPPLIER_IMPORTED,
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
}
