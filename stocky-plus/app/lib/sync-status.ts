import type { SyncHealthState } from "@prisma/client";

export type SyncStatusInput = {
  domain: string;
  state: SyncHealthState;
  detailCode: string | null;
  lastSucceededAt: string | null;
  /** A sync is queued or running and has not finished this domain. */
  syncing: boolean;
};

export type SyncBadgeTone = "success" | "info" | "warning" | "critical" | "neutral";

export type SyncStatusRow = {
  domain: string;
  label: string;
  badge: { tone: SyncBadgeTone; text: string };
  lastSucceededAt: string | null;
};

export type SyncAttention = {
  tone: "warning" | "critical";
  heading: string;
  message: string;
};

export type SyncStatusView = {
  rows: SyncStatusRow[];
  /** Set when the merchant should know their data may be out of date. */
  attention: SyncAttention | null;
  /** A sync is under way, so the status will change without the merchant acting. */
  inProgress: boolean;
};

const DOMAIN_LABELS: Record<string, string> = {
  locations: "Locations",
  catalog: "Products",
  inventory_levels: "Inventory levels",
};

const BADGES: Record<SyncHealthState, SyncStatusRow["badge"]> = {
  HEALTHY: { tone: "success", text: "Up to date" },
  RUNNING: { tone: "info", text: "Syncing" },
  NEVER_STARTED: { tone: "neutral", text: "Not synced yet" },
  DEGRADED: { tone: "warning", text: "Needs attention" },
  FAILED: { tone: "critical", text: "Failed" },
  DISABLED: { tone: "neutral", text: "Paused" },
};

/**
 * Degraded reasons that describe the sync engine's own consistency checks.
 * The sync itself completed and its data is current. One of them
 * (absence_reconciliation_uncertain) is set after every successful sync
 * while removal of products missing from Shopify is switched off, also when
 * there is nothing to remove, so treating these as a merchant problem would
 * show a warning that syncing again cannot clear. They stay visible to
 * operators as open data issues. When something deleted is still listed, the
 * engine reports deletions_unsettled instead, which the merchant does see.
 */
const INTERNAL_CHECK_CODES = new Set([
  "absence_reconciliation_uncertain",
  "catalog_reconcile_uncertain",
]);

/** The last sync's data is in, but pages built on it are still being updated. */
const FINISHING_CODE = "compatibility_projection_pending";

/**
 * Products, locations and stock are read in full every night. Webhooks keep
 * them right in between, but Shopify does not promise to deliver every one, so
 * a shop whose last full read is older than this has missed a night and may be
 * showing old stock.
 */
export const FULL_READ_MAX_AGE_MS = 48 * 60 * 60 * 1000;

type MerchantState = SyncHealthState | "FINISHING" | "OLD";

/** The state a merchant should see, which is not always the engine's own. */
function merchantState(input: SyncStatusInput, now: Date): MerchantState {
  const state = lastResult(input);
  const isOld =
    state === "HEALTHY" &&
    input.lastSucceededAt !== null &&
    now.getTime() - Date.parse(input.lastSucceededAt) > FULL_READ_MAX_AGE_MS;
  return isOld ? "OLD" : state;
}

function lastResult(input: SyncStatusInput): MerchantState {
  if (input.state === "DISABLED") return "DISABLED";
  if (input.syncing) return "RUNNING";
  if (input.state !== "DEGRADED") return input.state;
  if (input.detailCode === FINISHING_CODE) return "FINISHING";
  if (
    input.detailCode !== null &&
    INTERNAL_CHECK_CODES.has(input.detailCode) &&
    input.lastSucceededAt !== null
  ) {
    return "HEALTHY";
  }
  return "DEGRADED";
}

function badgeFor(state: MerchantState): SyncStatusRow["badge"] {
  if (state === "FINISHING") return { tone: "info", text: "Finishing up" };
  if (state === "OLD") return { tone: "warning", text: "May be out of date" };
  return BADGES[state];
}

function degradedMessage(detailCode: string | null): string {
  switch (detailCode) {
    case "retry_wait":
      return "ProPo is retrying part of the last sync. You don't need to do anything unless this message is still here in an hour.";
    case "authoritative_quantity_unknown":
      return "Shopify has not reported a quantity for some inventory. Those quantities show as a dash until the next sync.";
    case "deletions_unsettled":
      return "Some items that were deleted in Shopify, or are no longer stocked at a location, may still be listed in ProPo, and count toward your plan's limits until then. The next sync checks them again. If this message stays after a sync, contact support.";
    default:
      return "Part of the last sync did not complete. Sync again to refresh your data.";
  }
}

type MerchantStatus = { input: SyncStatusInput; state: MerchantState };

function attentionFor(statuses: MerchantStatus[]): SyncAttention | null {
  if (statuses.some(({ state }) => state === "FAILED")) {
    return {
      tone: "critical",
      heading: "The last sync did not finish",
      message:
        "Products and stock in ProPo may be out of date. Sync again; if it fails again, contact support.",
    };
  }
  const degraded = statuses.find(({ state }) => state === "DEGRADED");
  if (degraded) {
    return {
      tone: "warning",
      heading: "Some data may be out of date",
      message: degradedMessage(degraded.input.detailCode),
    };
  }
  if (statuses.some(({ state }) => state === "OLD")) {
    return {
      tone: "warning",
      heading: "Some data may be out of date",
      message:
        "ProPo has not read all your products and stock from Shopify for more than two days. Sync again; if this message stays after a sync, contact support.",
    };
  }
  return null;
}

/** Merchant wording for the control plane's per-domain sync health. */
export function buildSyncStatusView(
  inputs: SyncStatusInput[],
  now: Date = new Date(),
): SyncStatusView {
  const statuses = inputs.map((input) => ({ input, state: merchantState(input, now) }));
  return {
    rows: statuses.map(({ input, state }) => ({
      domain: input.domain,
      label: DOMAIN_LABELS[input.domain] ?? input.domain,
      badge: badgeFor(state),
      lastSucceededAt: input.lastSucceededAt,
    })),
    attention: attentionFor(statuses),
    inProgress: statuses.some(({ state }) => state === "RUNNING"),
  };
}

/**
 * The catalog sync finished at least once and none is running. A store that
 * then has no products has nothing to copy, and syncing again cannot change
 * that; before the first finish, "no products" only means they have not
 * arrived.
 */
export function catalogSyncFinished(view: SyncStatusView): boolean {
  if (view.inProgress) return false;
  return view.rows.some(
    (row) => row.domain === "catalog" && row.lastSucceededAt !== null,
  );
}
