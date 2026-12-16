/**
 * A count of one vendor, product type, collection or tag: what the new count
 * form's choice means, how it is named, and what is asked of the catalog.
 * The same reads run against PostgreSQL in
 * scripts/tenant-enforcement/tests/stocktake-workflow.test.ts.
 */
import { describe, expect, it, vi } from "vitest";
import {
  MAX_SELECTION_CHOICES,
  MAX_SELECTION_VALUE_LENGTH,
  readCountScopeChoice,
  selectionLabel,
  selectionOptionValue,
} from "./stocktakes/stocktake-selection";
import {
  findSelectedItems,
  listCountSelectionChoices,
} from "./stocktakes/stocktake-selection.server";

const product = (n: number) => `gid://shopify/Product/${n}`;
const variant = (n: number) => `gid://shopify/ProductVariant/${n}`;
const SUMMER = "gid://shopify/Collection/501";

describe("What the new count form's choice means", () => {
  it("is a full count when nothing or everything is chosen", () => {
    expect(readCountScopeChoice("", "")).toEqual({
      scope: "FULL",
      selection: null,
    });
    expect(readCountScopeChoice("FULL", "left over")).toEqual({
      scope: "FULL",
      selection: null,
    });
  });

  it("is a partial count that starts empty for the items scanned or added", () => {
    expect(readCountScopeChoice("PARTIAL", "left over")).toEqual({
      scope: "PARTIAL",
      selection: null,
    });
  });

  it("reads the vendor, product type or collection from the option, whatever the name holds", () => {
    expect(readCountScopeChoice("VENDOR:Acme", "")).toEqual({
      scope: "PARTIAL",
      selection: { kind: "VENDOR", value: "Acme" },
    });
    expect(readCountScopeChoice("PRODUCT_TYPE:Wine: red & white", "")).toEqual({
      scope: "PARTIAL",
      selection: { kind: "PRODUCT_TYPE", value: "Wine: red & white" },
    });
    expect(readCountScopeChoice(`COLLECTION:${SUMMER}`, "")).toEqual({
      scope: "PARTIAL",
      selection: { kind: "COLLECTION", value: SUMMER },
    });
  });

  it("round-trips every option the form writes", () => {
    for (const selection of [
      { kind: "VENDOR", value: "TAG" },
      { kind: "PRODUCT_TYPE", value: "FULL" },
      { kind: "COLLECTION", value: SUMMER },
    ] as const) {
      expect(
        readCountScopeChoice(selectionOptionValue(selection), "x"),
      ).toEqual({ scope: "PARTIAL", selection });
    }
  });

  it("takes the tag from the tag field, without the spaces around it", () => {
    expect(readCountScopeChoice("TAG", "  clearance ")).toEqual({
      scope: "PARTIAL",
      selection: { kind: "TAG", value: "clearance" },
    });
  });

  it("is nothing when the tag option has no tag, or a tag comes in the option itself", () => {
    expect(readCountScopeChoice("TAG", "")).toBeNull();
    expect(readCountScopeChoice("TAG", "   ")).toBeNull();
    expect(readCountScopeChoice("TAG:clearance", "")).toBeNull();
  });

  it("is nothing for a kind the form does not offer, a kind without a name, or a name too long to be one", () => {
    expect(readCountScopeChoice("EVERYTHING", "")).toBeNull();
    expect(readCountScopeChoice("SUPPLIER:Acme", "")).toBeNull();
    expect(readCountScopeChoice("VENDOR", "")).toBeNull();
    expect(readCountScopeChoice("VENDOR:", "")).toBeNull();
    expect(readCountScopeChoice("VENDOR:   ", "")).toBeNull();
    expect(readCountScopeChoice("full", "")).toBeNull();
    const longest = "v".repeat(MAX_SELECTION_VALUE_LENGTH);
    expect(readCountScopeChoice(`VENDOR:${longest}`, "")).not.toBeNull();
    expect(readCountScopeChoice(`VENDOR:${longest}v`, "")).toBeNull();
    expect(readCountScopeChoice("TAG", `${longest}v`)).toBeNull();
  });

  it("is nothing for a value no catalog name can be: a control character or half a character", () => {
    expect(readCountScopeChoice("TAG", "cel\u0000lar")).toBeNull();
    expect(readCountScopeChoice("VENDOR:Ac\u0000me", "")).toBeNull();
    expect(readCountScopeChoice("TAG", "cel\tlar")).toBeNull();
    expect(readCountScopeChoice("TAG", "cellar\uD83C")).toBeNull();
    expect(readCountScopeChoice("COLLECTION:\uDF77x", "")).toBeNull();
    // A whole emoji and letters of any script are names like any other.
    expect(readCountScopeChoice("TAG", "cellar \u{1F377}")).toEqual({
      scope: "PARTIAL",
      selection: { kind: "TAG", value: "cellar \u{1F377}" },
    });
    expect(readCountScopeChoice("VENDOR:Weingut Müller 酒", "")).toEqual({
      scope: "PARTIAL",
      selection: { kind: "VENDOR", value: "Weingut Müller 酒" },
    });
  });

  it("names a selection the way the merchant would", () => {
    expect(selectionLabel("VENDOR", "Acme")).toBe("vendor Acme");
    expect(selectionLabel("PRODUCT_TYPE", "Wine")).toBe("product type Wine");
    expect(selectionLabel("COLLECTION", "Summer")).toBe("collection Summer");
    expect(selectionLabel("TAG", "clearance")).toBe("tag clearance");
  });
});

