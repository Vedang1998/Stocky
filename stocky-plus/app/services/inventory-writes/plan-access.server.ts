import {
  planLimitRefusal,
  readPlanSnapshot,
  requireActivePlanSnapshot,
  snapshotAllowsChanges,
  snapshotHasEnded,
  type PlanReadAdmin,
} from "../../billing/entitlements.server";
import type { TenantDb } from "../../tenant/tenant-db.server";

export interface PlanAccess {
  /** The shop may create or change records. */
  planActive: boolean;
  /** Changes are refused because the stored plan's end has passed (R172-1). */
  planEnded: boolean;
  /**
   * Documents already in progress can be finished whatever the plan
   * (owner decision 2026-12-11, see `requirePlanFor`). Always true; it is
   * here so pages unlock their finishing steps from the same answer.
   */
  canFinish: true;
  /**
   * Why new work is refused although the plan is active: the shop is over its
   * plan's location or active variant limit (owner decision 4), or null.
   */
  overLimit: string | null;
}

/**
 * The two kinds of change a plan gate tells apart (owner decision
 * 2026-12-11, decision 5): `start` begins new work, `finish` completes a
 * document that is already in progress, such as receiving a transfer in
 * transit or returning what left on a cancelled one.
 */
export const PLAN_STEPS = ["start", "finish"] as const;
export type PlanStep = (typeof PLAN_STEPS)[number];

/**
 * The plan rule for one change. `start` needs an active plan, exactly as
 * `requireActivePlanSnapshot` (403 otherwise; with `admin`, a plan whose
 * recorded end has passed is read from Shopify again first). `finish` is
 * allowed without one, so a shop whose plan lapsed can still complete what
 * it began; the caller still checks that the document really is in
 * progress, and authentication and shop checks run before this as usual.
 * A finishing step without an active plan is logged. Any step value other
 * than `finish` (a misspelled or missing step from a form) is treated as
 * `start`, so only an exact `finish` skips the plan check (R222-1).
 * `start` also refuses a shop over its plan's limits (owner decision 4);
 * `limits: false` skips that check, for a step that only reads. `finish`
 * skips it too. `document` names what is being finished in that log line.
 */
export async function requirePlanFor(
  step: PlanStep,
  db: TenantDb,
  admin?: PlanReadAdmin,
  { limits = true, document }: { limits?: boolean; document?: string } = {},
): Promise<void> {
  if (step !== "finish") {
    await requireActivePlanSnapshot(db, admin, { limits });
    return;
  }
  const settings = await readPlanSnapshot(db);
  if (!snapshotAllowsChanges(settings)) {
    console.info("[billing] finishing a document without an active plan", {
      shopId: db.authority.shopId,
      document,
    });
  }
}

/**
 * What a page that stays readable without a plan shows: whether its forms
 * are open, and which banner explains why not. It reads the same stored plan
 * and applies the same rule as `requireActivePlanSnapshot`, which actions
 * call to refuse the request. With `admin`, a plan whose recorded end has
 * passed is read from Shopify again first (R180-5), so a renewed plan opens
 * the forms without a visit to Billing.
 */
export async function readPlanAccess(
  db: TenantDb,
  admin?: PlanReadAdmin,
): Promise<PlanAccess> {
  const settings = await readPlanSnapshot(db, admin);
  const now = new Date();
  const allowed = snapshotAllowsChanges(settings, now);
  const overLimit = allowed ? await planLimitRefusal(db, settings) : null;
  return {
    planActive: allowed && overLimit === null,
    planEnded: snapshotHasEnded(settings, now),
    canFinish: true,
    overLimit,
  };
}
