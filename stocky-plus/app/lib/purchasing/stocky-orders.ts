/**
 * Creation keys of purchase orders brought in from a Stocky export start with
 * this. The orders are a record of what was bought before ProPo, so they do
 * not count toward the plan's monthly purchase orders.
 */
export const STOCKY_ORDER_KEY_PREFIX = "stocky-po:";
