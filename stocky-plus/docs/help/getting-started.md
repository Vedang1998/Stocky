# Getting started with ProPo

> Draft, checked against `main` at `e58f598`. Remove this box before publishing.

ProPo works inside your Shopify admin. There is no separate ProPo account or password: it signs in with your store.

## 1. Install and choose a plan

1. Install ProPo from the Shopify App Store and approve the permissions Shopify shows.
2. Choose a plan on Shopify's plan page. A store's first ProPo subscription includes a 14-day free trial. If this store used part of that trial in the last 180 days, Shopify gives only the days that are left. See [Plans and billing](billing.md).
3. You land on ProPo's **Home** page.

## 2. Let ProPo sync your catalog and sales

- The catalog sync starts by itself after install. If **Set up ProPo** shows a **Sync catalog** button, click it. On most stores it takes a few minutes, and the page updates on its own.
- ProPo imports the last 60 days of orders in the background and picks up every new order from then on. It then adds older orders, up to two years back. On a busy store that can take a day or more; Home shows how far back your order history goes. Sales-based suggestions need this history.
- When the sync is done, **Overview** shows **Variants synced**, and **Check your locations** lists your locations.

## 3. Add your suppliers

Moving from Stocky? You can [import suppliers and planning levels from a Stocky export](stocky-import.md) instead.

1. Open **Suppliers** and click **Add supplier**. Enter a **Supplier name** and **Currency**, and any contact details, then click **Add supplier**.
2. On the supplier's page, under **Add products**, use **Add every product from a Shopify vendor** to add all of one vendor's products at once, or add products one by one.
3. Click **Edit** on a product to enter the **Supplier SKU**, **Cost**, **Minimum order quantity** and **Pack size**. Add price tiers with **From quantity** and **Unit cost**.

To keep a copy of your suppliers and their products, use the two CSV files under **Download your suppliers** on the **Suppliers** page. Price tiers are not in the files.

## 4. Plan your first order

Open **Replenishment** and generate a worksheet for a supplier. See [Replenishment worksheets](worksheets.md).

## What ProPo changes in Shopify

ProPo reads your products, stock and orders from Shopify. It changes stock quantities in Shopify only when someone on your team completes a step that changes stock: posting a receipt, completing a stock count, shipping or receiving a transfer, saving an adjustment, reversing a receipt or an adjustment, or putting stock back when a transfer is closed or cancelled. Everything else, such as worksheets, suppliers and draft purchase orders, stays in ProPo.

## Shopify POS (Growth and Pro plans)

Add the **ProPo** tile to your POS home screen to look up stock, receive deliveries, count stock and receive transfers at the store you are in. The **ProPo stock** block on a product's details shows its stock.
