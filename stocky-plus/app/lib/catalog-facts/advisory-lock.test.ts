import { describe, expect, it } from "vitest";
import {
  acquireCanonicalIdentityAdvisoryLocks,
  CanonicalAdvisoryLockTenantError,
  type CanonicalLockQueryRaw,
} from "./advisory-lock";
import type { CanonicalLockIdentity } from "./lock-key";

const product = (shopId: string, id: number): CanonicalLockIdentity => ({
  shopId,
  resourceKind: "Product",
  shopifyGid: `gid://shopify/Product/${id}`,
});

/** A transaction of `shopId` that notes the statements it is given. */
function transactionOf(shopId: string | null) {
  const statements: string[] = [];
  const db: CanonicalLockQueryRaw = {
    $queryRaw: async (strings) => {
      const statement = strings.join("?");
      statements.push(statement);
      if (statement.includes("current_shop_id")) return [{ shop_id: shopId }];
      return [{ lock_timeout: "0" }];
    },
  };
  const locks = () =>
    statements.filter((statement) => statement.includes("pg_advisory"));
  return { db, locks };
}

describe("locking the identities of a batch", () => {
  it("takes the locks of the transaction's own shop with one statement", async () => {
    const { db, locks } = transactionOf("shop-a");
    const keys = await acquireCanonicalIdentityAdvisoryLocks(db, [
      product("shop-a", 1),
      product("shop-a", 2),
    ]);
    expect(keys).toHaveLength(2);
    expect(locks()).toHaveLength(1);
  });

  it.each([
    ["one identity is of another shop", "shop-a", "shop-b"],
    ["the transaction is another shop's", "shop-b", "shop-a"],
    ["the transaction has no shop", null, "shop-a"],
  ])("takes none when %s", async (_when, transactionShop, secondShop) => {
    const { db, locks } = transactionOf(transactionShop);
    await expect(
      acquireCanonicalIdentityAdvisoryLocks(db, [
        product("shop-a", 1),
        product(secondShop, 2),
      ]),
    ).rejects.toBeInstanceOf(CanonicalAdvisoryLockTenantError);
    expect(locks()).toEqual([]);
  });
});
