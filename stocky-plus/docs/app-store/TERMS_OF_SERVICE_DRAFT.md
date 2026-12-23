# ProPo terms of service — DRAFT

> **DRAFT — NOT FOR PUBLICATION. Requires review by a qualified lawyer before use.**
> Prepared 2026-12-18 against `main` at `34b09cf`. To be published at `https://propohq.com/terms`, next to the privacy policy (`PRIVACY_POLICY_DRAFT.md`). Every statement about what ProPo does is checked against the code (see the table below). The legal clauses (warranty, liability, disputes, governing law) are placeholders for counsel. They are not advice. Rechecked 2026-12-23 for a worldwide launch (owner decision) and against Shopify's API Terms: open items 10 to 14. Remove this box and the checklist below before publishing.

## Before publishing (remove this section from the public page)

### Claims checked against the code

| Statement in the terms | Where it is on `main` |
|---|---|
| Billed by Shopify, a 14-day free trial on the store's first plan (Shopify counts trial days already used), monthly or yearly | `app/billing/plans.ts` (`TRIAL_DAYS = 14`, monthly and annual prices); Shopify App Pricing hosts plan selection |
| Plan limits on active locations and active product variants; Essentials also allows 50 purchase orders per billing month, enforced when a worksheet creates orders | `app/billing/plan-limits.server.ts` (#228); `monthlyPurchaseOrders` in `app/billing/plans.ts`, shown on Billing (`app/billing/plan-display.ts`), checked by `checkPurchaseOrderAllowance` (`app/lib/replenishment/worksheet/order-limit.server.ts`) |
| Over the limits, or without an active plan: records stay viewable and reports exportable, work already started can be finished, new work is refused. Not yet true for worksheets and planning levels without an active plan (open item 9) | `app/components/PlanRequiredBanner.tsx`, `app/services/inventory-writes/plan-steps.ts` (finishing steps), `requirePlanFor` (#222, #232, #237); worksheet and levels loaders call `requireCapability(…, "core.replenishment")`, which needs an active plan |
| ProPo changes Shopify inventory only when a staff member completes or reverses a receipt, stock count, transfer step or adjustment | Inventory change ledger (`docs/DATA_AUTHORITY_MAP.md`, write surfaces). Each write kind has its own switch (`app/lib/feature-flags.server.ts`) |
| ProPo does not send purchase orders to suppliers; they download as PDF | No email or other outbound service on `main`; the app calls only Shopify's APIs. PDF: `app/routes/app.purchase-orders_.$id_.pdf.tsx` |
| CSV export of reports and worksheets | **Download CSV** on reports (`app/routes/app.reports.$reportId_.export.tsx`) and worksheet export |
| Reorder suggestions are calculated by fixed formulas and shown with their steps | `docs/replenishment/PARITY_ENGINE.md`; **View** on a worksheet line |
| Data deleted after uninstall | `docs/app-store/DATA_DELETION.md`; the privacy policy, section 6 |

### Open items

| # | Item | Owner |
|---|---|---|
| 1 | Refund policy. Shopify bills the charges; say whether IVYY gives refunds or credits, and how. | `OWNER TO FILL` with counsel |
| 2 | Governing law, venue, and whether disputes go to arbitration. | Counsel |
| 3 | Liability cap and warranty disclaimer wording. | Counsel |
| 4 | Support hours and response time, if any are promised. Do not promise uptime: ProPo has no uptime monitoring or status page today. | `OWNER TO FILL` |
| 5 | Minimum age or business-use wording. | Counsel |
| 6 | How changes to the terms are announced (email or in-app notice). ProPo stores no merchant email address today, so "we will email you" needs a source for the address. | `OWNER TO FILL` |
| 7 | Stocky import (#251, on `main`): line added to section 4. When #264 and #260 merge, add purchase order history and average cost to it. | App Store lane |
| 8 | Migration help (section 7): files sent for assisted migration may be processed with outside AI tools named in the privacy policy. **Counsel question:** is the consent wording in section 7 enough, and do the tools need a data processing agreement? See privacy checklist item 7. | Counsel |
| 9 | Today the replenishment worksheets, planning levels and the worksheet CSV refuse a store with no active plan (`requireCapability(…, "core.replenishment")`), so sections 3 and 4 promise more than the app does. Decided 2026-12-21 (coordinator): keep "can still view and export"; the replenishment lane is changing the app to match. Do not publish sections 3 and 4 until that change merges. | Replenishment lane (code), App Store lane (remove this row) |
| 10 | Worldwide launch (owner decision 2026-12-23). **Counsel question:** do these terms work for merchants in every country, or do some need their own wording (mandatory local law, liability limits that cannot apply, renewal and cancellation rules, sole traders treated as consumers, other languages)? Should any country be left out? | Counsel |
| 11 | Other laws that may reach a business app sold worldwide. **Counsel question:** for example, do the EU Data Act's rules on switching and exporting data for online services ([Commission explainer](https://digital-strategy.ec.europa.eu/en/factpages/data-act-explained)) apply to ProPo, and what would the terms and the export have to say? | Counsel |
| 12 | Shopify's [API Terms](https://www.shopify.com/legal/api-terms), section 6, require the merchant agreement to protect Shopify and to tell merchants four things about IVYY's responsibility. Added to section 11 as a draft. The same section bars a ban on merchants building competing products, so that ban was taken out of section 5. | Counsel to confirm the wording |
| 13 | Postal address. Owner decision 2026-12-23: publish none if the law allows that. **Counsel question:** see privacy checklist item 8. UK law, for example, lists a geographic address among the details an online service provider gives ([Electronic Commerce Regulations 2002, regulation 6](https://www.legislation.gov.uk/uksi/2002/2013/regulation/6)); does that reach a US company? Where are legal notices sent if no address is published? | Counsel |
| 14 | Acceptance. Installing accepts the terms today; the app shows no checkbox. **Counsel question:** is that enough in every country, and for a data processing agreement? | Counsel |

---

# ProPo Terms of Service

**Last updated:** `OWNER TO FILL: publication date`

These terms are an agreement between IVYY LLC ("IVYY", "we", "us") and the business that installs ProPo on its Shopify store ("you"). By installing or using ProPo you accept these terms and the [ProPo Privacy Policy](https://propohq.com/privacy). If you install ProPo for a business, you confirm that you can accept these terms on its behalf.

## 1. The service

ProPo is an app for Shopify stores. It helps you plan purchasing, manage suppliers and purchase orders, receive deliveries, count stock, move stock between locations, and run inventory reports. It works inside your Shopify admin and in Shopify POS.

ProPo needs an active Shopify store and the permissions you approve when you install it. Shopify's own terms continue to apply to your use of Shopify.

## 2. Plans, trial and billing

- **Billing through Shopify.** ProPo's plans are billed by Shopify, on your Shopify invoice, in the currency Shopify uses for your store. We never receive your card or bank details.
- **Free trial.** A store's first ProPo plan starts with a 14-day free trial. Shopify counts trial days the store has already used, including on another ProPo plan or before a reinstall, and gives only the days that are left. You are not charged if you uninstall ProPo or cancel the plan before the trial ends.
- **Plan prices and limits** are shown on Shopify's plan selection page and on the ProPo App Store listing. Each plan has limits on the number of active locations and active product variants. The Essentials plan also allows 50 purchase orders per billing month; once they are used, a replenishment worksheet cannot create more until the next billing month or a plan change. `OWNER TO CONFIRM` this limit stays (remove this sentence if it is dropped).
- **Changing or cancelling.** You can change plan from the Billing page in ProPo, and cancel by cancelling the plan or uninstalling the app. When Shopify ends a cancelled plan at the end of its billing period, ProPo keeps the plan active until that date.
- **Refunds.** `OWNER TO FILL with counsel.`
- **Price changes.** We may change prices. A new price applies to an existing plan only as Shopify's billing rules allow. `COUNSEL TO CONFIRM` against Shopify's App Pricing rules for existing subscribers.

## 3. When the plan has ended or the store is over its limits

If your store has no active plan, or is over its plan's limits:

- your records in ProPo stay viewable, and reports and replenishment worksheets can still be exported (`DO NOT PUBLISH` this line until open item 9 is closed);
- work already under way can be finished, for example receiving stock on a transfer that is already on its way;
- new work, such as a new purchase order, transfer or stock count, cannot be started until the store has an active plan and is back within its limits.

ProPo shows a notice on the affected pages and links to the Billing page.

## 4. Your data

- **You own your data.** This means your store's products, stock, orders, suppliers, purchase orders and the other records you create in ProPo. You give us permission to process it only to provide ProPo to you, as the privacy policy describes.
- **Export.** ProPo's reports and replenishment worksheets can be downloaded as CSV files, and purchase orders as PDF files, while ProPo is installed (`DO NOT PUBLISH` until open item 9 is closed).
- **Import from Stocky.** If you upload a Stocky data export, ProPo copies its suppliers, supplier products and planning levels into your ProPo records. It writes nothing to Shopify.
- **Deletion.** When you uninstall ProPo, we stop processing your store and delete your store's data as section 6 of the privacy policy describes. Deleted data cannot be recovered, so export anything you want to keep before you uninstall.
- **Supplier contacts.** If you enter details of people at your suppliers, you confirm that you may share those details with us for this purpose.

## 5. Your responsibilities

- **Check before you order.** Reorder suggestions and forecasts are estimates based on your sales history, stock and the settings you choose. ProPo shows the steps behind each suggestion. You decide what to order, and you are responsible for the purchase orders you send.
- **Stock changes in Shopify.** ProPo changes inventory quantities in your Shopify store only when a member of your staff completes a step that changes stock, or reverses one: a receipt, a stock count, a transfer step or an adjustment. Shopify remains the record of your sellable stock. Check counts and receipts before you complete them.
- **Purchase orders to suppliers.** ProPo creates purchase orders and lets you download them as PDF files. It does not send them to your suppliers or place orders for you.
- **Your staff.** Anyone with access to ProPo in your Shopify admin or Shopify POS can use it. Control that access in Shopify.
- **Lawful use.** Use ProPo only for your own store's business, in line with the law and Shopify's terms. Do not try to reach other stores' data, interfere with the service, test its security without our written permission, or copy or resell it.

## 6. Availability and changes to ProPo

We work to keep ProPo running and your data correct, but we do not promise that it will always be available or free of errors. We may change, add or remove features. If we remove a core feature you rely on, we will tell you in the app in advance where we can. `OWNER TO FILL with counsel: notice period.`

We may suspend a store's access if it breaks these terms or puts the service or other stores at risk. Where we can, we will tell you first.

## 7. Support

Contact us at `OWNER TO CONFIRM: support@propohq.com`. `OWNER TO FILL: support hours and response time, if any.`

**Migration help.** If you ask, we help you move from Stocky at no charge. You send us your Stocky export, and we import it with you, or for you if you give us collaborator access to your store. By sending the files you agree that we may process them for that purpose, including with the outside AI tools named in our privacy policy. When we import with you, we show you the summary before anything is imported. The import writes nothing to Shopify.

## 8. Warranties and liability

`COUNSEL TO DRAFT.` Usual topics: the service is provided "as is"; no warranty that suggestions or forecasts will match future sales; exclusion of indirect and consequential loss, including lost sales and stock-outs; a cap on IVYY's total liability (for example, the fees you paid for ProPo in the 12 months before the claim); and the limits the law does not allow us to exclude.

## 9. Ending this agreement

You can end this agreement at any time by uninstalling ProPo. We can end it with notice to you, or straight away if you seriously break these terms. When it ends, sections 4 (deletion), 8 and 11 continue to apply.

## 10. Changes to these terms

We may update these terms. We will post the new version on this page and change the date at the top. For material changes we will also tell you by `OWNER TO FILL: in-app notice or email` before they take effect. If you keep using ProPo after that, you accept the new terms.

## 11. General

**ProPo and Shopify.** IVYY, not Shopify, provides ProPo. IVYY is solely responsible for ProPo and for any liability that arises from your access to or use of it, including how it is developed, marketed, supported and used, and how IVYY accesses, uses, shares and stores your store's data. Shopify is not liable for any fault in ProPo or any harm that results from installing or using it. Unless Shopify says otherwise, it cannot help you install or use ProPo. `COUNSEL TO CONFIRM (open item 12).`

`COUNSEL TO DRAFT:` governing law, courts or arbitration, assignment, entire agreement, severability, no waiver, and notices.

## 12. Contact

IVYY LLC
`COUNSEL TO CONFIRM: no postal address is given here (open item 13).`
Email: `OWNER TO CONFIRM: support@propohq.com`
Website: https://propohq.com
