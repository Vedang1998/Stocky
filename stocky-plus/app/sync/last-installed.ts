/**
 * When the shop last installed the app. The shop row outlives an uninstall
 * but its imported orders may not, so what was imported before the last
 * install does not count as imported.
 */
export function lastInstalledAt(shop: {
  createdAt: Date;
  reinstalledAt: Date | null;
}): Date {
  return shop.reinstalledAt && shop.reinstalledAt > shop.createdAt
    ? shop.reinstalledAt
    : shop.createdAt;
}
