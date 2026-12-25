# Replenishment worksheets

> Draft, checked against `main` at `e58f598`. Formulas: `docs/replenishment/PARITY_ENGINE.md`. Remove this box before publishing.

A worksheet lists a supplier's products with ProPo's suggested order quantity for each, and turns the quantities you settle on into draft purchase orders.

## Create a worksheet

1. Open **Replenishment**.
2. Under **New worksheet**, choose the **Supplier** and the method (below).
3. If you want them, tick **Raise suggestions to the supplier's minimum order quantity** and **Round suggestions up to full packs**. Both are off unless you tick them, and the unrounded suggestion is always shown beside the adjusted one.
4. Click **Generate worksheet**.

## Methods

| Method                            | How the suggestion is worked out                                                                                                    |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| **Last X days**                   | Units sold over the last X complete days (today is left out), divided by X, times the number of days you want to cover, minus stock |
| **Custom date range**             | The same, over dates you choose. The range cannot end in the future.                                                                |
| **Same period last year**         | Units sold in the same period a year ago, minus stock. Needs a year of sales history.                                               |
| **Fill shelves**                  | Shelf limit minus stock                                                                                                             |
| **Fill shelves if below minimum** | Shelf limit minus stock, only when stock is below the minimum                                                                       |
| **Target stock level**            | Your target minus stock                                                                                                             |

"Stock" is available units plus units already incoming. Incoming means what is still to come on your open ProPo purchase orders, including open orders imported from Stocky, unless you choose **Shopify incoming** or **Not counted** under **Incoming stock**. **Shopify incoming** holds transfers and purchase orders made in Shopify, not orders made in ProPo. The worksheet names what it counted and says how many other units on their way it left out, ProPo transfers included. Suggestions are rounded up to a whole unit and are never below zero. Sales are net of refunds and returns.

## More than one location

**To order for the store**, choose **All locations together**. One order covers all sales, and **Transfers** moves the stock to where it is needed.

**To order for one location**, choose it, then choose under **Sales to count**:

| Choice                                | What is counted                                                                                                                   |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| **Only sales made at this location**  | Sales made in person there, less their returns. This is where a new forecast starts.                                              |
| **Sales at this location and online** | The same, plus every sale without a store location. Use it for the location that ships your online orders, and for that one only. |
| **All sales of the store**            | Everything. Ordering this way for more than one location orders the same sales more than once.                                    |

Shopify gives a sale a store location only when it is made in person. Online orders have none, and ProPo does not know which location shipped an order. The worksheet always says how many units it left out, and each row's details say it for that product. If most units were sold online, the worksheet says so, because the suggestion can then be too low for a location that ships them.

Units per day and days of stock use the same sales. ABC classes, Smart Forecast and the sales reports use the whole store's.

You can choose a sales period of up to two years. ProPo imports the last 60 days of orders first when you install it, then older ones up to two years back, so a longer period fills up over the first hours or days. A worksheet you already generated keeps its numbers; generate a new one to use the longer history. When part of the period has no history, the suggestion carries a warning.

## When the average does not fit

Units per day is a plain average: every day of the sales period counts. ProPo does not correct it, so look at these products yourself:

- **Sold out for part of the period.** Days without stock count as days without sales, so the suggestion is too low. Choose a period in which it was in stock.
- **New.** The days before it went on sale count too. Choose a shorter period, for example the days since its first sale.
- **One very large order.** It counts in full, so the suggestion is too high if it will not come again. Choose a period without it.

Click **View** on the row and use **Try another method or period** to change one product only, or type your own number under **Order**.

## Reading a worksheet

- Each row shows **Suggested** and **Order**. **Order** starts at the suggestion; change it to what you actually want to order.
- Click **View** on a row to see each step behind its suggestion.
- **Columns** adds columns such as **Available**, **Incoming**, **Per day**, **Reorder point** and **ABC**.
- A product gets no suggestion, with the reason shown, when Shopify does not track its inventory, when its stock is unknown, when a sales method has no history for the period, or when a shelf method is missing its shelf limit or minimum. Missing history is never treated as zero sales.
- **Set levels** changes minimum, shelf limit and other planning levels for the products you select. ProPo keeps a record of the levels a bulk change replaced.
- **Export CSV** downloads the worksheet.

## Create purchase orders

Under **Purchase orders**, choose **Deliver to** and click **Create draft** on the supplier's row. Each line's cost comes from the supplier's terms and price tiers. The draft opens in **Purchase orders**, where you can add charges such as shipping and duties, then mark it as sent.

## Smart Forecast (Pro plan)

The Pro plan adds Smart Forecast, shown separately from the standard suggestion. It never changes the standard suggestion. `OWNER TO CONFIRM: keep this section only if Smart Forecast is on and tested in the production build.`
