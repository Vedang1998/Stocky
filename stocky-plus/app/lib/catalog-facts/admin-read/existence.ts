import {
  CATALOG_FACT_ACCESS_SCOPES_QUERY,
  CATALOG_FACT_COUNTS_QUERY,
  CATALOG_FACT_EXISTENCE_QUERY,
  CATALOG_FACT_STOCKED_ITEMS_QUERY,
} from "./documents";
import { CanonicalAdminReadError, executeAdminReadQuery } from "./execute";
import { answeredField } from "./resources";
import type { CatalogAdminReadClient } from "./types";

/** Shopify answers `nodes` for at most 250 ids; 50 keeps the query cost low. */
export const EXISTENCE_IDS_PER_READ = 50;

type AppInstallation = {
  accessScopes?: Array<{ handle: string }>;
} | null;

/**
 * Whether the app may still read everything a deletion is concluded from. A
 * store can take an access scope away, and what the app may not see must not
 * pass for something that does not exist.
 */
function mayReadCatalog(installation: AppInstallation): boolean {
  const granted = new Set(
    installation?.accessScopes?.map((scope) => scope.handle),
  );
  return ["products", "inventory", "locations"].every(
    (resource) =>
      granted.has(`read_${resource}`) || granted.has(`write_${resource}`),
  );
}

export async function readMayReadCatalog(
  admin: CatalogAdminReadClient,
): Promise<boolean> {
  const result = await executeAdminReadQuery<{
    currentAppInstallation?: AppInstallation;
  }>(admin, CATALOG_FACT_ACCESS_SCOPES_QUERY);
  return mayReadCatalog(answeredField(result.data, "currentAppInstallation"));
}

export type ExistenceRequest = {
  /** Up to EXISTENCE_IDS_PER_READ. */
  ids: readonly string[];
  /** The ids are inventory items: is each still stocked at this location? */
  locationId?: string;
  /** A resource that is known to exist, asked for in the same request. */
  witnessId: string;
  /**
   * The last sync saw nothing of this kind, so there is no witness of the same
   * kind. Shopify has to say that it has none either.
   */
  noneSeen?: "products" | "variants" | "levels";
};

/**
 * Which of the resources Shopify still has, in the same order. Otherwise why
 * the answers count for nothing: the app may not read all of the catalog any
 * more, which is the same for whatever is asked for, or this answer cannot be
 * trusted, because the witness did not come back or something is left of a kind
 * that should be empty.
 */
export async function readExistence(
  admin: CatalogAdminReadClient,
  { ids, locationId, witnessId, noneSeen }: ExistenceRequest,
): Promise<boolean[] | "access_withdrawn" | "untrusted"> {
  const { data } = await executeAdminReadQuery<{
    currentAppInstallation?: AppInstallation;
    witness?: { id: string } | null;
    nodes?: Array<{
      id: string;
      inventoryLevel?: { id: string } | null;
    } | null>;
    productsCount?: { count: number } | null;
    productVariantsCount?: { count: number } | null;
    location?: { inventoryLevels: { nodes: unknown[] } } | null;
  }>(
    admin,
    locationId
      ? CATALOG_FACT_STOCKED_ITEMS_QUERY
      : CATALOG_FACT_EXISTENCE_QUERY,
    {
      ids,
      witnessId,
      noneSeen: noneSeen !== undefined,
      ...(locationId && { locationId }),
    },
  );
  if (!mayReadCatalog(answeredField(data, "currentAppInstallation"))) {
    return "access_withdrawn";
  }
  if (answeredField(data, "witness")?.id !== witnessId) return "untrusted";
  switch (noneSeen) {
    case "products":
      if (answeredField(data, "productsCount")?.count !== 0) {
        return "untrusted";
      }
      break;
    case "variants":
      if (answeredField(data, "productVariantsCount")?.count !== 0) {
        return "untrusted";
      }
      break;
    case "levels":
      if (answeredField(data, "location")?.inventoryLevels.nodes.length !== 0) {
        return "untrusted";
      }
  }
  const nodes = answeredField(data, "nodes");
  if (nodes.length !== ids.length) {
    throw new CanonicalAdminReadError(
      "nodes must have one entry for each requested id",
    );
  }
  return nodes.map((node, index) => {
    if (!node) return false;
    if (node.id !== ids[index]) {
      throw new CanonicalAdminReadError(
        "nodes returned another resource than the one requested",
      );
    }
    return locationId ? answeredField(node, "inventoryLevel") !== null : true;
  });
}

type Counts = { products: number; variants: number; locations: number };

/** How many of each kind Shopify has, or null when it does not say exactly. */
export async function readCatalogCounts(
  admin: CatalogAdminReadClient,
): Promise<Counts | null> {
  type Count = { count: number; precision: string } | null;
  const { data } = await executeAdminReadQuery<{
    productsCount?: Count;
    productVariantsCount?: Count;
    locationsCount?: Count;
  }>(admin, CATALOG_FACT_COUNTS_QUERY);
  const products = answeredField(data, "productsCount");
  const variants = answeredField(data, "productVariantsCount");
  const locations = answeredField(data, "locationsCount");
  if (
    products?.precision !== "EXACT" ||
    variants?.precision !== "EXACT" ||
    locations?.precision !== "EXACT"
  ) {
    return null;
  }
  return {
    products: products.count,
    variants: variants.count,
    locations: locations.count,
  };
}
