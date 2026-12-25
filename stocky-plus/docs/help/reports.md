# Reports

Reports turn your sales, stock, purchasing and stocktake records into tables you can sort, search, filter and download as a CSV file. Every number is worked out the same way each time, with plain arithmetic, so you can check any figure yourself. The exact formulas are in `docs/reports/METRIC_DEFINITIONS.md`; this page explains them in plain words.

## Things that apply to every report

- **Date range.** Most reports ask for a range of days. The presets "Last 7, 30, 90 and 365 days" end yesterday, so they only hold finished days. "Today" and "Month to date" include today, so they change during the day. A custom range can be at most 366 days. Days are counted in your store's time zone, not UTC.
- **Money.** Amounts are in your shop currency. An amount in another currency is never added into a total unless the report says it was converted with a saved exchange rate.
- **Blank is not zero.** If a figure can't be worked out, for example a profit without a cost, the cell is blank and the page tells you why. Totals only add up the rows that have a figure, and say how many that is.
- **Costs are today's costs.** Shopify keeps one cost per item and no history of it. Unless a report says otherwise, reports that use cost (profit, stock value, turns, excess stock) use the cost Shopify has now. Two reports say otherwise: Stock on a past date uses the cost saved that day, and Count accuracy uses the cost saved when the count was completed where there is one. If a cost changed, older results are an estimate.
- **Order history.** The sales reports read the order history the app has imported from Shopify. While it is still importing, or has not been imported, the page shows a warning that the figures are incomplete. A range that starts before the history begins is flagged: the missing days are missing, not zero.
- **Saved stock days.** Shopify can't tell you what your stock was on a past day, so the app saves its own copy of your stock once a day. Reports about past stock (Stock history, Stock on a past date, Inventory turns, Stockout days) only know the days the app saved. A day it didn't save is shown as "Not captured", never as zero.
- **Large stores.** When a sales or stock report takes more than a second to work out, the app keeps its figures for 5 minutes, so the next page, another sort order, a search or the download is quick. The page then says when the figures were worked out. Reports on records you make in this app, such as purchase orders and stocktakes, are always worked out again.
- **Download.** Every report has an Export CSV button. The file has the same columns as the table and follows your filters.
- **Net units.** Wherever a report says "net units sold", it means units ordered plus units added by an order edit, minus units refunded, returned or removed. Cancelled and test orders are never counted. A refund counts against the day of the original order.

---

## Sales reports

### Best and worst sellers

**What it shows.** Your variants ranked by net revenue and units sold, including active variants that sold nothing.
**How it's worked out.** Net units and net revenue over the range. Net revenue is the units times the price after all discounts; it leaves out shipping, duties and tips. If your prices include tax, so does the revenue.
**When to use it.** To see what carries your sales, and which products sold nothing.

### Sales by variant, Sales by product

**What they show.** Units ordered, added and returned, net units, revenue, average price and share of revenue for each variant, or for each product with all its variants added together.
**How it's worked out.** Net units = ordered + added − returned. Average price = net revenue ÷ net units, blank when any sale has no price. Share of revenue = the row's revenue ÷ the revenue of all rows with positive revenue.
**When to use them.** To compare items, spot returns, and see how much of your revenue each one brings.

### Sales by vendor

**What it shows.** Net units, net revenue, share of revenue and number of orders for each vendor, across all of their products.
**How it's worked out.** The same net units and net revenue as Sales by variant, added up by the vendor on the product in Shopify today. Vendor names that differ only in capital letters are treated as one vendor. Sales with no vendor are grouped under "No vendor". An order with items from two vendors counts once for each. A product whose vendor you changed is counted under its current vendor for the whole range.
**When to use it.** To see which brands or suppliers carry your sales, for example before negotiating terms.

### Sale items

**What it shows.** Every sale, refund and order edit, line by line, as recorded on the order.
**When to use it.** To trace exactly where a number in another sales report came from. Product names are the ones on the order, which may differ from today's catalog.

### Orders

**What it shows.** Units and product revenue for each order.
**How it's worked out.** Product units and product revenue only. It is not the order total: shipping, duties and tips are not included. No customer details are shown.
**When to use it.** To look at individual orders or find unusually big ones.

### Sales statistics

**What it shows.** Day by day: orders, units, revenue, average order value, units per order and return rate.
**How it's worked out.** An order counts on the day it was placed, even if it was refunded later. Average order value = revenue ÷ orders. Return rate = units returned ÷ units sold.
**When to use it.** To see trends and busy days.

### Gross profit

**What it shows.** An estimated profit for each variant.
**How it's worked out.** Profit = net revenue − (net units × today's Shopify cost). Margin = profit ÷ net revenue. Only the cost of the goods is taken off: not shipping, fees or other expenses. A variant with no cost, or with a sale that has no price, shows no profit.
**When to use it.** To see which items really earn money. Treat it as an estimate if costs have changed.

### Forecast accuracy

