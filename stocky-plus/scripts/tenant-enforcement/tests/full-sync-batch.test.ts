/**
 * A full sync stores its facts a batch at a time. The same history is played
 * into two shops, one through the batch path and one row by row, and both must
 * end up the same.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { Client } from "pg";
import { applyCanonicalFacts } from "../../../app/lib/catalog-facts/apply";
import type { CanonicalApplyDb } from "../../../app/lib/catalog-facts/apply/sql";
import {
  QUANTITY_NAMES,
  type CanonicalFactIdentity,
  type CanonicalObservation,
} from "../../../app/lib/catalog-facts/apply/types";
import { getRuntimeClient } from "../connection";
import { ENFORCEMENT_CONTEXT_VERSION } from "../manifest";
import { resetSchemaAndApplyEnforcement } from "./helpers";

const KINDS = [
  "Product",
  "ProductVariant",
  "InventoryItem",
  "Location",
  "InventoryLevel",
] as const;
type Kind = (typeof KINDS)[number];

const FACT_TABLE: Record<Kind, string> = {
  Product: "ShopifyProductFact",
  ProductVariant: "ShopifyVariantFact",
  InventoryItem: "ShopifyInventoryItemFact",
  Location: "ShopifyLocationFact",
  InventoryLevel: "ShopifyInventoryLevelFact",
};
/** Set by the database clock, so only whether they moved can be compared. */
const CLOCK_COLUMNS = ["appliedAt", "lastRefreshedAt", "updatedAt"];
const ROUNDS = 14;

type Unowned<T> = T extends unknown ? Omit<T, "shopId"> : never;
type Target = Unowned<CanonicalFactIdentity>;
type Seen = Omit<CanonicalObservation, "identity"> & { target: Target };

function targetsOf(kind: Kind): Target[] {
  const ids = kind === "Location" ? [1, 2, 3] : [1, 2, 3, 4, 5, 6];
  if (kind !== "InventoryLevel") {
    return ids.map((id) => ({
      resourceKind: kind,
      shopifyGid: `gid://shopify/${kind}/${id}`,
    }));
  }
  return ids.flatMap((item) =>
    [1, 2, 3].map((location) => ({
      resourceKind: kind,
      inventoryItemGid: `gid://shopify/InventoryItem/${item}`,
      locationGid: `gid://shopify/Location/${location}`,
    })),
  );
}

/** Repeatable, so that a failure can be looked at again. */
function randomFrom(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(items: readonly T[]): T =>
    items[Math.floor(next() * items.length)]!;
  return { chance: (share: number) => next() < share, pick };
}
type Random = ReturnType<typeof randomFrom>;

const TIMES = [
  null,
  new Date("2026-08-01T00:00:00.000Z"),
  new Date("2026-08-02T03:04:05.678Z"),
  new Date("2026-08-03T00:00:00.000Z"),
];
const TEXTS = [
  "Plain",
  'Quoted "text", back\\slash, {brace}, null',
  "Emoji 🧵 and é",
];

function attributesOf(
  kind: Kind,
  target: Target,
  random: Random,
): CanonicalObservation["attributes"] {
  const { pick, chance } = random;
  const text = () => pick(TEXTS);
  const optional = () => (chance(0.4) ? null : pick(TEXTS));
  const parent =
    "shopifyGid" in target ? target.shopifyGid.split("/").pop() : "";
  switch (kind) {
    case "Product":
      return {
        title: text(),
        handle: "handle",
        vendor: optional(),
        productType: optional(),
        tags: pick([[], ["one"], ["one", 'two, "three"', "{}"]]),
        status: pick(["ACTIVE", "DRAFT"] as const),
        featuredMediaUrl: null,
      };
    case "ProductVariant":
      return {
        shopifyProductGid: `gid://shopify/Product/${parent}`,
        title: text(),
        displayName: optional(),
        selectedOptions: [{ name: "Size", value: text() }],
        sku: optional(),
        barcode: null,
        priceAmount: pick(["10.00", "10.123456", "99999999999999.99"]),
        compareAtPriceAmount: pick([null, "12.5"]),
        currencyCode: "USD",
        position: pick([null, 1, 2]),
      };
    case "InventoryItem":
      return {
        shopifyVariantGid: `gid://shopify/ProductVariant/${parent}`,
        sku: optional(),
        tracked: chance(0.5),
        requiresShipping: true,
        weightValue: pick([null, "0.25"]),
        weightUnit: pick([null, "KILOGRAMS"]),
        unitCostAmount: pick([null, "3.333333"]),
        unitCostCurrencyCode: "USD",
        unitCostAccess: pick(["PRESENT", "NULL"] as const),
      };
    case "Location":
      return {
        name: text(),
        isActive: chance(0.7),
        deactivatedAt: pick(TIMES),
        fulfillsOnlineOrders: chance(0.5),
        shipsInventory: true,
        isFulfillmentService: false,
        hasActiveInventory: true,
        address1: optional(),
        city: null,
        provinceCode: null,
        countryCode: "US",
        zip: null,
      };
    case "InventoryLevel":
      return {
        shopifyInventoryLevelGid: "gid://shopify/InventoryLevel/1",
        isActive: chance(0.7),
        quantities: QUANTITY_NAMES.filter(() => chance(0.7)).map((name) => ({
          name,
          quantity: pick([null, 0, 5, -3]),
          shopifyUpdatedAt: pick(TIMES),
        })),
      };
  }
}

