# ProPo privacy policy — DRAFT

> **DRAFT — NOT FOR PUBLICATION. Requires review by a qualified lawyer before use.**
> Prepared 2026-11-10 from the code on `main` at `2685081`. Rechecked 2026-12-18 against `main` at `34b09cf`: hosting (Railway), backups, supplier fields, plan end dates, staff IDs on stock records and the web address. Rechecked 2026-12-23 for a worldwide launch (owner decision) at `b8b10de`: items 5, 6, 8 and 9 to 16 below. It describes what the code stores and does, not what the roadmap plans. To be published at `https://propohq.com/privacy` with the terms (`TERMS_OF_SERVICE_DRAFT.md`). Remove this box and the checklist below before publishing.

## Before publishing (remove this section from the public page)

Do not publish until each item is done, or the statement is rewritten to match what the code and the hosting setup do.

| # | Statement in the policy | State on `main` (34b09cf) and in hosting | What has to happen |
|---|---|---|---|
| 1 | Store data is deleted after Shopify's `shop/redact` request, or 28 days after uninstall | Done in code (`docs/app-store/DATA_DELETION.md`). `PRIVACY_UNINSTALLED_RETENTION_DAYS` defaults to 28 and cannot be set higher. One gap, found 2026-12-25: a worker that stops during an order import can leave that store's order file (no customer details) in its temporary folder, and the erasure does not remove it. #503 corrects this; it has to be live before the policy is published, or the sentence in section 6 promises too much. | Confirm 28 days (or shorter) with counsel, and any record the law requires us to keep. |
| 2 | Shopper data and deletion requests | Done. Each request is recorded and closed as "no customer data held". Order records named in a deletion request are kept; they carry no shopper details. | Decide with counsel whether the named order records should be deleted instead. Section 6 describes what the code does today. |
| 3 | Backups expire `6` days after they are taken | Railway documents its scheduled volume backups as: daily kept 6 days, weekly kept 27 days, monthly kept 89 days ([Railway security: backups and recovery](https://docs.railway.com/enterprise/security#backups-and-recovery)). The ProPo Postgres service was set to daily backups only (11 Dec). Manual Railway backups never expire. | Confirm in the Railway Backups tab: daily only, or daily and weekly; no monthly schedule; no manual backups once live. If point-in-time recovery is turned on, confirm its archive window is 30 days or less and add it to section 6. Ask counsel whether "deleted from backups within 6 days of erasure" is enough: when `shop/redact` never arrives, erasure runs at day 28, so the last backup holding the store expires around day 34 after uninstall. Shopify's API Terms 6.2.3 cover all copies. If counsel says no, shorten the retention window (item 1) to 23 days or less. |
| 4 | Encryption at rest | The app encrypts the Shopify access tokens it stores. Railway encrypts everything stored on it, including backups, with AES-256 ([Railway security](https://docs.railway.com/enterprise/security), read 2026-12-23). | Done: line added to section 7. Check again if the host changes. |
| 5 | Service providers and hosting region | Railway hosts the app, the PostgreSQL database and the Redis queue (project "ProPo", created 11 Dec) in its California region. Google Workspace runs the support mailbox. No other service receives store data: the app calls only Shopify's APIs. | `OWNER TO CONFIRM`: the region before the first merchant installs, and any provider added before launch (error tracking, email sending). Sign Railway's data processing agreement, which it offers to every customer ([Railway compliance](https://docs.railway.com/enterprise/compliance)), if counsel wants it. |
| 6 | Stocky import | On `main` since #251. The merchant uploads a Stocky export file; ProPo reads suppliers, supplier products, planning levels, purchase orders (#264) and average costs (#260) from it into the records listed in 3.3. The file is read in memory and not saved (`app/routes/app.stocky-import.tsx`). | Done: the line in 3.3 names all of them. |
| 7 | Assisted migration (sections 3.10 and 5) | Decided 2026-12-18: any store that asks gets free hands-on migration help. The merchant emails its Stocky export, and staff may use outside AI tools to read and tidy the files before importing them with the merchant or, through Shopify collaborator access, for them. This is a support process, not app code. | **Counsel question:** may store files go to outside AI tools, and on what terms? For example: business or API terms that bar training on the data, a data processing agreement, and each tool named as a sub-processor. Consumer chat accounts are unlikely to qualify. `OWNER TO FILL`: each AI tool and provider actually used, where the files are stored, and how soon after the import they are deleted. Until counsel answers, use no AI tool on merchant files. |
| 8 | Contact details | Owner decision 2026-12-23: publish no postal address if the law allows that. Section 12 gives an email address only. | **Counsel question:** may the policy and the terms leave out a postal address in every country where merchants can install ProPo? Shopify's [privacy requirements page](https://shopify.dev/docs/apps/launch/privacy-requirements) says some jurisdictions require one. If one is needed, may it be a registered agent's or a mailbox address? Still to fill: the privacy contact email, and how material changes are announced. |
| 9 | Worldwide launch: which privacy laws apply | Owner decision 2026-12-23: ProPo launches worldwide. Sections 2, 8 and 9 name the GDPR, the UK and Switzerland without saying which law applies. | **Counsel question:** will EU, UK and Swiss privacy law apply to ProPo at launch? The owner's certification in Google Admin waits for the answer. Which other countries' laws need their own wording? |
| 10 | EU and UK representatives | None appointed; the policy names none. | **Counsel question:** does IVYY, a US company with no office there, need a representative in the EU, the UK or Switzerland (GDPR and UK GDPR Article 27; Swiss FADP Article 14)? If so, add names and contact details to section 12. |
| 11 | Data processing agreement for merchants | None exists. Section 2 leaves a slot for the link. Shopify asks whether ProPo makes "privacy and data protection agreements" with merchants (`PROTECTED_CUSTOMER_DATA_ANSWERS.md` L1.7). | **Counsel question:** do merchants need one, in which countries, and can it be part of the terms so that installing accepts it? Counsel to draft it, with the list of sub-processors and how merchants hear about a new one. |
| 12 | Transfers to the United States | Data is hosted in the United States, where IVYY is based. Section 8 names no transfer mechanism. | **Counsel question:** which mechanism covers merchants in the EEA, the UK and Switzerland, and does it cover Railway and Google too? |
| 13 | Legal bases, and people the merchant tells us about | Section 4 lists purposes, not legal bases. Supplier contacts and the merchant's staff are people who did not give ProPo their details themselves. | **Counsel question:** what must the policy say about legal bases, data protection officer, and notice to supplier contacts and staff? |
| 14 | Breach notice | Section 7 promises notice "as the law requires". Shopify's [API Terms](https://www.shopify.com/legal/api-terms) also require notice to Shopify within 24 hours of learning of a breach. There is no written incident plan. | Counsel to give the deadlines for merchants and authorities. The owner names the incident contact. |
| 15 | Order history imported at install | Two years (owner decision 2026-12-23): the last 62 days first, then older orders back to 730 days. On `main` since #353 (through #406). | Section 3.4 says two years. Do not publish it before the deployed build contains #353. **Counsel question:** is that much history proportionate, and must section 6 set a maximum kept while installed? |
| 16 | Languages | English only. | **Counsel question:** must the policy or the terms be offered in other languages for some countries? |
| 17 | Record of a cancellation offer | Built in #354 and switched off (`FEATURE_SAVE_OFFER`). Owner decision 2026-12-23: a store that starts to cancel is offered an app credit, at most twice. To stop repeat claims after a reinstall, a record outlives the store's deletion: its myshopify.com address, which offer it took, and the dates. A keyed hash could stand in for the address after the deletion; that is not built. | **Counsel question:** may that record be kept after deletion, and for how long? Shopify's API Terms 6.2.3 ask for merchant data to be deleted. Add it to section 6 before the offer is switched on (`docs/SAVE_OFFER.md`, Turning it on). |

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

For information about a merchant's store, products, orders and suppliers, IVYY acts on the merchant's behalf as a service provider (a "processor" under the GDPR). The merchant decides why that information is processed. For information we hold to run our own business, such as support emails, IVYY decides how it is used. `COUNSEL TO CONFIRM: these roles. Add a data processing agreement link if one will be offered (checklist item 11).`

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
- **Stocky import:** if the merchant uploads the data export Stocky sent it, ProPo reads suppliers and their contact details, the products each supplier sells with codes and costs, planning levels, past and open purchase orders with their notes, and average costs from the file into the records above. ProPo does not keep the uploaded file.

### 3.4 Order and sales information

To calculate sales rates, suggested order quantities and reports, ProPo reads orders, refunds and order transactions from Shopify, including orders placed up to two years before the app was installed (checklist item 15). It keeps only facts about the sale:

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

`COUNSEL TO DRAFT if needed: the legal basis for each purpose where IVYY decides how information is used (checklist item 13).`

## 5. Who we share it with

- **Shopify**, to read and update the store through Shopify's APIs.
- **Service providers** that host and run ProPo for us, under contracts that limit their use of the data to providing their service:

  | Provider | Service | Location |
  |---|---|---|
  | Railway Corporation | Application hosting, PostgreSQL database and Redis job queue | United States (California), `OWNER TO CONFIRM before launch` |
  | Google (Google Workspace) | Support email (`support@propohq.com`) | `OWNER TO FILL: data region setting, if any` |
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
- Our hosting provider encrypts stored data and backups at rest (AES-256). ProPo also encrypts the Shopify access tokens it stores.
- Requests from inside Shopify admin are authenticated with Shopify session tokens. Notifications from Shopify are checked against Shopify's signature before they are processed.
- ProPo uses access tokens that expire and are refreshed, rather than permanent tokens.
- Every database query ProPo makes for a store is limited to that store's records, and automated tests check that one store cannot read or change another store's data.
- ProPo collects the least information it needs, as described in section 3.
- Access to production systems is limited to `OWNER TO FILL: who, and how access is granted and logged`.

No system is perfectly secure. If we learn of a breach affecting your information, we will notify affected merchants and authorities as the law requires. `OWNER TO FILL: incident contact and notification commitment, after counsel review.`

## 8. International transfers

ProPo's systems are hosted in the United States (`OWNER TO CONFIRM before launch`), so information about stores elsewhere is sent to and kept in the United States. When information moves across borders, we use the safeguards the law requires, such as standard contractual clauses. `COUNSEL TO CONFIRM: the mechanism for the EEA, the UK and Switzerland (checklist item 12).`

## 9. Your rights

**Merchants** can ask us to access, correct, export or delete the information ProPo holds about their store, or uninstall the app to start deletion.

**Shoppers** should contact the store they bought from. ProPo acts on the merchant's instructions, and Shopify passes shopper requests to us.

**Supplier contacts** can ask the merchant who entered their details, or contact us.

Residents of some places, including the EEA, the UK, Switzerland and California, have further rights under local law. We honor them for all users, wherever they live. You may also complain to your local data protection authority.

## 10. Children

ProPo is a business tool. It is not directed to children and we do not knowingly collect information about them.

## 11. Changes

We will post changes on this page and update the date at the top. For material changes we will also notify merchants by `OWNER TO FILL: email or in-app notice`.

## 12. Contact

IVYY LLC
`COUNSEL TO CONFIRM: no postal address is given here (checklist item 8). Add EU, UK or Swiss representatives if needed (checklist item 10).`
Email: `OWNER TO CONFIRM: privacy@propohq.com or support@propohq.com`
Website: https://propohq.com
