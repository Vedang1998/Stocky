/**
 * The first-run tour on Home: one stop per main area of the app, in the
 * order a new store works through them. It is a card, not an overlay, so it
 * never blocks the page, and it stays closed once anyone on the store closes
 * or finishes it (ShopSettings.appTourClosedAt).
 */

export type TourStop = {
  id: string;
  title: string;
  body: string;
  /** The screen this stop describes; null for the welcome and last stops. */
  link: { label: string; href: string } | null;
};

/**
 * Which inventory writes are switched on. With one off, its stop says so, as
 * the screen itself does, instead of offering the step.
 */
export type TourWrites = {
  receipts: boolean;
  stocktakes: boolean;
  transfers: boolean;
};

export function buildAppTour(writes: TourWrites): TourStop[] {
  return [
    {
      id: "welcome",
      title: "Welcome to ProPo",
      body: "ProPo helps you decide what to reorder, order it from your suppliers and keep stock right across your locations. This short tour shows where each part lives. Close it any time; you can open it again from Quick links.",
      link: null,
    },
    {
      id: "suppliers",
      title: "Suppliers",
      body: "Add the suppliers you buy from, with the products they sell you, their costs, pack sizes and lead times. Purchase orders and reorder suggestions use them.",
      link: { label: "Open Suppliers", href: "/app/suppliers" },
    },
    {
      id: "replenishment",
      title: "Replenishment",
      body: "See how much of each variant to reorder, worked out from your sales and stock, then tick rows to turn the suggestions into draft purchase orders.",
      link: { label: "Open Replenishment", href: "/app/replenishment/live" },
    },
    {
      id: "purchase_orders",
      title: "Purchase orders",
      body: "Create purchase orders, print or email them to the supplier, add shipping and other charges, and follow each order until it arrives.",
      link: { label: "Open Purchase orders", href: "/app/purchase-orders" },
    },
    {
      id: "receiving",
      title: "Receiving",
      body: writes.receipts
        ? "Receive deliveries against your purchase orders, by scanning barcodes or typing quantities. Completing a receipt adds the stock in Shopify."
        : "See the purchase orders you are waiting for. Receiving is turned off for this store.",
      link: { label: "Open Receiving", href: "/app/warehouse" },
    },
    {
      id: "stocktakes",
      title: "Stocktakes",
      body: writes.stocktakes
        ? "Count stock at a location and review the differences before you apply them. Applying a count updates the stock in Shopify."
        : "Count stock at a location and review the differences. Stock changes from counts are switched off.",
      link: { label: "Open Stocktakes", href: "/app/stocktakes" },
    },
    {
      id: "transfers",
      title: "Transfers",
      body: writes.transfers
        ? "Move stock from one of your locations to another and receive it at the other end. Shipping and receiving a transfer update the stock in Shopify."
        : "Plan which stock to move from one of your locations to another. Stock changes from transfers are switched off.",
      link: { label: "Open Transfers", href: "/app/transfers" },
    },
    {
      id: "reports",
      title: "Reports",
      body: "See sales, stock and purchasing reports, such as best sellers, dead stock and purchase orders, and export any of them to a CSV file.",
      link: { label: "Open Reports", href: "/app/reports" },
    },
    {
      id: "done",
      title: "You're ready",
      body: "Home shows the setup steps you have left, what is running low and which orders are late. You can open this tour again from Quick links.",
      link: null,
    },
  ];
}
