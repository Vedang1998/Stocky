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
 * A transfer needs two active locations. A store that really has one location
 * should be told to add a second in Shopify, not to sync, so the text says both
 * and leaves the merchant to know which applies.
 */
export function needTwoLocationsMessage(activeCount: number, next: string): string {
  const have =
    activeCount === 0
      ? "no active location is synced"
      : "only one active location is synced";
  return `A transfer moves stock between two locations, and ${have}. If your store has more locations, ${SYNC_CATALOG_HINT}, then ${next}. If it has only one, add a second location in Shopify first.`;
}
