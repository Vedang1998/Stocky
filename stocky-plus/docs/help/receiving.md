# Receiving purchase orders

> Draft, checked against `main` at `e58f598`. Needs the receiving switch on in production. Remove this box before publishing.

Receiving adds the units that arrived to your stock in Shopify at the purchase order's **Deliver to** location.

## Receive a delivery

1. Open **Receiving**, find the purchase order and click **Receive**.
2. Count what arrived:
   - scan each unit's barcode, or type its SKU, into **Scan a barcode or type a SKU** and press Enter (or click **Count 1**). Each scan adds one unit to that line's **Receive now**;
   - or type quantities into **Receive now**;
   - or click **Fill in everything still expected** when the whole delivery arrived.
3. Record units you refuse, such as damaged ones, as rejected on their line. Rejected units are not added to stock.
4. Add a **Packing slip number** and a **Note** if you want them on the receipt.
5. Click **Receive N units**.

The purchase order's **Received** column and your Shopify stock go up by the units received. A purchase order can be received in several deliveries.

## More units than expected

ProPo warns when a scan goes over what the order still expects. To receive the extra units, tick **Allow more units than the order still expects**.

## Labels

After a receipt, click **Print labels for these units (ZPL)** in the confirmation banner. Labels download as a ZPL file for Zebra label printers.

## Undo a receipt

On the purchase order, under its receipts, click **Reverse receipt**, give a **Reason for reversing**, and confirm. Reversing takes the received units back out of stock in Shopify. A receipt can be reversed once.

## Freight or duty billed after the goods arrive

Shipping, duties and other charges are part of a product's average cost only when they are on the order before you receive it, and they are fixed once anything has been received. If the bill comes later, click **Reverse receipt** on each receipt, add the amount under **Charges**, click **Save charges** and receive the same units again. Your stock in Shopify goes down when you reverse and back up when you receive. Do this before you click **Close order**, because receipts on a closed order cannot be reversed.

## Finishing an order

- **Close order** when nothing more is coming and no late bill is expected.
- **Cancel order** stops its units counting as incoming stock. A cancelled order cannot be reopened; duplicate it to order again.

## At Shopify POS (Growth and Pro plans)

Tap the **ProPo** tile, then **Receive a delivery**. POS lists the purchase orders for the location you are at.
