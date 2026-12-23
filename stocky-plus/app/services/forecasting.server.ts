/**
 * The weekly ABC classes stored per variant (VariantAbcClass), from the
 * legacy daily sales aggregates. The ABC report and the replenishment
 * worksheets use the parity engine's own run instead.
 */
import type { AbcClass, AbcMetric } from "@prisma/client";
import type { TenantDb } from "../tenant/tenant-db.server";

export async function runAbcAnalysis(
  db: TenantDb,
  metric: AbcMetric = "REVENUE",
  locationId = "all",
): Promise<void> {
  const ninetyDaysAgo = new Date();
  ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);

  const aggregates = await db.salesDailyAggregate.groupBy({
    by: ["shopifyVariantId"],
    where: {
      ...(locationId !== "all" ? { locationId } : {}),
      date: { gte: ninetyDaysAgo },
    },
    _sum: { unitsSold: true, revenue: true },
  });

  if (aggregates.length === 0) return;

  const sorted = [...aggregates].sort((a, b) => {
    if (metric === "VOLUME") {
      return (b._sum.unitsSold ?? 0) - (a._sum.unitsSold ?? 0);
    }
    return Number(b._sum.revenue ?? 0) - Number(a._sum.revenue ?? 0);
  });

  const total = sorted.reduce((sum, item) => {
    return (
      sum +
      (metric === "VOLUME"
        ? (item._sum.unitsSold ?? 0)
        : Number(item._sum.revenue ?? 0))
    );
  }, 0);

  let cumulative = 0;
  const classifications: Array<{
    variantId: string;
    abcClass: AbcClass;
    revenue: number;
    unitsSold: number;
  }> = [];

  for (const item of sorted) {
    const value =
      metric === "VOLUME"
        ? (item._sum.unitsSold ?? 0)
        : Number(item._sum.revenue ?? 0);
    cumulative += value;
    const pct = total > 0 ? cumulative / total : 0;

    let abcClass: AbcClass;
    if (pct <= 0.8) abcClass = "A";
    else if (pct <= 0.95) abcClass = "B";
    else abcClass = "C";

    classifications.push({
      variantId: item.shopifyVariantId,
      abcClass,
      revenue: Number(item._sum.revenue ?? 0),
      unitsSold: item._sum.unitsSold ?? 0,
    });
  }

  const shop = db.authority.myshopifyDomain;

  await Promise.all(
    classifications.map((c) =>
      db.variantAbcClass.upsert({
        where: {
          shop_shopifyVariantId_locationId_metric: {
            shop,
            shopifyVariantId: c.variantId,
            locationId,
            metric,
          },
        },
        create: {
          shop,
          shopId: db.authority.shopId,
          shopifyVariantId: c.variantId,
          locationId,
          metric,
          abcClass: c.abcClass,
          revenue: c.revenue,
          unitsSold: c.unitsSold,
        },
        update: {
          abcClass: c.abcClass,
          revenue: c.revenue,
          unitsSold: c.unitsSold,
          calculatedAt: new Date(),
        },
      }),
    ),
  );
}
