import { buildSetupGuide, type SetupGuide } from "../lib/setup-guide";
import type { TenantDb } from "../tenant/tenant-db.server";
import {
  getPurchasingProgress,
  type PurchasingProgress,
} from "./purchasing/progress.server";

const LIVE = { existenceState: "LIVE", deletedAt: null } as const;

export async function loadSetupGuide(db: TenantDb): Promise<SetupGuide> {
  const [liveVariant, locations, purchasing]: [
    { shopifyGid: string } | null,
    Array<{ name: string }>,
    PurchasingProgress,
  ] = await Promise.all([
    db.shopifyVariantFact.findFirst({
      where: LIVE,
      select: { shopifyGid: true },
    }),
    db.shopifyLocationFact.findMany({
      where: { ...LIVE, isActive: true, isFulfillmentService: false },
      select: { name: true },
      orderBy: { name: "asc" },
    }),
    getPurchasingProgress(db),
  ]);

  return buildSetupGuide({
    catalogSynced: liveVariant !== null,
    locationNames: locations.map((location) => location.name),
    supplierCount: purchasing.activeSuppliers,
    orderPlaced: purchasing.firstOrderPlaced !== null,
    draftOrderId: purchasing.latestDraftId,
  });
}
