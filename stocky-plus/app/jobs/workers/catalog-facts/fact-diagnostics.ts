import type { TenantAuthority } from "../../../tenant/authority.server";
import { createTenantDb } from "../../../tenant/tenant-db.server";
import {
  acquireCanonicalIdentityAdvisoryLock,
  type CanonicalApplyDb,
} from "../../../lib/catalog-facts";
import type { CanonicalFactIdentity } from "../../../lib/catalog-facts/apply/types";

function lockIdentity(identity: CanonicalFactIdentity) {
  return identity.resourceKind === "InventoryLevel"
    ? {
        shopId: identity.shopId,
        resourceKind: "InventoryLevel" as const,
        inventoryItemGid: identity.inventoryItemGid,
        locationGid: identity.locationGid,
      }
    : {
        shopId: identity.shopId,
        resourceKind: identity.resourceKind,
        shopifyGid: identity.shopifyGid,
      };
}

async function updateDiagnostic(
  db: CanonicalApplyDb,
  identity: CanonicalFactIdentity,
  diagnostic: string,
): Promise<number> {
  if (identity.resourceKind === "Product") {
    const rows = await db.$queryRaw`
      UPDATE "ShopifyProductFact"
      SET "existenceDiagnosticState" = ${diagnostic},
          "updatedAt" = clock_timestamp()
      WHERE "shopId" = ${identity.shopId}
        AND "shopifyGid" = ${identity.shopifyGid}
      RETURNING id
    `;
    return (rows as unknown[]).length;
  }
  if (identity.resourceKind === "ProductVariant") {
    const rows = await db.$queryRaw`
      UPDATE "ShopifyVariantFact"
      SET "existenceDiagnosticState" = ${diagnostic},
          "updatedAt" = clock_timestamp()
      WHERE "shopId" = ${identity.shopId}
        AND "shopifyGid" = ${identity.shopifyGid}
      RETURNING id
    `;
    return (rows as unknown[]).length;
  }
  if (identity.resourceKind === "InventoryItem") {
    const rows = await db.$queryRaw`
      UPDATE "ShopifyInventoryItemFact"
      SET "existenceDiagnosticState" = ${diagnostic},
          "updatedAt" = clock_timestamp()
      WHERE "shopId" = ${identity.shopId}
        AND "shopifyGid" = ${identity.shopifyGid}
      RETURNING id
    `;
    return (rows as unknown[]).length;
  }
  if (identity.resourceKind === "Location") {
    const rows = await db.$queryRaw`
      UPDATE "ShopifyLocationFact"
      SET "existenceDiagnosticState" = ${diagnostic},
          "updatedAt" = clock_timestamp()
      WHERE "shopId" = ${identity.shopId}
        AND "shopifyGid" = ${identity.shopifyGid}
      RETURNING id
    `;
    return (rows as unknown[]).length;
  }
  const levelIdentity = identity as Extract<
    CanonicalFactIdentity,
    { resourceKind: "InventoryLevel" }
  >;
  const rows = await db.$queryRaw`
    UPDATE "ShopifyInventoryLevelFact"
    SET "existenceDiagnosticState" = ${diagnostic},
        "updatedAt" = clock_timestamp()
    WHERE "shopId" = ${identity.shopId}
      AND "inventoryItemGid" = ${levelIdentity.inventoryItemGid}
      AND "locationGid" = ${levelIdentity.locationGid}
    RETURNING id
  `;
  return (rows as unknown[]).length;
}

export async function writeCanonicalFactDiagnostic(
  authority: TenantAuthority,
  input: { identity: CanonicalFactIdentity; diagnostic: string },
): Promise<boolean> {
  if (input.identity.shopId !== authority.shopId) {
    throw new Error("canonical_metadata_shop_mismatch");
  }
  const db = createTenantDb(authority);
  return db.$transaction(async (tx) => {
    await acquireCanonicalIdentityAdvisoryLock(
      tx as unknown as CanonicalApplyDb,
      lockIdentity(input.identity),
    );
    const count = await updateDiagnostic(
      tx as unknown as CanonicalApplyDb,
      input.identity,
      input.diagnostic,
    );
    if (count > 1) throw new Error("canonical_metadata_identity_not_unique");
    return count === 1;
  });
}
