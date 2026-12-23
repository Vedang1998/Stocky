import type { TenantAuthority } from "../../../tenant/authority.server";
import { createTenantDb } from "../../../tenant/tenant-db.server";
import { getControlPlanePrisma } from "../../../sync/control-plane-db.server";
import type { TenantDb } from "../../../tenant/tenant-db.server";
import {
  handOverParents,
  lockProjectionPage,
  queueNamedRows,
  settleLevels,
  settleVariants,
  takePendingLevels,
  takePendingVariants,
  type PendingLevelScope,
  type PendingVariantScope,
  type ProjectionLevelKey,
  type ProjectionParentKind,
} from "../../../lib/catalog-facts/apply/projection-queue";
import type { CanonicalApplyDb } from "../../../lib/catalog-facts";
import type { CanonicalFactIdentity } from "../../../lib/catalog-facts/apply/types";
import {
  projectInventoryLevelPage,
  projectVariantPage,
  type ProjectedPage,
} from "../../../lib/catalog-facts/compatibility-projection";
import type { CompatibilityProjectionFailure } from "../../../lib/catalog-facts/compatibility-projection/types";
import { retryOnWriteConflict } from "./write-conflict";

export const MIN_PRODUCT_REVIVAL_OBSERVATION_CYCLES = 2;
export const MAX_COMPATIBILITY_PROJECTION_ATTEMPTS = 3;

export function shouldRetryCompatibilityProjection(
  failureCode: string,
  completedObservationCycles: number,
): boolean {
  if (
    !Number.isSafeInteger(completedObservationCycles) ||
    completedObservationCycles < 0
  ) {
    throw new Error("projection_observation_cycle_count_invalid");
  }
  if (failureCode === "canonical_product_not_live") {
    return completedObservationCycles < MIN_PRODUCT_REVIVAL_OBSERVATION_CYCLES;
  }
  return true;
}

async function requireLiveProcessing(
  authority: TenantAuthority,
): Promise<void> {
  const shop = await getControlPlanePrisma().shop.findUnique({
    where: { id: authority.shopId },
    select: { myshopifyDomain: true, processingEnabled: true },
  });
  if (
    !shop?.processingEnabled ||
    shop.myshopifyDomain !== authority.myshopifyDomain
  ) {
    throw new Error("shop_processing_disabled");
  }
}

/** Rows copied per transaction. A batch size only: pages follow until none is left. */
const PROJECTION_PAGE_ROWS = 500;

/**
 * Parents handed over per transaction. A location is taken alone, because
 * every item stocked there hangs off it.
 */
const PARENTS_PER_HAND_OVER: Record<ProjectionParentKind, number> = {
  Product: 200,
  InventoryItem: 500,
  Location: 1,
};

const PROJECTION_TRANSACTION = { timeout: 120_000, maxWait: 10_000 } as const;

type ProjectionTally = {
  projected: number;
  failed: number;
  /** Why the first row that could not be projected was refused. */
  firstFailure: CompatibilityProjectionFailure | null;
};

function emptyTally(): ProjectionTally {
  return { projected: 0, failed: 0, firstFailure: null };
}

function count(tally: ProjectionTally, page: ProjectedPage<unknown>): void {
  tally.projected += page.projected.length;
  tally.failed += page.failed.length;
  tally.firstFailure ??= page.failed[0]?.failure ?? null;
}

async function inProjectionTransaction<T>(
  authority: TenantAuthority,
  work: (tx: TenantDb & CanonicalApplyDb) => Promise<T>,
): Promise<T> {
  const db = createTenantDb(authority);
  return retryOnWriteConflict(() =>
    db.$transaction(
      (tx) => work(tx as TenantDb & CanonicalApplyDb),
      PROJECTION_TRANSACTION,
    ),
  );
}

function isPast(deadline: number | undefined): boolean {
  return deadline !== undefined && Date.now() >= deadline;
}

/**
 * Each returns false when `deadline` came before the last pending row. It is
 * looked at after a page, so every call gets some way.
 */
async function drainVariants(input: {
  authority: TenantAuthority;
  scope: PendingVariantScope;
  now: Date;
  tally: ProjectionTally;
  deadline?: number;
}): Promise<boolean> {
  const { shopId } = input.authority;
  let afterGid = "";
  for (;;) {
    const page = await inProjectionTransaction(input.authority, async (tx) => {
      await lockProjectionPage(tx, shopId);
      const gids = await takePendingVariants(tx, {
        shopId,
        scope: input.scope,
        afterGid,
        limit: PROJECTION_PAGE_ROWS,
      });
      if (gids.length === 0) return null;
      const projected = await projectVariantPage(tx, gids, input.now);
      await settleVariants(tx, shopId, projected.projected, "HEALTHY");
      await settleVariants(
        tx,
        shopId,
        projected.failed.map(({ key }) => key),
        "DEGRADED",
      );
      return { projected, last: gids[gids.length - 1]! };
    });
    if (!page) return true;
    count(input.tally, page.projected);
    afterGid = page.last;
    if (isPast(input.deadline)) return false;
  }
}

async function drainLevels(input: {
  authority: TenantAuthority;
  scope: PendingLevelScope;
  now: Date;
  tally: ProjectionTally;
  deadline?: number;
}): Promise<boolean> {
  const { shopId } = input.authority;
  let after: ProjectionLevelKey = { inventoryItemGid: "", locationGid: "" };
  for (;;) {
    const page = await inProjectionTransaction(input.authority, async (tx) => {
      await lockProjectionPage(tx, shopId);
      const levels = await takePendingLevels(tx, {
        shopId,
        scope: input.scope,
        after,
        limit: PROJECTION_PAGE_ROWS,
      });
      if (levels.length === 0) return null;
      const projected = await projectInventoryLevelPage(tx, levels, input.now);
      await settleLevels(tx, shopId, projected.projected, "HEALTHY");
      await settleLevels(
        tx,
        shopId,
        projected.failed.map(({ key }) => key),
        "DEGRADED",
      );
      return { projected, last: levels[levels.length - 1]! };
    });
    if (!page) return true;
    count(input.tally, page.projected);
    after = page.last;
    if (isPast(input.deadline)) return false;
  }
}

