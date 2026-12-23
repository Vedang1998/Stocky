import { describe, expect, it } from "vitest";
import { createMockAdmin } from "./__tests__/mock-admin";
import {
  readCatalogCounts,
  readExistence,
  readMayReadCatalog,
  type ExistenceRequest,
} from "./existence";

const ids = ["gid://shopify/Product/1", "gid://shopify/Product/2"];
const witnessId = "gid://shopify/Product/9";
const installation = (...handles: string[]) => ({
  accessScopes: handles.map((handle) => ({ handle })),
});
const READS = installation(
  "read_products",
  "read_inventory",
  "write_inventory",
  "read_locations",
);
const ANSWER = {
  currentAppInstallation: READS,
  witness: { id: witnessId },
  nodes: [null, { id: ids[1] }],
};

const ask = (
  data: Record<string, unknown> | null,
  request: Partial<ExistenceRequest> = {},
) =>
  readExistence(
    createMockAdmin(() => ({ data })),
    { ids, witnessId, ...request },
  );

describe("whether resources still exist", () => {
  it("answers for each id, in the order they were asked for", async () => {
    await expect(ask(ANSWER)).resolves.toEqual([false, true]);
  });

  it("asks whether items are stocked at a location", async () => {
    const admin = createMockAdmin(() => ({
      data: {
        ...ANSWER,
        nodes: [
          { id: ids[0], inventoryLevel: null },
          { id: ids[1], inventoryLevel: { id: "level" } },
        ],
      },
    }));
    await expect(
      readExistence(admin, { ids, witnessId, locationId: "location" }),
    ).resolves.toEqual([false, true]);
    expect(admin.calls[0].variables).toEqual({
      ids,
      witnessId,
      locationId: "location",
      noneSeen: false,
    });
  });

  it.each([
    ["the witness did not come back", { witness: null }, "untrusted"],
    ["another witness came back", { witness: { id: ids[0] } }, "untrusted"],
    [
      "the app may not read products any more",
      {
        currentAppInstallation: installation(
          "read_inventory",
          "read_locations",
        ),
      },
      "access_withdrawn",
    ],
    [
      "the app is not installed any more",
      { currentAppInstallation: null },
      "access_withdrawn",
    ],
  ])("says nothing when %s", async (_case, change, reason) => {
    await expect(ask({ ...ANSWER, ...change })).resolves.toBe(reason);
  });

  it.each([
    ["no data", null, {}],
    ["no app", { ...ANSWER, currentAppInstallation: undefined }, {}],
    ["no witness", { ...ANSWER, witness: undefined }, {}],
    ["no nodes", { ...ANSWER, nodes: undefined }, {}],
    ["too few nodes", { ...ANSWER, nodes: [null] }, {}],
    ["another resource", { ...ANSWER, nodes: [{ id: ids[1] }, null] }, {}],
    ["no count", ANSWER, { noneSeen: "products" as const }],
    [
      "an item without its stock level",
      { ...ANSWER, nodes: [{ id: ids[0] }, null] },
      { locationId: "location" },
    ],
  ])("fails on an answer with %s", async (_case, data, request) => {
    await expect(ask(data, request)).rejects.toThrow();
  });

  it.each([
    ["products", { productsCount: { count: 0 } }, true],
    ["products", { productsCount: { count: 1 } }, false],
    ["products", { productsCount: null }, false],
    ["variants", { productVariantsCount: { count: 0 } }, true],
    ["variants", { productVariantsCount: { count: 1 } }, false],
    ["levels", { location: { inventoryLevels: { nodes: [] } } }, true],
    ["levels", { location: null }, false],
    ["levels", { location: { inventoryLevels: { nodes: [{}] } } }, false],
  ] as const)(
    "when the sync saw no %s, and Shopify says %j: trusts the answers: %s",
    async (noneSeen, change, trusted) => {
      const answer = await ask({ ...ANSWER, ...change }, { noneSeen });
      expect(answer).toEqual(trusted ? [false, true] : "untrusted");
    },
  );
});

describe("what the app may read", () => {
  it.each([
    [READS, true],
    [installation("write_products", "write_inventory", "read_locations"), true],
    [installation("read_products", "read_inventory"), false],
    [null, false],
  ])("%j: %s", async (currentAppInstallation, allowed) => {
    await expect(
      readMayReadCatalog(
        createMockAdmin(() => ({ data: { currentAppInstallation } })),
      ),
    ).resolves.toBe(allowed);
  });
});

describe("Shopify's own counts", () => {
  const count = (value: number, precision = "EXACT") => ({
    count: value,
    precision,
  });

  it("are used when they are exact", async () => {
    const read = (change: object = {}) =>
      readCatalogCounts(
        createMockAdmin(() => ({
          data: {
            productsCount: count(2),
            productVariantsCount: count(20_000),
            locationsCount: count(1),
            ...change,
          },
        })),
      );
    await expect(read()).resolves.toEqual({
      products: 2,
      variants: 20_000,
      locations: 1,
    });
    for (const kind of ["products", "productVariants", "locations"]) {
      await expect(
        read({ [`${kind}Count`]: count(10_000, "AT_LEAST") }),
      ).resolves.toBeNull();
    }
  });
});