class Shop {
  queries = 0;
  private clocks = new Map<string, string>();

  constructor(
    readonly id: string,
    private readonly client: Client,
    /** One observation of another kind makes a batch go row by row. */
    private readonly rowByRow: boolean,
  ) {}

  private db: CanonicalApplyDb = {
    $queryRaw: async (strings, ...values) => {
      this.queries += 1;
      const query = Prisma.sql(strings, ...values);
      const result = await this.client.query(
        query.text,
        query.values as unknown[],
      );
      return result.rows;
    },
  };

  async inTransaction<T>(work: () => Promise<T>): Promise<T> {
    await this.client.query("BEGIN");
    try {
      await this.client.query(
        `SELECT set_config('stocky.current_shop_id', $1, true),
                set_config('stocky.tenant_context_version', $2, true)`,
        [this.id, ENFORCEMENT_CONTEXT_VERSION],
      );
      const result = await work();
      await this.client.query("COMMIT");
      return result;
    } catch (error) {
      await this.client.query("ROLLBACK");
      throw error;
    }
  }

  async startRead(token: string, target: Target, gen: bigint, leaseMs: number) {
    await this.inTransaction(() =>
      this.client.query(
        `INSERT INTO "CatalogObservationInFlight" (
           id, "shopId", "resourceKind", "shopifyGid", "inventoryItemGid",
           "locationGid", "observationRequestGen", "leaseDurationMs",
           "leaseExpiresAt", "lifecycleState", "createdAt", "updatedAt"
         ) VALUES ($1, $2, $3::"CatalogResourceKind", $4, $5, $6, $7, $8,
           TIMESTAMPTZ '1970-01-01', 'ACTIVE', clock_timestamp(), clock_timestamp())`,
        [
          `${this.id}-${token}`,
          this.id,
          target.resourceKind,
          "shopifyGid" in target ? target.shopifyGid : null,
          "inventoryItemGid" in target ? target.inventoryItemGid : null,
          "locationGid" in target ? target.locationGid : null,
          gen.toString(),
          leaseMs,
        ],
      ),
    );
  }

  /** What came of it, without the ids that differ between the shops. */
  async apply(seen: readonly Seen[]) {
    const observations = seen.map(({ target, ...rest }) => ({
      ...rest,
      ...("observationToken" in rest
        ? { observationToken: `${this.id}-${String(rest.observationToken)}` }
        : {}),
      identity: { ...target, shopId: this.id },
    })) as CanonicalObservation[];
    const first = observations[0]!;
    if (this.rowByRow && first.observationKind === "full_sync") {
      const isProduct = first.identity.resourceKind === "Product";
      const target: Target = {
        resourceKind: isProduct ? "Location" : "Product",
        shopifyGid: `gid://shopify/${isProduct ? "Location" : "Product"}/other`,
      };
      observations.push({
        ...first,
        identity: { ...target, shopId: this.id },
        attributes: attributesOf(target.resourceKind, target, randomFrom(1)),
      } as CanonicalObservation);
    }
    try {
      const { results, abandonedBlockerTokens } = await this.inTransaction(() =>
        applyCanonicalFacts(this.db, { shopId: this.id, observations }),
      );
      return {
        results: results
          .filter(
            ({ identity }) => !JSON.stringify(identity).includes("/other"),
          )
          .map(({ identity, factId, ...result }) => ({
            ...result,
            of: Object.values({ ...identity, shopId: "" }).join(" "),
            stored: factId != null,
          }))
          .sort((a, b) => (a.of < b.of ? -1 : 1)),
        abandoned: abandonedBlockerTokens
          .map((token) => token.replace(this.id, ""))
          .sort(),
      };
    } catch (error) {
      return { failed: (error as Error).name };
    }
  }