function gidsOf(
  identities: readonly CanonicalFactIdentity[],
  kind: Exclude<CanonicalFactIdentity["resourceKind"], "InventoryLevel">,
): string[] {
  const gids = new Set<string>();
  for (const identity of identities) {
    if (identity.resourceKind === kind) gids.add(identity.shopifyGid);
  }
  return [...gids];
}

function levelsOf(
  identities: readonly CanonicalFactIdentity[],
): ProjectionLevelKey[] {
  const levels = new Map<string, ProjectionLevelKey>();
  for (const identity of identities) {
    if (identity.resourceKind !== "InventoryLevel") continue;
    const { inventoryItemGid, locationGid } = identity;
    levels.set(`${inventoryItemGid}\n${locationGid}`, {
      inventoryItemGid,
      locationGid,
    });
  }
  return [...levels.values()];
}

export type AppliedProjectionResult = {
  status: "SUCCEEDED" | "FAILED";
  retryable: boolean;
  projected: number;
  failed: number;
  failure?: CompatibilityProjectionFailure;
};

/**
 * Projects the facts just applied and every row that shows them, however many
 * there are. A row that cannot be projected becomes DEGRADED by itself.
 * Returns null when nothing shows these facts.
 */
export async function projectAppliedCanonicalFacts(input: {
  authority: TenantAuthority;
  canonicalIdentities: readonly CanonicalFactIdentity[];
  now?: Date;
}): Promise<AppliedProjectionResult | null> {
  await requireLiveProcessing(input.authority);
  const { authority, canonicalIdentities } = input;
  const products = gidsOf(canonicalIdentities, "Product");
  const variants = gidsOf(canonicalIdentities, "ProductVariant");
  const items = gidsOf(canonicalIdentities, "InventoryItem");
  const locations = gidsOf(canonicalIdentities, "Location");
  const levels = levelsOf(canonicalIdentities);

  if (variants.length > 0 || levels.length > 0) {
    await inProjectionTransaction(authority, (tx) =>
      queueNamedRows(tx, {
        shopId: authority.shopId,
        variantGids: variants,
        levels,
      }),
    );
  }
  for (const [kind, gids] of [
    ["Product", products],
    ["InventoryItem", items],
    ["Location", locations],
  ] as const) {
    if (gids.length === 0) continue;
    await inProjectionTransaction(authority, (tx) =>
      handOverParents(tx, {
        shopId: authority.shopId,
        kind,
        select: { gids },
      }),
    );
  }

  const tally = emptyTally();
  const shared = { authority, now: input.now ?? new Date(), tally };
  if (variants.length > 0) {
    await drainVariants({ ...shared, scope: { by: "gids", gids: variants } });
  }
  if (products.length > 0) {
    await drainVariants({
      ...shared,
      scope: { by: "products", gids: products },
    });
  }
  if (items.length > 0) {
    await drainVariants({ ...shared, scope: { by: "items", gids: items } });
    await drainLevels({ ...shared, scope: { by: "items", gids: items } });
  }
  if (locations.length > 0) {
    await drainLevels({
      ...shared,
      scope: { by: "locations", gids: locations },
    });
  }
  if (levels.length > 0) {
    await drainLevels({ ...shared, scope: { by: "levels", levels } });
  }

  if (tally.projected + tally.failed === 0) return null;
  return {
    status: tally.failed > 0 ? "FAILED" : "SUCCEEDED",
    retryable: tally.firstFailure?.retryable ?? false,
    projected: tally.projected,
    failed: tally.failed,
    ...(tally.firstFailure ? { failure: tally.firstFailure } : {}),
  };
}

/**
 * Projects everything the shop still has pending, in pages, until nothing is
 * left or `deadline` passes. The pending rows are the only record of what is
 * left, so the next call continues where this one stopped.
 *
 * `through: "variants"` stops before the inventory levels. A sync uses it
 * between its exports, because the inventory export queues every level again.
 */
export async function recoverPendingCompatibilityProjection(input: {
  authority: TenantAuthority;
  through?: "variants" | "levels";
  deadline?: number;
  now?: Date;
}): Promise<{
  handedOver: number;
  projected: number;
  failed: number;
  finished: boolean;
}> {
  await requireLiveProcessing(input.authority);
  const { authority, deadline } = input;
  const tally = emptyTally();
  let handedOver = 0;
  const outcome = (finished: boolean) => ({
    handedOver,
    projected: tally.projected,
    failed: tally.failed,
    finished,
  });

  for (const kind of ["Product", "InventoryItem", "Location"] as const) {
    for (;;) {
      const parents = await inProjectionTransaction(authority, (tx) =>
        handOverParents(tx, {
          shopId: authority.shopId,
          kind,
          select: { nextPending: PARENTS_PER_HAND_OVER[kind] },
        }),
      );
      if (parents === 0) break;
      handedOver += parents;
      if (isPast(deadline)) return outcome(false);
    }
  }

  const shared = {
    authority,
    now: input.now ?? new Date(),
    tally,
    deadline,
  };
  if (!(await drainVariants({ ...shared, scope: { by: "shop" } }))) {
    return outcome(false);
  }
  if (input.through === "variants") return outcome(true);
  return outcome(await drainLevels({ ...shared, scope: { by: "shop" } }));
}