**What it shows.** How close the "Last X days" forecast would have been to what each variant really sold in the range.
**How it's worked out.** The forecast is the units sold in the X days before the range, divided by X, times the days in the range. Error = forecast − actual. Weighted error and bias add the errors up across the rows shown: a bias above zero means forecasts ran high.
**When to use it.** To decide whether the forecast setting you use for ordering suits your shop.

### ABC analysis

**What it shows.** Each variant graded A, B or C by its share of revenue over the last 56 days.
**How it's worked out.** Variants are ranked by revenue. A covers the first 80% of revenue, B the next 15%, C the rest. Variants with fewer than eight weeks of data are marked U (unclassified) and don't take a share.
**When to use it.** To decide where to spend attention: A items matter most.

---

## Stock reports

### Stock on hand

**What it shows.** Current quantities at each location with their cost and retail value.
**How it's worked out.** Quantities are Shopify's, as last synced. Cost value = on hand × cost per item. Retail value = on hand × price. A negative quantity is valued at zero. Variants with no cost are named in the totals.
**When to use it.** To see what you hold and what it is worth right now.

### Stock history

**What it shows.** Units on hand at the end of each day, from the app's daily copies.
**How it's worked out.** The sum of the saved on-hand quantities for the day. Days the app didn't save show "Not captured". Today shows "Not ended yet".
**When to use it.** To see how your total stock moved over time.

### Stock on a past date

**What it shows.** Quantities, cost and retail value at the end of the last day of the range, as the app saved them that day.
**When to use it.** To answer "what did we have on that day?", for example at month end. Costs and prices are the ones saved that day.

### Dead stock

**What it shows.** Variants with units on hand that haven't been ordered for a while, and the money tied up in them.
**How it's worked out.** You pick 30, 60, 90 (default), 180 or 365 days. A variant is listed when it has stock and its last order is at least that many days old, or it has never been ordered. An order for a bundle on the **Bundles** page counts as an order for each of its components. Variants created inside the period are left out.
**When to use it.** To find stock to discount, return or stop buying.

### Overstock

**What it shows.** Variants that do sell, but where the stock you hold would last far longer than a number of days you choose.
**How it's worked out.** Units per day = net units sold in the range ÷ the days in the range that your order history covers. Days of cover = units on hand now ÷ units per day. A variant is listed when its cover is above your chosen days (60, 90, 120 default, 180 or 365). Excess units = on hand − (units per day × chosen days), rounded down. Excess at cost = excess units × today's cost. Units sold in a bundle on the **Bundles** page count for its components.
**When to use it.** To stop buying more of what you already have too much of. Variants with stock but no sales are not listed here; Dead stock covers them. The pace is an average over the range, so choose a range that reflects normal selling. It doesn't count stock already on order.

### Sell-through

**What it shows.** How much of the stock you had was sold.
**How it's worked out.** Net units sold ÷ (net units sold + units on hand now). 100% means everything available was sold. Units sold in a bundle on the **Bundles** page count for its components; the totals count each such sale once.
**When to use it.** To compare how quickly different items sell off.

### Inventory turns

**What it shows.** How many times each variant's stock was sold through, between the first and last day in your range that the app saved stock for. It also shows net revenue, gross profit and GMROI.
**How it's worked out.** Average units = (opening units + closing units) ÷ 2, from the first and last saved days. Net units sold are counted from the day after the first saved day through the last. Turns = net units sold ÷ average units. Turns per year = turns × 365 ÷ the measured days. Days of stock = average units × measured days ÷ net units sold. Cost of goods sold = net units sold × today's cost, where a variant whose returns outweigh its orders counts as zero units sold; average stock at cost = average units × cost. Gross profit = net revenue − net units × cost, using the signed net units (returns can take it below zero), exactly as the Gross profit report does, so the two reports agree. GMROI = gross profit ÷ average stock at cost, over the measured days (not scaled to a year). Units sold in a bundle on the **Bundles** page count for its components in net units, turns and days of stock; cost, revenue, profit, GMROI and the totals stay with the bundle.
**When to use it.** To see which stock works hard for you. You need at least two saved days in the range. Only the first and last saved days are used, so a variant that sold out and was restocked in between can look slower than it was.

### Stockout days

**What it shows.** For each variant that ran out, how many saved days it had no stock at any location, the longest run of days in a row, the first and last day out, and whether it is out on the last saved day.
**How it's worked out.** A saved day counts as out of stock when every location's available quantity was reported and none was above zero. A location Shopify didn't report makes the day unknown, not out. Share of days out = days out ÷ the days the variant had saved stock.
**When to use it.** To find items you keep running out of. Days the app didn't save are named and not counted, so a stockout that fell only on those days is missed.

### Low stock