  async facts(kind: Kind) {
    const { rows } = await this.client.query<Record<string, unknown>>(
      `SELECT * FROM "${FACT_TABLE[kind]}" WHERE "shopId" = $1`,
      [this.id],
    );
    return rows
      .map(({ id, ...row }) => {
        delete row.shopId;
        delete row.createdAt;
        const moved = CLOCK_COLUMNS.filter((column) => {
          const key = `${String(id)}:${column}`;
          const at = String((row[column] as Date).getTime());
          delete row[column];
          const changed = this.clocks.get(key) !== at;
          this.clocks.set(key, at);
          return changed;
        });
        return { ...row, moved };
      })
      .filter((row) => !JSON.stringify(row).includes("/other"))
      .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  }

  /** Says of all facts that their copy for the rest of the app is up to date. */
  async finishCopies(kind: Kind) {
    await this.inTransaction(() =>
      this.client.query(
        `UPDATE "${FACT_TABLE[kind]}"
         SET "compatibilityProjectionState" = 'HEALTHY' WHERE "shopId" = $1`,
        [this.id],
      ),
    );
  }

  async reads() {
    const { rows } = await this.client.query<Record<string, unknown>>(
      `SELECT id, "lifecycleState", "observationResponseGen"
       FROM "CatalogObservationInFlight" WHERE "shopId" = $1`,
      [this.id],
    );
    return rows
      .map((row) => ({ ...row, id: String(row.id).replace(this.id, "") }))
      .sort((a, b) => (a.id < b.id ? -1 : 1));
  }
}

