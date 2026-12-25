/**
 * D-owned untagged window listing QUERY. Not a B admin-read document.
 * QUERY-only; scanned by D safety tests. Poll bulk operations by GID only.
 */
export const ORDER_FACTS_WINDOW_LISTING_QUERY = `
query OrderFactsWindowListing($first: Int!, $after: String, $query: String!) {
  orders(first: $first, after: $after, query: $query, sortKey: UPDATED_AT) {
    pageInfo {
      hasNextPage
      endCursor
    }
    edges {
      cursor
      node {
        id
        updatedAt
        processedAt
        createdAt
        cancelledAt
      }
    }
  }
}
`;

export type WindowListedOrder = {
  id: string;
  updatedAt: string;
  processedAt: string | null;
  createdAt: string | null;
  cancelledAt: string | null;
  cursor: string;
};

export type WindowListingPage = {
  orders: WindowListedOrder[];
  hasNextPage: boolean;
  endCursor: string | null;
};

export function historyWindowQuery(input: { windowStartIso: string }): string {
  return `processed_at:>='${input.windowStartIso}'`;
}

/**
 * Orders changed since `since`, however old: a refund can come months after
 * the sale. Shopify itself leaves out orders older than 60 days for a shop
 * that has not granted `read_all_orders`.
 */
export function changedSinceQuery(since: string): string {
  return `updated_at:>='${since}'`;
}

/** Orders processed in `[start, end)`. */
export function processedBetweenQuery(start: Date, end: Date): string {
  return `processed_at:>='${start.toISOString()}' AND processed_at:<'${end.toISOString()}'`;
}

/** `limit: null` asks for the exact number; without it Shopify stops at 10,000. */
export const ORDER_FACTS_ORDERS_COUNT_QUERY = `
query OrderFactsOrdersCount($query: String!) {
  ordersCount(query: $query, limit: null) {
    count
    precision
  }
}
`;
