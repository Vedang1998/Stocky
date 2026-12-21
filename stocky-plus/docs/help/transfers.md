# Transfers between locations

> Draft, checked against `main` at `e58f598`. Needs the transfer switch on in production. Remove this box before publishing.

A transfer moves stock from one of your locations to another. ProPo takes the units out of stock at the source when the transfer ships, and adds them at the destination when they are received.

## Find what needs moving (optional)

Open **Transfers**, then **Suggested transfers**. Under **Which location needs stock?**, choose the **Location to stock up** and where to **Take stock from**. ProPo lists the items below their minimum at that location and suggests how many to move.

## Create and ship

1. Open **Transfers**. Under **New transfer**, choose **From** and **To**, then click **Create draft**.
2. Under **Add items**, add products with **Add to transfer**, or add several at once with **Add a list of items**.
3. **Print pick list (PDF)** to pick the stock.
4. Enter the units picked under **Picked to ship** and click **Save**.
5. Click **Ship transfer**. If some items would go below zero at the source, ProPo asks first; **Ship anyway** ships them.

You can ship in more than one shipment: save what leaves now under **Ship now**, ship it, and ship the rest later.

## Receive

Under **Receive items** at the destination:

- **Receive all** when everything that is still to come arrived;
- or count units in with **Count in**, then **Post receipt** to add them to stock at the destination.

Units are added to Shopify only when the receipt is posted.

## Close the transfer

When every shipped unit is received, click **Finish transfer**. If units will never arrive, **Close transfer** and choose what happens to them:

- **Put back into stock at** the source location, or
- write them off. They stay out of stock at both locations.

**Keep it in transit** leaves the transfer open.

## Cancel

**Cancel transfer** cancels a transfer. If it had already taken stock out of the source, use **Finish putting stock back** to add it back there.

## Records

**Download transfer report (CSV)** exports a transfer. **Print labels for these items** prints labels for the transfer's items.

## At Shopify POS (Growth and Pro plans)

`OWNER TO CONFIRM: plan, see Plans and billing.`

Tap the **ProPo** tile, then **Receive a transfer**, to receive at the location you are in.