**What it shows.** Variants that are low or out of stock, by variant, product or vendor, with days of stock, reorder point, suggested order and lost revenue per day.
**How it's worked out.** It reads your latest replenishment worksheet, so it always agrees with what you order from. The figures are as of when that worksheet was created, and the page says when. Lost revenue per day (out-of-stock items only) = units sold per day × price.
**When to use it.** To decide what to reorder now.

### Catalog data quality

**What it shows.** Active variants missing a SKU, barcode, vendor or cost, or sharing a SKU with another variant.
**How it's worked out.** Each variant gets a check for each field. A cost Shopify did not let the app read is "Unknown" and is not counted as a problem.
**When to use it.** Before ordering and importing: missing costs and duplicate SKUs make other reports less reliable.

---

## Stock documents

### Transfers

**What it shows.** Units requested, shipped and received for each line of each transfer between locations that you made in the app.
**How it's worked out.** Shipped = the quantity picked, or the requested quantity when nothing was picked. Received is blank until the transfer is received.
**When to use it.** To see what is on its way and what arrived. Transfers made directly in Shopify are not listed.

### Stocktake variances

**What it shows.** For every counted line of stocktakes completed in the range: what was expected, what was counted and the difference, with its value.
**How it's worked out.** Variance = counted − expected. If stock moved in Shopify during the count, "expected" is the quantity Shopify showed when the movement was found, so stock that sold during the count is not counted as a loss. Value = variance × today's cost.
**When to use it.** To see exactly which items were found short or over.

### Count accuracy

**What it shows.** One row per completed stocktake: how many lines matched, the accuracy, units short and over, and the value found short.
**How it's worked out.** A line is exact only when the count equals the quantity on record. If stock moved in Shopify during the count (for example, items sold), the quantity on record is the quantity Shopify showed when the movement was found, so stock that sold during the count is not a miss. Accuracy = exact lines ÷ lines counted, so a small miscount counts as a miss. Value uses the cost saved when the count was completed, or today's cost if none was saved.
**When to use it.** To judge how reliable your records and counting are, and to compare stocktakes over time.

### Inventory adjustments

**What it shows.** Every change this app made to your Shopify inventory: what changed, where, why and who made it.
**How it's worked out.** One row per change that Shopify accepted. Value of change = change × today's cost, for changes to the available quantity only.
**When to use it.** As an audit trail. Changes made in Shopify itself or by another app are not listed.

---

## Purchasing reports

### Purchase orders

**What it shows.** Every purchase order created in the range: supplier, status, expected date, units ordered, received and outstanding, and value in your shop currency.
**How it's worked out.** It uses the same arithmetic as the purchase order screen, so the numbers agree. An order is overdue when it is sent, ordered or partly received and its expected date is before today.
**When to use it.** To see what you have on order and what is late.

### Purchase order items

**What it shows.** Every line on those orders: ordered, received, outstanding, unit cost, landed unit cost and line amount.
**How it's worked out.** Landed unit cost = the unit cost after the line discount plus the line's share of shipping and other charges. Tax is not included.
**When to use it.** To check the real cost of what you buy.

### Receiving and rejections

**What it shows.** Every delivery received against a purchase order: units accepted, units rejected at the door and why, what Shopify confirmed in stock, and the packing slip number.
**How it's worked out.** Rejection rate = rejected ÷ (accepted + rejected). Counted in stock is accepted units Shopify confirmed, less any taken back.
**When to use it.** To follow up damaged or wrong deliveries with a supplier.

### Supplier performance

**What it shows.** Per supplier: spend, fill rate, days to receive, on-time share and orders overdue now.
**How it's worked out.** Fill rate = units received ÷ units ordered, so far. Days to receive averages the whole days from creating a fully received order to receiving it. On time = the share of fully received orders with an expected date that arrived on or before it.
**When to use it.** To compare suppliers.

### Delivery lead times

**What it shows.** Per supplier, for orders fully received in the range: how many days they took from being placed to fully received (shortest, typical and longest), and how many arrived late and by how many days on average.
**How it's worked out.** Days run from the day the order was first sent or marked as ordered to the day it was fully received. Typical is the median. Late means received after the expected date. Orders never sent or marked as ordered are left out and named in a notice.
**When to use it.** To set realistic lead times when you plan reorders.

### Supplier cost changes

**What it shows.** For each item and supplier, the cost on the first and the latest purchase order created in the range, the change, the change in percent, and the lowest and highest cost.
**How it's worked out.** Costs are the unit costs typed on the lines, before discounts and tax. Drafts and cancelled orders don't count. Orders in another currency are left out and counted in a notice, so a change is never just an exchange rate.
**When to use it.** To spot suppliers whose prices are rising before it hurts your margin.

---

## Reports on Home

The Home page shows a few short summaries built from the same records: overdue purchase orders, good news this week (orders that arrived in full, items back in stock), your last 30 days, and low stock. Each one links to the report or list behind it, and a card with nothing to show is left out rather than shown as zero. The one exception is low stock: with no replenishment worksheet yet, that card says there is nothing to show yet and points you to Replenishment.
