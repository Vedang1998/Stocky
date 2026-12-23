import { CompatibilityProjectionError } from "./errors";
import type { TenantDb } from "../../../tenant/tenant-db.server";
import type { LegacyCompatibilityWriter, VariantProjectionPlan } from "./types";

type TenantDbLike = Pick<TenantDb, "authority" | "shopifyVariantCache">;

export function createTenantDbLegacyWriter(
  db: TenantDbLike,
): LegacyCompatibilityWriter {
  const shop = db.authority.myshopifyDomain;

  return {
    async applyVariantPlan(plan: VariantProjectionPlan): Promise<void> {
      if (plan.action === "upsert") {
        const { fields } = plan;
        await db.shopifyVariantCache.upsert({
          where: {
            shop_shopifyVariantId: {
              shop,
              shopifyVariantId: fields.shopifyVariantId,
            },
          },
          create: {
            shopifyVariantId: fields.shopifyVariantId,
            shopifyProductId: fields.shopifyProductId,
            title: fields.title,
            sku: fields.sku,
            barcode: fields.barcode,
            imageUrl: fields.imageUrl,
            inventoryItemId: fields.inventoryItemId,
            weight: fields.weight,
            weightUnit: fields.weightUnit,
          },
          update: {
            shopifyProductId: fields.shopifyProductId,
            title: fields.title,
            sku: fields.sku,
            barcode: fields.barcode,
            imageUrl: fields.imageUrl,
            inventoryItemId: fields.inventoryItemId,
            weight: fields.weight,
            weightUnit: fields.weightUnit,
          },
        });
        return;
      }

      await db.shopifyVariantCache.deleteMany({
        where: { shopifyVariantId: plan.shopifyVariantId },
      });
    },
  };
}

export function assertWriter(writer: LegacyCompatibilityWriter): void {
  if (typeof writer.applyVariantPlan !== "function") {
    throw new CompatibilityProjectionError(
      "invalid_writer",
      "Compatibility projection writer is incomplete",
      { retryable: false },
    );
  }
}
