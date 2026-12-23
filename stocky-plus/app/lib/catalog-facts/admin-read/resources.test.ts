import { describe, expect, it } from "vitest";
import {
  mapInventoryItemNode,
  mapInventoryLevelNode,
  mapProductNode,
  readInventoryItem,
  readInventoryLevelById,
  readInventoryLevelByPair,
  readLocation,
  readProduct,
  readProductVariant,
  readProductVariants,
  readShopCurrencyCode,
  InventoryLevelIdentityMismatchError,
} from "./resources";
import type { CatalogAdminReadClient } from "./types";
import { createMockAdmin } from "./__tests__/mock-admin";

describe("PR5-F2A direct resource readers", () => {
  it("reads a product without using deprecated Product.images", async () => {
    const admin = createMockAdmin(() => ({
      data: {
        product: {
          id: "gid://shopify/Product/1",
          legacyResourceId: "1",
          title: "Trail Bottle",
          handle: "trail-bottle",
          vendor: "Example",
          productType: "Bottle",
          tags: ["outdoor"],
          status: "ACTIVE",
          featuredMedia: {
            preview: { image: { url: "https://cdn.example/bottle.jpg" } },
          },
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-02T00:00:00Z",
        },
      },
    }));
    const product = await readProduct(admin, "gid://shopify/Product/1");
    expect(product?.featuredMediaUrl).toBe("https://cdn.example/bottle.jpg");
    expect(admin.calls[0]?.query).toContain("featuredMedia");
    expect(admin.calls[0]?.query).not.toContain("images(");
  });

  it("preserves variant money as exact strings", async () => {
    const admin = createMockAdmin(() => ({
      data: {
        productVariant: {
          id: "gid://shopify/ProductVariant/2",
          legacyResourceId: "2",
          title: "Default",
          displayName: "Trail Bottle - Default",
          sku: "TB-1",
          barcode: null,
          position: 1,
          price: "19.99",
          compareAtPrice: "0.1",
          selectedOptions: [{ name: "Title", value: "Default" }],
          product: { id: "gid://shopify/Product/1" },
          inventoryItem: { id: "gid://shopify/InventoryItem/3" },
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-02T00:00:00Z",
        },
      },
    }));
    const variant = await readProductVariant(
      admin,
      "gid://shopify/ProductVariant/2",
    );
    expect(variant?.priceAmount).toBe("19.99");
    expect(variant?.compareAtPriceAmount).toBe("0.1");
    expect(typeof variant?.priceAmount).toBe("string");
  });

  describe("several variants in one request", () => {
    const gid = (id: number) => `gid://shopify/ProductVariant/${id}`;
    const node = (id: number) => ({
      id: gid(id),
      legacyResourceId: String(id),
      title: `Variant ${id}`,
      displayName: `Trail Bottle - ${id}`,
      sku: null,
      barcode: null,
      position: id,
      price: "19.99",
      compareAtPrice: null,
      selectedOptions: [],
      product: { id: "gid://shopify/Product/1" },
      inventoryItem: { id: `gid://shopify/InventoryItem/${id}` },
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-02T00:00:00Z",
    });

    it("gives one entry per variant asked for, null for one that is gone", async () => {
      const admin = createMockAdmin(() => ({
        data: { nodes: [node(1), null, node(3)] },
      }));
      const variants = await readProductVariants(admin, [1, 2, 3].map(gid));
      expect(variants.map((variant) => variant?.title ?? null)).toEqual([
        "Variant 1",
        null,
        "Variant 3",
      ]);
      expect(admin.calls).toHaveLength(1);
      expect(admin.calls[0]?.variables).toEqual({ ids: [1, 2, 3].map(gid) });
    });

    it.each([
      ["leaves one out", [node(1)]],
      ["has them in another order", [node(2), node(1)]],
    ])("refuses an answer that %s", async (_case, nodes) => {
      const admin = createMockAdmin(() => ({ data: { nodes } }));
      await expect(
        readProductVariants(admin, [1, 2].map(gid)),
      ).rejects.toThrow(/nodes/);
    });
  });

  it("omits unitCost unless explicitly selected", async () => {
    const admin = createMockAdmin((_query, variables) => {
      expect(variables?.includeUnitCost).toBe(false);
      return {
        data: {
          inventoryItem: {
            id: "gid://shopify/InventoryItem/3",
            legacyResourceId: "3",
            sku: "TB-1",
            tracked: true,
            requiresShipping: true,
            measurement: { weight: { value: 1.25, unit: "POUNDS" } },
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-02T00:00:00Z",
            variants: { nodes: [{ id: "gid://shopify/ProductVariant/2" }] },
          },
        },
      };
    });
    const item = await readInventoryItem(admin, "gid://shopify/InventoryItem/3");
    expect(item?.unitCostSelected).toBe(false);
    expect(item?.unitCostAmount).toBeNull();
    expect(item?.weightUnit).toBe("POUNDS");
    expect(item?.weightValue).toBe(1.25);
  });

  it("rejects a non-finite inventory item weight instead of coercing to NaN", async () => {
    const admin = createMockAdmin(() => ({
      data: {
        inventoryItem: {
          id: "gid://shopify/InventoryItem/3",
          legacyResourceId: "3",
          sku: "TB-1",
          tracked: true,
          requiresShipping: true,
          measurement: { weight: { value: "not-a-number", unit: "KILOGRAMS" } },
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-02T00:00:00Z",
          variants: { nodes: [{ id: "gid://shopify/ProductVariant/2" }] },
        },
      },
    }));
    await expect(
      readInventoryItem(admin, "gid://shopify/InventoryItem/3"),
    ).rejects.toThrow(/weight.value must be a finite number/);
  });

  it("reads shop currencyCode for Money scalar provenance", async () => {
    const admin = createMockAdmin(() => ({
      data: { shop: { currencyCode: "USD" } },
    }));
    await expect(readShopCurrencyCode(admin)).resolves.toBe("USD");
  });

  it("rejects a string isActive instead of coercing it with Boolean()", () => {
    expect(() =>
      mapInventoryLevelNode({
        id: "gid://shopify/InventoryLevel/9",
        isActive: "false",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-02T00:00:00Z",
        location: { id: "gid://shopify/Location/2" },
        item: { id: "gid://shopify/InventoryItem/1" },
        quantities: [],
      }),
    ).toThrow(/inventoryLevel.isActive must be a boolean/);
  });

  it("rejects NaN weight values", () => {
    expect(() =>
      mapInventoryItemNode(
        {
          id: "gid://shopify/InventoryItem/3",
          legacyResourceId: "3",
          sku: "TB-1",
          tracked: true,
          requiresShipping: true,
          measurement: { weight: { value: Number.NaN, unit: "KILOGRAMS" } },
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-02T00:00:00Z",
        },
        false,
      ),
    ).toThrow(/weight.value must be a finite number/);
  });

  it("preserves unsigned legacyResourceId strings beyond JS safe integer", async () => {
    const admin = createMockAdmin(() => ({
      data: {
        product: {
          id: "gid://shopify/Product/1",
          legacyResourceId: "9007199254740993",
          title: "Trail Bottle",
          handle: "trail-bottle",
          vendor: "Example",
          productType: "Bottle",
          tags: [],
          status: "ACTIVE",
          featuredMedia: null,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-02T00:00:00Z",
        },
      },
    }));
    const product = await readProduct(admin, "gid://shopify/Product/1");
    expect(product?.legacyResourceId).toBe("9007199254740993");
    expect(String(Number("9007199254740993"))).not.toBe("9007199254740993");
  });
});