describe("The choices the new count form offers", () => {
  function catalog(input: {
    vendors?: Array<string | null>;
    productTypes?: Array<string | null>;
    memberships?: Array<[id: string, title: string]>;
  }) {
    const groupProducts = vi.fn(async (query: { by: string[] }) =>
      (query.by[0] === "vendor"
        ? (input.vendors ?? [])
        : (input.productTypes ?? [])
      ).map((value) => ({ [query.by[0]]: value })),
    );
    const groupMemberships = vi.fn(async () =>
      (input.memberships ?? []).map(([id, title]) => ({
        shopifyCollectionGid: id,
        collectionTitleSnapshot: title,
      })),
    );
    return {
      groupProducts,
      groupMemberships,
      db: {
        shopifyProductFact: { groupBy: groupProducts },
        shopifyProductCollectionMembership: { groupBy: groupMemberships },
      } as never,
    };
  }

  it("asks for the vendors and types of products still in Shopify, by name, one more than it lists", async () => {
    const { db, groupProducts, groupMemberships } = catalog({});

    await listCountSelectionChoices(db);

    expect(groupProducts).toHaveBeenCalledWith({
      by: ["vendor"],
      where: { existenceState: "LIVE", vendor: { not: null } },
      orderBy: { vendor: "asc" },
      take: MAX_SELECTION_CHOICES + 1,
    });
    expect(groupProducts).toHaveBeenCalledWith({
      by: ["productType"],
      where: { existenceState: "LIVE", productType: { not: null } },
      orderBy: { productType: "asc" },
      take: MAX_SELECTION_CHOICES + 1,
    });
    expect(groupMemberships).toHaveBeenCalledWith(
      expect.objectContaining({
        by: ["shopifyCollectionGid", "collectionTitleSnapshot"],
        take: MAX_SELECTION_CHOICES + 1,
      }),
    );
  });

  it("leaves out products without a vendor or type, and lists a renamed collection once", async () => {
    const { db } = catalog({
      vendors: ["", "Acme", null, "Beta"],
      productTypes: ["", "Wine"],
      memberships: [
        [SUMMER, "Summer"],
        [SUMMER, "Summer wines"],
        ["gid://shopify/Collection/502", "Winter"],
      ],
    });

    expect(await listCountSelectionChoices(db)).toEqual({
      vendors: ["Acme", "Beta"],
      productTypes: ["Wine"],
      collections: [
        { id: SUMMER, title: "Summer" },
        { id: "gid://shopify/Collection/502", title: "Winter" },
      ],
      truncated: false,
    });
  });

  it("lists at most its limit of each kind and says that a list was cut", async () => {
    const many = Array.from(
      { length: MAX_SELECTION_CHOICES + 1 },
      (_, n) => `Vendor ${String(n).padStart(4, "0")}`,
    );
    const { db } = catalog({ vendors: many, productTypes: ["Wine"] });

    const choices = await listCountSelectionChoices(db);

    expect(choices.vendors).toHaveLength(MAX_SELECTION_CHOICES);
    expect(choices.vendors.at(-1)).toBe("Vendor 0499");
    expect(choices.productTypes).toEqual(["Wine"]);
    expect(choices.truncated).toBe(true);
  });
});