describe("A full sync stored a batch at a time", () => {
  let prisma: PrismaClient;
  const clients: Client[] = [];

  beforeAll(async () => {
    ({ prisma } = await resetSchemaAndApplyEnforcement());
  }, 600_000);

  afterAll(async () => {
    await Promise.all(clients.map((client) => client.end()));
    await prisma?.$disconnect();
  });

  async function openShop(name: string, rowByRow: boolean) {
    const { id } = await prisma.shop.create({
      data: { myshopifyDomain: `${name}.myshopify.com` },
    });
    const client = await getRuntimeClient();
    clients.push(client);
    await client.query(
      `SELECT set_config('stocky.current_shop_id', $1, false),
              set_config('stocky.tenant_context_version', $2, false)`,
      [id, ENFORCEMENT_CONTEXT_VERSION],
    );
    return new Shop(id, client, rowByRow);
  }

  it.each([1, 2, 3])(
    "leaves the same facts as storing them one by one (history %i)",
    async (seed) => {
      const random = randomFrom(seed);
      const renames = randomFrom(-seed);
      const batch = await openShop(`full-sync-batch-${seed}`, false);
      const single = await openShop(`full-sync-single-${seed}`, true);
      const both = async <T>(play: (shop: Shop) => Promise<T>) => {
        const [ofBatch, ofSingle] = [await play(batch), await play(single)];
        expect(ofBatch).toEqual(ofSingle);
        return ofBatch;
      };
      const seen = new Set<string>();
      const lastVariant = new Map<
        string,
        Pick<Seen, "shopifyUpdatedAt" | "attributes">
      >();
      let generation = 0n;
      let reads = 0;

      for (let round = 1; round <= ROUNDS; round++) {
        for (const kind of KINDS) {
          const existenceObservedAt = new Date(Date.UTC(2026, 8, round));
          /** Webhook reads that end before, around or after the start. */
          const fence = (generation += 10n);
          generation += 10n;
          for (const target of targetsOf(kind)) {
            // At first only for levels, so that every parent exists.
            if (round === 1 && kind !== "InventoryLevel") continue;
            if (!random.chance(0.35)) continue;
            const token = `read-${(reads += 1)}`;
            const requestGen = fence + BigInt(random.pick([-5, -4, -3, 2]));
            const responseGen = requestGen + BigInt(random.pick([1, 5]));
            const fate = random.pick([
              ...["done", "done", "done", "done", "done"],
              ...["running", "lost", "lost"],
            ]);
            await both((shop) =>
              shop.startRead(
                token,
                target,
                requestGen,
                fate === "lost" ? 1 : 600_000,
              ),
            );
            if (fate !== "done") continue;
            const live = random.chance(0.8);
            const direct = {
              observationKind: "direct",
              observationToken: token,
              observationRequestGen: requestGen,
              observationResponseGen: responseGen,
              target,
              existenceKind: live ? "LIVE_REFETCH" : "ABSENT_CONFIRMED_QUERY",
              existenceObservedAt,
              sourceKind: "INCREMENTAL_REFETCH",
              ...(live
                ? {
                    shopifyUpdatedAt: random.pick(TIMES),
                    attributes: attributesOf(kind, target, random),
                  }
                : {}),
            } as Seen;
            await both((shop) => shop.apply([direct]));
          }

          const observations = targetsOf(kind)
            .filter(() =>
              round === 1 && kind !== "InventoryLevel"
                ? true
                : random.chance(0.7),
            )
            .map(
              (target) =>
                ({
                  observationKind: "full_sync",
                  fenceGeneration: fence,
                  epochId: `epoch-${round}`,
                  target,
                  existenceKind: "LIVE_FULL_SYNC_PRESENT",
                  existenceObservedAt,
                  shopifyCreatedAt: random.pick(TIMES),
                  shopifyUpdatedAt: random.pick(TIMES),
                  shopifyLegacyResourceId: "1",
                  ingestBatchId: `batch-${round}`,
                  sourceKind: "FULL_SYNC",
                  attributes: attributesOf(kind, target, random),
                }) as Seen,
            );
          if (kind === "ProductVariant") {
            // A renamed product: its variants differ in their name alone.
            for (const observation of observations) {
              const variant = JSON.stringify(observation.target);
              const last = lastVariant.get(variant);
              if (last && renames.chance(0.4)) {
                Object.assign(observation, last, {
                  attributes: {
                    ...last.attributes,
                    displayName: `Renamed ${round}`,
                  },
                });
              }
              const { shopifyUpdatedAt, attributes } = observation;
              lastVariant.set(variant, { shopifyUpdatedAt, attributes });
            }
          }
          const applied = await both((shop) => shop.apply(observations));
          for (const { outcome, diagnosticState } of applied.results ?? []) {
            seen.add(outcome).add(String(diagnosticState));
          }
          if (applied.abandoned?.length) seen.add("abandoned");
          const facts = await both((shop) => shop.facts(kind));
          if (JSON.stringify(facts).includes(`"Renamed ${round}"`)) {
            seen.add("renamed");
          }
          await both((shop) => shop.reads());
          await both((shop) => shop.finishCopies(kind));
        }
      }
      // The history went through more than the easy cases.
      expect([...seen]).toEqual(
        expect.arrayContaining(["applied", "null", "abandoned", "renamed"]),
      );
      expect(seen.size).toBeGreaterThan(5);
    },
    120_000,
  );

  it.each([
    ["a batch", false],
    ["one by one", true],
  ])(
    "stores text that PostgreSQL has no character for, and knows it again (%s)",
    async (_way, rowByRow) => {
      const shop = await openShop(`full-sync-text-${rowByRow}`, rowByRow);
      const target = targetsOf("Product")[0]!;
      const attributes = {
        ...attributesOf("Product", target, randomFrom(1)),
        title: "Half an emoji \ud83e",
        tags: ["Whole 🧵", "Half \ud83e"],
      };
      const sync = (epoch: number) =>
        shop.apply([
          {
            observationKind: "full_sync",
            fenceGeneration: BigInt(epoch),
            epochId: `epoch-${epoch}`,
            target,
            existenceKind: "LIVE_FULL_SYNC_PRESENT",
            existenceObservedAt: TIMES[1]!,
            shopifyUpdatedAt: TIMES[1]!,
            sourceKind: "FULL_SYNC",
            attributes,
          } as Seen,
        ]);
      for (const epoch of [1, 2]) {
        expect((await sync(epoch)).results).toMatchObject([
          { outcome: "applied", diagnosticState: null, stored: true },
        ]);
        expect(await shop.facts("Product")).toMatchObject([
          {
            title: "Half an emoji \ufffd",
            tags: ["Whole 🧵", "Half \ufffd"],
            attributeFreshnessState: "ORDERED",
          },
        ]);
      }
    },
  );

  it("asks the database as often for 18 stock levels as for 2", async () => {
    const shop = await openShop("full-sync-queries", false);
    const sync = (kind: Kind, count: number, epoch: number) => {
      const random = randomFrom(epoch);
      return shop.apply(
        targetsOf(kind)
          .slice(0, count)
          .map(
            (target) =>
              ({
                observationKind: "full_sync",
                fenceGeneration: BigInt(epoch),
                epochId: `epoch-${epoch}`,
                target,
                existenceKind: "LIVE_FULL_SYNC_PRESENT",
                existenceObservedAt: TIMES[1],
                shopifyUpdatedAt: new Date(Date.UTC(2026, 8, epoch)),
                sourceKind: "FULL_SYNC",
                attributes: attributesOf(kind, target, random),
              }) as Seen,
          ),
      );
    };
    for (const kind of KINDS.slice(0, 4)) await sync(kind, 6, 1);
    const counted = async (count: number, epoch: number) => {
      shop.queries = 0;
      const { results } = await sync("InventoryLevel", count, epoch);
      expect(results).toHaveLength(count);
      return shop.queries;
    };

    const added = [await counted(2, 2), await counted(18, 3)];
    const changed = [await counted(2, 4), await counted(18, 5)];
    // The second round adds 16 levels and changes 2, so it writes both ways.
    expect(added[1]! - added[0]!).toBe(2);
    expect(changed[1]).toBe(changed[0]);
    expect(changed[1]).toBeLessThanOrEqual(12);
  });
});
