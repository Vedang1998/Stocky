# ProPo privacy policy — DRAFT

> **DRAFT — NOT FOR PUBLICATION. Requires review by a qualified lawyer before use.**
> Prepared 2026-11-10 from the code on `main` at `2685081`. Rechecked 2026-12-18 against `main` at `34b09cf`: hosting (Railway), backups, supplier fields, plan end dates, staff IDs on stock records and the web address. It describes what the code stores and does, not what the roadmap plans. To be published at `https://propohq.com/privacy` with the terms (`TERMS_OF_SERVICE_DRAFT.md`). Remove this box and the checklist below before publishing.

## Before publishing (remove this section from the public page)

Do not publish until each item is done, or the statement is rewritten to match what the code and the hosting setup do.

| # | Statement in the policy | State on `main` (34b09cf) and in hosting | What has to happen |
|---|---|---|---|
| 1 | Store data is deleted after Shopify's `shop/redact` request, or 28 days after uninstall | Done in code (`docs/app-store/DATA_DELETION.md`). `PRIVACY_UNINSTALLED_RETENTION_DAYS` defaults to 28 and cannot be set higher. | Confirm 28 days (or shorter) with counsel, and any record the law requires us to keep. |
| 2 | Shopper data and deletion requests | Done. Each request is recorded and closed as "no customer data held". Order records named in a deletion request are kept; they carry no shopper details. | Decide with counsel whether the named order records should be deleted instead. Section 6 describes what the code does today. |
| 3 | Backups expire `6` days after they are taken | Railway documents its scheduled volume backups as: daily kept 6 days, weekly kept 27 days, monthly kept 89 days ([Railway security: backups and recovery](https://docs.railway.com/enterprise/security#backups-and-recovery)). The ProPo Postgres service was set to daily backups only (11 Dec). Manual Railway backups never expire. | Confirm in the Railway Backups tab: daily only, or daily and weekly; no monthly schedule; no manual backups once live. If point-in-time recovery is turned on, confirm its archive window is 30 days or less and add it to section 6. Ask counsel whether "deleted from backups within 6 days of erasure" is enough: when `shop/redact` never arrives, erasure runs at day 28, so the last backup holding the store expires around day 34 after uninstall. Shopify's API Terms 6.2.3 cover all copies. If counsel says no, shorten the retention window (item 1) to 23 days or less. |
| 4 | Encryption at rest | The app encrypts the Shopify access tokens it stores. Encryption of the rest of the database is not provable from the repository, so the policy does not claim it. | Railway's security page says backups, archives and volume backups are encrypted at rest (AES-256). `OWNER TO CONFIRM` there for the ProPo project, then add it with Railway's wording here and in `PROTECTED_CUSTOMER_DATA_ANSWERS.md` L1.9 and L2.1. |
| 5 | Service providers and hosting region | Railway hosts the app, the PostgreSQL database and the Redis queue (project "ProPo", created 11 Dec). No other service receives store data: the app calls only Shopify's APIs. | `OWNER TO FILL`: Railway region, the support email provider for `support@propohq.com`, and any provider added before launch (error tracking, email sending). |
| 6 | Stocky import | Not on `main` yet (#251). When it merges: the merchant uploads a Stocky export file; ProPo reads suppliers, supplier products and planning levels from it into the records listed in 3.3. | When #251 merges, add a line to 3.3 and say whether the uploaded file is kept (check `app/routes/app.stocky-import.tsx`). |
| 7 | Assisted migration (sections 3.10 and 5) | Decided 2026-12-18: any store that asks gets free hands-on migration help. The merchant emails its Stocky export, and staff may use outside AI tools to read and tidy the files before importing them with the merchant or, through Shopify collaborator access, for them. This is a support process, not app code. | **Counsel question:** may store files go to outside AI tools, and on what terms? For example: business or API terms that bar training on the data, a data processing agreement, and each tool named as a sub-processor. Consumer chat accounts are unlikely to qualify. `OWNER TO FILL`: each AI tool and provider actually used, where the files are stored, and how soon after the import they are deleted. Until counsel answers, use no AI tool on merchant files. |
| 8 | Contact details | `OWNER TO FILL` | Registered address, privacy contact email, and how material changes are announced. |

Everything else below matches the code as of `34b09cf`. Re-check this policy whenever the data model, the webhook list, the requested scopes or the hosting change.

---

# ProPo Privacy Policy

**Last updated:** `OWNER TO FILL: publication date`

ProPo is an inventory and purchasing app for Shopify stores. It is provided by IVYY LLC ("IVYY", "we", "us"). This policy explains what information ProPo collects when a Shopify merchant installs it, why, how long we keep it, and who we share it with.

## 1. Who this policy covers

- **Merchants** who install ProPo, and their staff who use it.
- **Suppliers** whose contact details a merchant enters into ProPo.
- **Shoppers** who buy from a store that uses ProPo. ProPo does not collect shoppers' names, email addresses, phone numbers or addresses. Section 3.4 explains what order information it does use.

## 2. Our role

For information about a merchant's store, products, orders and suppliers, IVYY acts on the merchant's behalf as a service provider (a "processor" under the GDPR). The merchant decides why that information is processed. For information we hold to run our own business, such as support emails, IVYY decides how it is used. `OWNER TO FILL: confirm roles with counsel; add a data processing agreement link if one will be offered.`

## 3. Information ProPo collects

ProPo gets information in three ways: from Shopify through the access the merchant approves when installing, from what the merchant enters in ProPo, and from calculations ProPo runs on those two.

### 3.1 Store and account information

- The store's myshopify.com address, primary domain and Shopify store ID.
- Store time zone and currency.
- When the app was installed, uninstalled or reinstalled, and when the store last approved ProPo's access.
- Access credentials Shopify issues to ProPo: an access token, a refresh token, their expiry times and the permissions granted. These let ProPo read and update the store on the merchant's behalf.

ProPo uses store-level ("offline") access only. It does not request per-staff sessions and does not store staff members' email addresses. When a staff member starts, ships, receives, counts, cancels or reverses work in ProPo (for example a transfer, a stock count or a receipt), or changes reorder levels, the record keeps that staff member's Shopify user ID, so the merchant can see who did it. Changes ProPo makes to Shopify inventory also keep the staff member's display name where Shopify supplies one.

### 3.2 Product, inventory and location information

- Products and variants: titles, SKUs, barcodes, prices, vendor, product type, tags, status, image links, weight and collection membership.
- Inventory items: unit cost, weight and whether inventory is tracked.
- Inventory quantities for each location (available, on hand, incoming, committed, reserved, damaged, safety stock and quality control).
- Locations: name, status, and the business address of each location (street, city, region, postal code and country).

### 3.3 Information the merchant enters

- **Supplier records:** supplier name, account number, contact name, contact email, contact phone, website, postal address, preferred contact method, currency, payment and shipping terms, tax rate, minimum order value, notes and lead times. The contact details may identify a person at the supplier.
- Supplier SKUs, minimum order quantities, pack sizes and price breaks.
- Purchase orders: supplier, destination location, lines, quantities, costs, exchange rate, freight, duties and notes.
- Receipts, transfers, stock counts, inventory adjustments and their reasons, reorder levels (with a history of levels replaced by a bulk change), replenishment worksheets and their settings, bundle component mappings and alert acknowledgements.

### 3.4 Order and sales information

To calculate sales rates, suggested order quantities and reports, ProPo reads orders, refunds and order transactions from Shopify. It keeps only facts about the sale:

- order number, dates, status, test flag, sales channel name and retail location;
- currency, totals, subtotals, taxes, discounts, shipping amounts, refunds and net payment;
- for each line: product, variant, title, SKU, vendor, quantities, prices and discounts;
- refund lines, restock details, order adjustments and transaction status, kind and amount.

ProPo does **not** request or store the customer linked to an order, or any customer name, email address, phone number, billing or shipping address, order note, custom attributes, payment details or the staff member who placed the order. The code that reads orders rejects any request for those fields, and order notifications from Shopify are reduced to a fixed list of non-personal fields before they are saved.

Shopify still treats order data as protected customer data, so ProPo applies the protections in Shopify's protected customer data requirements to it.

### 3.5 Information ProPo derives

Daily units sold and revenue per variant and location, ABC classes, inventory snapshots, low-stock alerts, reorder suggestions and forecast results. All of these are calculated on ProPo's own servers by fixed formulas.

### 3.6 Billing information

Charges for ProPo are billed by Shopify. ProPo learns the plan a store is on, whether the subscription is active and, when a plan has been cancelled, the date it ends. It reads this from Shopify's APIs, including Shopify's Partner API for ProPo's own app. It never receives card or bank details. ProPo also counts the store's active locations and active product variants to check them against the plan's limits.

### 3.7 Technical records

- Records of each notification Shopify sends (topic, time, a reduced copy of the content and a fingerprint of it) so the same event is not processed twice.
- Background job, sync and error records, including error codes and short failure summaries.
- Server logs, which include the store address and the type of event handled. `OWNER TO FILL: how long the hosting provider keeps logs.`

### 3.8 Support communications

If you contact us, we keep the messages and the contact details you use. `OWNER TO FILL: support channel and how long support messages are kept.`

### 3.9 What ProPo does not do

- No advertising, analytics or tracking cookies.
- No sale of personal information, and no sharing for cross-context behavioral advertising.
- The ProPo app sends no store data to AI or machine-learning services. `If AI features ship later, update this line before they go live.` Files you send us for migration help are covered in 3.10.

### 3.10 Files you send us for migration help

If you ask us to help you move from Stocky, you email us your Stocky export. It is a ZIP of files that can hold your suppliers and their contact details, the products each supplier sells you with codes and costs, your planning levels, and your purchase order history. We use it only to import those records into your ProPo store, with you or, if you add us as a collaborator on your store, for you. Collaborator access lets our staff see the parts of your Shopify admin that you grant when you approve the request; we use it only for the import. The files stay in our support mailbox (3.8) and wherever we work on them. We may use the AI tools listed in section 5 to read and tidy the files. We delete the files `OWNER TO FILL: N` days after the import.

## 4. Why we use it

| Purpose | Information used |
|---|---|
| Install, sign in and keep ProPo connected to the store | 3.1 |
| Show stock levels, suggest what to reorder and calculate ABC classes | 3.2, 3.4, 3.5 |
| Create and track purchase orders, receiving, transfers and stock counts | 3.2, 3.3 |
| Update inventory in Shopify when the merchant completes a receipt, count or transfer that changes stock | 3.1, 3.2, 3.3 |
| Reports and CSV exports the merchant asks for | 3.2–3.5 |
| Check which plan the store is on | 3.6 |
| Keep data in step with Shopify, detect and repair sync errors, and keep the service secure | 3.7 |
| Answer support requests | 3.8 |
| Migration help you ask for | 3.10 |

We use information only for these purposes. We do not use one store's information for another store.

## 5. Who we share it with

- **Shopify**, to read and update the store through Shopify's APIs.
- **Service providers** that host and run ProPo for us, under contracts that limit their use of the data to providing their service:

  | Provider | Service | Location |
  |---|---|---|
  | Railway Corporation | Application hosting, PostgreSQL database and Redis job queue | `OWNER TO FILL: region` |
  | `OWNER TO FILL` | Support email (`support@propohq.com`) | `OWNER TO FILL` |
  | `OWNER TO FILL` (one row per AI tool, after counsel answers checklist item 7) | Reading and tidying files sent for migration help (3.10) | `OWNER TO FILL` |

- **Authorities**, when the law requires it.
- **A buyer or successor**, if IVYY's business is sold or merged, under this policy's terms.

## 6. How long we keep it, and deletion

**While ProPo is installed**, we keep the information in section 3 so the merchant can use sales history, purchase-order history and reports. `OWNER TO FILL: any maximum history kept while installed.`

**When the app is uninstalled**, ProPo stops processing the store straight away, cancels queued work and deletes the store's Shopify access tokens.

**48 hours after uninstall**, Shopify asks us to erase the store's data. Our systems are set to delete the store's information from our live systems within 30 days of the uninstall, keeping only a record that the deletion took place and anything the law requires us to keep. If that request does not reach us, we delete the store's information ourselves `OWNER TO CONFIRM: 28 (maximum allowed by Shopify API Terms 6.2.3)` days after uninstall. Deleted data may remain in database backups until those backups expire, `OWNER TO CONFIRM: 6` days after they are taken.

**Shopper requests.** When a shopper asks a merchant for their data or for deletion, Shopify tells ProPo which orders are involved. ProPo holds nothing that identifies a shopper, so there is no personal information to hand over or delete; we record each request and that it was answered. The order records themselves (order number, amounts and line items) stay in the merchant's sales history. `OWNER TO DECIDE with counsel: keep these records, or delete the orders named in a deletion request.`

**Supplier contacts** are kept until the merchant deletes the supplier or the store's data is erased.

## 7. Security

- All traffic between the merchant's browser, Shopify and ProPo uses HTTPS (TLS).
- Requests from inside Shopify admin are authenticated with Shopify session tokens. Notifications from Shopify are checked against Shopify's signature before they are processed.
- ProPo uses access tokens that expire and are refreshed, rather than permanent tokens.
- Every database query ProPo makes for a store is limited to that store's records, and automated tests check that one store cannot read or change another store's data.
- ProPo collects the least information it needs, as described in section 3.
- Access to production systems is limited to `OWNER TO FILL: who, and how access is granted and logged`.

No system is perfectly secure. If we learn of a breach affecting your information, we will notify affected merchants and authorities as the law requires. `OWNER TO FILL: incident contact and notification commitment, after counsel review.`

## 8. International transfers

ProPo's systems are hosted in `OWNER TO FILL: country or region`. If information moves across borders, we use the safeguards the law requires, such as standard contractual clauses. `OWNER TO FILL: confirm with counsel.`

## 9. Your rights

**Merchants** can ask us to access, correct, export or delete the information ProPo holds about their store, or uninstall the app to start deletion.

**Shoppers** should contact the store they bought from. ProPo acts on the merchant's instructions, and Shopify passes shopper requests to us.

**Supplier contacts** can ask the merchant who entered their details, or contact us.

Residents of some places, including the EEA, the UK and California, have further rights under local law. We honor them for all users, wherever they live. You may also complain to your local data protection authority.

## 10. Children

ProPo is a business tool. It is not directed to children and we do not knowingly collect information about them.

## 11. Changes

We will post changes on this page and update the date at the top. For material changes we will also notify merchants by `OWNER TO FILL: email or in-app notice`.

## 12. Contact

IVYY LLC
`OWNER TO FILL: registered address`
Email: `OWNER TO CONFIRM: privacy@propohq.com or support@propohq.com`
Website: https://propohq.com
