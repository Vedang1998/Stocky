import { useEffect } from "react";

/**
 * Asks Shopify to show its App Store review prompt when `ask` turns true.
 * The prompt is Shopify's own: ProPo offers nothing for a review, and Shopify
 * decides whether to show it at all. A refusal is not an error to report.
 */
export function useReviewRequest(ask: boolean): void {
  useEffect(() => {
    if (!ask || typeof shopify === "undefined") return;
    void (async () => {
      try {
        await shopify.reviews.request();
      } catch {
        // The merchant's work is done either way; nothing to tell them.
      }
    })();
  }, [ask]);
}
