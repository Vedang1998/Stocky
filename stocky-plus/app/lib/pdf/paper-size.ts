/**
 * The paper a printed document is laid out for. Documents made at a location
 * follow that location's country, so a shop outside North America does not
 * get US Letter pages that its printers shrink or cut.
 */
export type PaperSize = "LETTER" | "A4";

/**
 * Where US Letter is the standard paper: the territories Unicode CLDR lists
 * for it (supplemental data, `paperSize type="US-Letter"`). Everywhere else
 * uses A4.
 */
const LETTER_COUNTRIES = new Set([
  "BZ",
  "CA",
  "CL",
  "CO",
  "CR",
  "GT",
  "MX",
  "NI",
  "PA",
  "PH",
  "PR",
  "SV",
  "US",
  "VE",
]);

/**
 * The paper for a document made in a country, by its ISO code as Shopify
 * gives it. With no code, or a text that is not two letters, the paper stays
 * US Letter, the size every document had before the country was looked at.
 * Any two-letter code outside the list is A4, a code that is no country
 * (`ZZ`) included: the list is the exception, not the rule.
 */
export function paperSizeForCountry(
  countryCode: string | null | undefined,
): PaperSize {
  const code = countryCode?.trim().toUpperCase() ?? "";
  if (!/^[A-Z]{2}$/.test(code)) return "LETTER";
  return LETTER_COUNTRIES.has(code) ? "LETTER" : "A4";
}