describe("PR5-F2A inventory-level pair identity", () => {
  const requested = {
    inventoryItemGid: "gid://shopify/InventoryItem/1",
    locationGid: "gid://shopify/Location/2",
  };

  function pairResponse(itemId: string | null, locationId: string | null) {
    return createMockAdmin(() => ({
      data: {
        inventoryItem: {
          id: requested.inventoryItemGid,
          inventoryLevel: {
            id: "gid://shopify/InventoryLevel/9",
            isActive: true,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-02T00:00:00Z",
            location: locationId ? { id: locationId } : null,
            item: itemId ? { id: itemId } : null,
            quantities: [],
          },
        },
      },
    }));
  }

  it("accepts an exact requested pair match", async () => {
    const admin = pairResponse(
      requested.inventoryItemGid,
      requested.locationGid,
    );
    const level = await readInventoryLevelByPair(admin, requested);
    expect(level?.identity).toEqual(requested);
  });

  it("fails closed when the response item identity differs", async () => {
    const admin = pairResponse(
      "gid://shopify/InventoryItem/888",
      requested.locationGid,
    );
    await expect(readInventoryLevelByPair(admin, requested)).rejects.toBeInstanceOf(
      InventoryLevelIdentityMismatchError,
    );
  });

  it("fails closed when the response location identity differs", async () => {
    const admin = pairResponse(
      requested.inventoryItemGid,
      "gid://shopify/Location/999",
    );
    await expect(readInventoryLevelByPair(admin, requested)).rejects.toThrow(
      /location identity/,
    );
  });

  it("fails closed when both identities differ", async () => {
    const admin = pairResponse(
      "gid://shopify/InventoryItem/888",
      "gid://shopify/Location/999",
    );
    await expect(readInventoryLevelByPair(admin, requested)).rejects.toBeInstanceOf(
      InventoryLevelIdentityMismatchError,
    );
  });

  it("permits fallback identity when the response omits item and location ids", async () => {
    const admin = pairResponse(null, null);
    const level = await readInventoryLevelByPair(admin, requested);
    expect(level?.identity).toEqual(requested);
  });
});

describe("PR5-F2A returned GID and DateTime fail-closed mapping", () => {
  it("rejects a malformed product createdAt timestamp", () => {
    expect(() =>
      mapProductNode({
        id: "gid://shopify/Product/1",
        title: "Trail Bottle",
        handle: "trail-bottle",
        vendor: "Example",
        productType: "Bottle",
        tags: [],
        status: "ACTIVE",
        createdAt: "not-a-date",
        updatedAt: "2026-01-02T00:00:00Z",
      }),
    ).toThrow(/product.createdAt must be a Shopify DateTime \/ RFC3339 timestamp/);
  });
});

