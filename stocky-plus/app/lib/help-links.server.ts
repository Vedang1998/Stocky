export type LegalLink = { label: string; href: string };

const LEGAL_PAGES = [
  { label: "Privacy policy", variable: "PRIVACY_POLICY_URL" },
  { label: "Terms of service", variable: "TERMS_OF_SERVICE_URL" },
] as const;

/**
 * The published legal pages. A page is listed only once its address is set, so
 * a merchant is never sent to one that does not exist yet or is still a draft.
 */
export function legalLinks(env: NodeJS.ProcessEnv = process.env): LegalLink[] {
  return LEGAL_PAGES.flatMap(({ label, variable }) => {
    const href = env[variable]?.trim();
    if (!href) return [];
    if (!URL.canParse(href) || new URL(href).protocol !== "https:") {
      console.error(
        `[settings] ${variable} is not an https address; its link is not shown`,
      );
      return [];
    }
    return [{ label, href }];
  });
}
