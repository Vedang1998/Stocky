/**
 * Merchant wording that points to the catalog sync. Shared so a rename of the
 * Home page button changes every hint with it (issue #80).
 */
export const SYNC_CATALOG_LABEL = "Sync catalog";

/** Sentence fragment: "Choose Sync catalog on the Home page". */
export const SYNC_CATALOG_HINT = `Choose ${SYNC_CATALOG_LABEL} on the Home page`;

/** A location the shop has not synced, or that is no longer active. */
export function inactiveLocationMessage(subject = "That location"): string {
  return `${subject} is not an active, synced location of this shop. ${SYNC_CATALOG_HINT}, then try again.`;
}

/**
 * A transfer needs two active locations. With none synced, syncing is the first
 * step for every store. With one, a store that really has one location cannot
 * fix it by syncing, and a second location counts against the plan's location
 * limit, so the plan is named before the new location.
 */
export function needTwoLocationsMessage(activeCount: number, next: string): string {
  const sync = `choose ${SYNC_CATALOG_LABEL} on the Home page`;
  if (activeCount === 0) {
    return `A transfer moves stock between two locations, and no active location is synced yet. First ${sync}, even if your store has only one location, then ${next}.`;
  }
  return `A transfer moves stock between two locations, and only one active location is synced. If your store has more locations, ${sync}, then ${next}. If it has only one, check your plan in Billing before adding a second location in Shopify, because your plan limits how many locations you can use.`;
}