describe("PR5-F2A readInventoryLevelById identity (NEW-CLAUDE-PR5F2A-S01)", () => {
  const requestedGid = "gid://shopify/InventoryLevel/111";
  const otherItemGid = "gid://shopify/InventoryItem/OTHER";
  const otherLocationGid = "gid://shopify/Location/OTHER";

  function levelFields(id?: unknown, options?: { omitId?: boolean }) {
    const node: Record<string, unknown> = {
      isActive: true,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-02T00:00:00Z",
      location: { id: otherLocationGid },
      item: { id: otherItemGid },
      quantities: [],
    };
    if (!options?.omitId) {
      node.id = id;
    }
    return node;
  }

  function byIdAdmin(inventoryLevel: Record<string, unknown> | null) {
    return createMockAdmin(() => ({
      data: { inventoryLevel },
    }));
  }

  it("succeeds when the returned InventoryLevel id equals the requested id", async () => {
    const admin = byIdAdmin(levelFields(requestedGid));
    const level = await readInventoryLevelById(admin, requestedGid);
    expect(level?.shopifyLevelGid).toBe(requestedGid);
    expect(level?.identity).toEqual({
      inventoryItemGid: otherItemGid,
      locationGid: otherLocationGid,
    });
  });

  it("fails closed when the returned InventoryLevel GID differs", async () => {
    const admin = byIdAdmin(levelFields("gid://shopify/InventoryLevel/999"));
    await expect(readInventoryLevelById(admin, requestedGid)).rejects.toBeInstanceOf(
      InventoryLevelIdentityMismatchError,
    );
    await expect(readInventoryLevelById(admin, requestedGid)).rejects.toThrow(
      /does not match requested/,
    );
  });

  it("fails closed when the returned InventoryLevel id is null", async () => {
    const admin = byIdAdmin(levelFields(null));
    await expect(readInventoryLevelById(admin, requestedGid)).rejects.toBeInstanceOf(
      InventoryLevelIdentityMismatchError,
    );
    await expect(readInventoryLevelById(admin, requestedGid)).rejects.toThrow(
      /returned identity is missing/,
    );
  });

  it("fails closed when the returned InventoryLevel id is omitted", async () => {
    const admin = byIdAdmin(levelFields(undefined, { omitId: true }));
    await expect(readInventoryLevelById(admin, requestedGid)).rejects.toBeInstanceOf(
      InventoryLevelIdentityMismatchError,
    );
    await expect(readInventoryLevelById(admin, requestedGid)).rejects.toThrow(
      /returned identity is missing/,
    );
  });

  it("fails closed when the returned InventoryLevel id is empty", async () => {
    const admin = byIdAdmin(levelFields(""));
    await expect(readInventoryLevelById(admin, requestedGid)).rejects.toBeInstanceOf(
      InventoryLevelIdentityMismatchError,
    );
  });

  it("fails closed when the returned InventoryLevel id is a non-string", async () => {
    const admin = byIdAdmin(levelFields(12345));
    await expect(readInventoryLevelById(admin, requestedGid)).rejects.toBeInstanceOf(
      InventoryLevelIdentityMismatchError,
    );
  });

  it("returns null when the top-level inventoryLevel object is null", async () => {
    const admin = byIdAdmin(null);
    await expect(readInventoryLevelById(admin, requestedGid)).resolves.toBeNull();
  });
});

describe("a direct read whose answer is not about the resource", () => {
  const id = "gid://shopify/Product/1";
  const level = { inventoryItemGid: id, locationGid: id };

  it.each([
    ["product", (admin: CatalogAdminReadClient) => readProduct(admin, id)],
    [
      "productVariant",
      (admin: CatalogAdminReadClient) => readProductVariant(admin, id),
    ],
    [
      "inventoryItem",
      (admin: CatalogAdminReadClient) => readInventoryItem(admin, id),
    ],
    ["location", (admin: CatalogAdminReadClient) => readLocation(admin, id)],
    [
      "inventoryItem",
      (admin: CatalogAdminReadClient) => readInventoryLevelByPair(admin, level),
    ],
  ])(
    "fails without %s, and is null only when Shopify says so",
    async (field, read) => {
      for (const data of [null, {}]) {
        await expect(read(createMockAdmin(() => ({ data })))).rejects.toThrow(
          `has no ${field}`,
        );
      }
      const other = { id: "gid://shopify/Product/2", inventoryLevel: null };
      await expect(
        read(createMockAdmin(() => ({ data: { [field]: other } }))),
      ).rejects.toThrow(/^resource returned identity/);
      await expect(
        read(createMockAdmin(() => ({ data: { [field]: null } }))),
      ).resolves.toBeNull();
    },
  );

  it("fails when an item is returned without its stock level", async () => {
    await expect(
      readInventoryLevelByPair(
        createMockAdmin(() => ({ data: { inventoryItem: { id } } })),
        level,
      ),
    ).rejects.toThrow("has no inventoryLevel");
  });
});
