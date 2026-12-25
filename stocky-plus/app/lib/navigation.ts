export type AppNavItem = {
  label: string;
  href: string;
};

/** Landing page. Rendered with rel="home", so Shopify links the app name to it. */
export const APP_HOME: AppNavItem = { label: "Home", href: "/app" };

/**
 * Sidebar order puts the daily buying and stock-moving work first and the
 * rarely visited pages last. Shopify shows the first few items and folds the
 * rest under "View more", so Receiving, Suppliers and Reports come before the
 * other stock movements and Settings is the last item. Labels, Bundles,
 * Average costs, Billing and the replenishment defaults live on the Settings
 * page. An item is listed only once its page exists; navigation.test.ts
 * enforces that.
 */
export const APP_NAV_ITEMS: readonly AppNavItem[] = [
  { label: "Replenishment", href: "/app/replenishment/live" },
  { label: "Purchase orders", href: "/app/purchase-orders" },
  { label: "Receiving", href: "/app/warehouse" },
  { label: "Suppliers", href: "/app/suppliers" },
  { label: "Reports", href: "/app/reports" },
  { label: "Transfers", href: "/app/transfers" },
  { label: "Stocktakes", href: "/app/stocktakes" },
  { label: "Adjustments", href: "/app/adjustments" },
  { label: "Inventory", href: "/app/inventory" },
  { label: "Settings", href: "/app/settings" },
];

export type SettingsLink = {
  heading: string;
  description: string;
  links: readonly { label: string; href: string }[];
};

/** Everything the Settings page links to. Each destination is an existing page. */
export const SETTINGS_SECTIONS: readonly SettingsLink[] = [
  {
    heading: "Plan and billing",
    description: "Your plan, what it includes, and how close you are to its limits.",
    links: [{ label: "Plans and billing", href: "/app/billing" }],
  },
  {
    heading: "Replenishment",
    description:
      "The forecast method, cover days and stock rules a new worksheet opens with.",
    links: [
      { label: "Worksheet defaults", href: "/app/replenishment/settings" },
      { label: "Min and max level history", href: "/app/replenishment/level-history" },
    ],
  },
  {
    heading: "Purchasing and costs",
    description: "How purchase order costs feed the cost of each product.",
    links: [{ label: "Average costs", href: "/app/average-costs" }],
  },
  {
    heading: "Stock changes",
    description: "The reasons offered when you adjust stock by hand.",
    links: [{ label: "Adjustment reasons", href: "/app/adjustments/reasons" }],
  },
  {
    heading: "Labels and bundles",
    description: "Print barcode and shelf labels, and set up products sold as a bundle.",
    links: [
      { label: "Labels", href: "/app/labels" },
      { label: "Bundles", href: "/app/bundles" },
    ],
  },
];

/**
 * While adjustments are switched off for the app, nothing can be done on their
 * pages, so neither the menu nor Settings leads to them. The report "Inventory
 * adjustments" still lists the ones already made.
 */
export function menuItems(adjustmentsOn: boolean): readonly AppNavItem[] {
  return APP_NAV_ITEMS.filter((item) => isLinked(item, adjustmentsOn));
}

export function settingsSections(adjustmentsOn: boolean): SettingsLink[] {
  return SETTINGS_SECTIONS.filter(({ links }) =>
    links.every((link) => isLinked(link, adjustmentsOn)),
  );
}

function isLinked({ href }: { href: string }, adjustmentsOn: boolean): boolean {
  return adjustmentsOn || !href.startsWith("/app/adjustments");
}
