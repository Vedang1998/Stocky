/**
 * The days of cover the Overstock report offers. Apart from the report itself
 * because Home shows the default in the browser, and the report's money
 * arithmetic imports Prisma, which a browser cannot load.
 */
export const OVERSTOCK_COVER_DAYS = [60, 90, 120, 180, 365] as const;
export const DEFAULT_OVERSTOCK_COVER_DAYS = 120;
