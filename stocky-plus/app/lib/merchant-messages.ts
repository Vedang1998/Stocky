/**
 * Texts a merchant reads when a send, a download or a lookup fails. Each says
 * what happened and what to do next, and never shows a code or raw error text
 * from Shopify or the server as the whole message.
 */

/** Shopify refused to take an average cost. Its own words are kept as a quote. */
export function costRefusedMessage(shopifyMessages: readonly string[]): string {
  const said = shopifyMessages
    .map((m) => m.trim())
    .filter(Boolean)
    .join(" ");
  return said
    ? `Shopify did not accept this cost. Shopify said: "${said}". Check the cost, then send it again.`
    : COST_NOT_CONFIRMED;
}

/** Shopify answered without confirming or refusing the cost. */
export const COST_NOT_CONFIRMED =
  "Shopify did not confirm this cost. Send it again in a moment.";

/** The request to Shopify did not complete. */
export const COST_UNREACHABLE =
  "Shopify could not be reached, so this cost was not sent. Send it again in a moment.";

/** A lookup by link found nothing in the average-cost list. */
export const AVERAGE_COST_NOT_FOUND =
  "That product is not in your average costs. Go back to Average costs and search for it again.";

/** A saved level change from a link is gone or never existed. */
export const LEVEL_SAVE_NOT_FOUND =
  "That saved level change was not found. Go back to the level history and pick another.";

/** A form posted to Bundles that the page does not handle. */
export const BUNDLE_FORM_NOT_RECOGNISED =
  "That change was not recognised. Reload the page and try again.";

/** What a failed CSV download tells the merchant, by the status the server sent. */
export function downloadFailureMessage(status: number): string {
  if (status === 409) {
    return "This report is not ready yet. Your store's time zone and currency are still being imported. Try again in a few minutes.";
  }
  if (status === 403) {
    return "You do not have access to this download. Ask the store owner to check your permissions and your plan.";
  }
  return "The download could not be prepared. Try again in a moment. If it keeps failing, narrow the date range or contact ProPo support.";
}
