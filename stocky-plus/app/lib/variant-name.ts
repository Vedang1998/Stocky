/** How Shopify (" - ") and the catalog cache (" — ") join a product and a variant name. */
const DEFAULT_TITLE_SUFFIXES = [" - Default Title", " — Default Title"];

/** Shopify names a product's only variant "Default Title" and adds it to the display name. */
export function withoutDefaultTitle(displayName: string): string {
  const suffix = DEFAULT_TITLE_SUFFIXES.find((candidate) =>
    displayName.endsWith(candidate),
  );
  return suffix ? displayName.slice(0, -suffix.length) : displayName;
}