describe("Which items a selection covers", () => {
  function catalog(input: {
    products?: string[];
    liveProducts?: string[];
    members?: Array<[productId: string, title: string]>;
    variantsOf?: Record<string, string[]>;
  }) {
    const findProducts = vi.fn(
      async (query: { where: { shopifyGid?: { in: string[] } } }) => {
        const asked = query.where.shopifyGid?.in;
        const rows = asked
          ? asked.filter((id) => (input.liveProducts ?? []).includes(id))
          : (input.products ?? []);
        return rows.map((shopifyGid) => ({ shopifyGid }));
      },
    );
    const findMembers = vi.fn(async () =>
      (input.members ?? []).map(([shopifyProductGid, title]) => ({
        shopifyProductGid,
        collectionTitleSnapshot: title,
      })),
    );
    const findVariants = vi.fn(
      async (query: { where: { shopifyProductGid: { in: string[] } } }) =>
        query.where.shopifyProductGid.in.flatMap((id) =>
          (input.variantsOf?.[id] ?? []).map((shopifyGid) => ({ shopifyGid })),
        ),
    );
    return {
      findProducts,
      findMembers,
      findVariants,
      db: {
        shopifyProductFact: { findMany: findProducts },
        shopifyProductCollectionMembership: { findMany: findMembers },
        shopifyVariantFact: { findMany: findVariants },
      } as never,
    };
  }

  it.each([
    ["VENDOR", { vendor: "Acme" }],
    ["PRODUCT_TYPE", { productType: "Acme" }],
    ["TAG", { tags: { has: "Acme" } }],
  ] as const)(
    "asks for the live products of the %s and their live variants",
    async (kind, where) => {
      const { db, findProducts, findVariants } = catalog({
        products: [product(1), product(2)],
        variantsOf: {
          [product(1)]: [variant(11), variant(12)],
          [product(2)]: [variant(21)],
        },
      });

      const selected = await findSelectedItems(db, { kind, value: "Acme" });

      expect(findProducts).toHaveBeenCalledWith({
        where: { ...where, existenceState: "LIVE" },
        select: { shopifyGid: true },
      });
      expect(findVariants).toHaveBeenCalledWith({
        where: {
          shopifyProductGid: { in: [product(1), product(2)] },
          existenceState: "LIVE",
        },
        select: { shopifyGid: true },
      });
      expect([...selected.variantIds]).toEqual([
        variant(11),
        variant(12),
        variant(21),
      ]);
    },
  );

  it("takes a collection's products that are still in Shopify and names it by its title", async () => {
    const { db, findMembers, findProducts } = catalog({
      members: [
        [product(1), "Summer wines"],
        [product(2), "Summer wines"],
      ],
      liveProducts: [product(2)],
      variantsOf: { [product(1)]: [variant(11)], [product(2)]: [variant(21)] },
    });

    const selected = await findSelectedItems(db, {
      kind: "COLLECTION",
      value: SUMMER,
    });

    expect(findMembers).toHaveBeenCalledWith(
      expect.objectContaining({ where: { shopifyCollectionGid: SUMMER } }),
    );
    expect(findProducts).toHaveBeenCalledWith({
      where: {
        shopifyGid: { in: [product(1), product(2)] },
        existenceState: "LIVE",
      },
      select: { shopifyGid: true },
    });
    expect(selected.label).toBe("collection Summer wines");
    expect([...selected.variantIds]).toEqual([variant(21)]);
  });

  it("covers nothing, and asks for no variant, when no product matches", async () => {
    const { db, findVariants } = catalog({});

    expect(await findSelectedItems(db, { kind: "TAG", value: "none" })).toEqual(
      { label: "tag none", variantIds: new Set() },
    );
    expect(
      await findSelectedItems(db, { kind: "COLLECTION", value: SUMMER }),
    ).toEqual({ label: `collection ${SUMMER}`, variantIds: new Set() });
    expect(findVariants).not.toHaveBeenCalled();
  });

  it("looks a large vendor's variants up in several queries", async () => {
    const { db, findVariants } = catalog({
      products: Array.from({ length: 4_500 }, (_, n) => product(n)),
    });

    await findSelectedItems(db, { kind: "VENDOR", value: "Acme" });

    expect(
      findVariants.mock.calls.map(
        ([query]) => query.where.shopifyProductGid.in.length,
      ),
    ).toEqual([2_000, 2_000, 500]);
  });
});
