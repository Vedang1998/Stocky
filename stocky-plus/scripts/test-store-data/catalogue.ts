import { createRandom, type Random } from "./random";

/**
 * Synthetic catalogue for stocky-test-store: a believable home, kitchen and
 * outdoor shop with twelve made-up suppliers. Everything is derived from a
 * fixed seed, so the daily sales run can rebuild the same list and match it to
 * Shopify by SKU.
 */

export const SAMPLE_TAG = "propo-sample";
const CATALOGUE_SEED = "propo-test-store-catalogue-v1";
const PRODUCTS_PER_VENDOR = 25;
/** The run reads variants one page per product; the catalogue must stay within it. */
export const MAX_VARIANTS_PER_PRODUCT = 12;

type OptionScheme = { name: string; values: string[]; priceStep: number }[];

type VendorSpec = {
  name: string;
  skuPrefix: string;
  productType: string;
  descriptors: string[];
  items: string[];
  options: OptionScheme;
  price: [number, number];
  /** Units a typical buyer takes at once; consumables sell in multiples. */
  consumable: boolean;
  /** Restocked by the simulation itself; the other suppliers are left for ProPo purchase orders. */
  selfRestocked: boolean;
};

const VENDORS: VendorSpec[] = [
  {
    name: "Northfield Coffee Roasters",
    skuPrefix: "NFC",
    productType: "Coffee",
    descriptors: ["Morning", "Highland", "Dark Harbor", "Velvet", "Sunrise", "Old Mill", "Campfire", "Copper Kettle", "Single Origin", "House"],
    items: ["Blend", "Espresso Roast", "Decaf", "Cold Brew Blend", "French Roast", "Breakfast Roast", "Colombia", "Ethiopia", "Guatemala", "Sumatra"],
    options: [
      { name: "Size", values: ["12 oz", "2 lb"], priceStep: 14 },
      { name: "Grind", values: ["Whole Bean", "Ground"], priceStep: 0 },
    ],
    price: [13, 19],
    consumable: true,
    selfRestocked: true,
  },
  {
    name: "Harbor & Pine Candle Co.",
    skuPrefix: "HPC",
    productType: "Candles",
    descriptors: ["Cedar", "Sea Salt", "Fig", "Amber", "Lavender", "Smoked Vanilla", "Birch", "Citrus Grove", "Balsam", "Tobacco Leaf"],
    items: ["Soy Candle", "Tin Candle", "Wood Wick Candle", "Reed Diffuser", "Room Spray"],
    options: [{ name: "Size", values: ["8 oz", "16 oz"], priceStep: 12 }],
    price: [18, 28],
    consumable: false,
    selfRestocked: false,
  },
  {
    name: "Ridgeline Outfitters",
    skuPrefix: "RLO",
    productType: "Outdoor Gear",
    descriptors: ["Trail", "Summit", "Basecamp", "Alpine", "Canyon"],
    items: ["Water Bottle", "Headlamp", "Daypack", "Camp Mug", "Trekking Poles", "Dry Bag", "Picnic Blanket", "Hammock", "First Aid Kit", "Camp Lantern"],
    options: [{ name: "Color", values: ["Slate", "Forest", "Ember"], priceStep: 0 }],
    price: [16, 89],
    consumable: false,
    selfRestocked: false,
  },
  {
    name: "Saltmarsh Linen",
    skuPrefix: "SML",
    productType: "Bath & Bedding",
    descriptors: ["Washed", "Waffle", "Organic", "Stonewashed", "Coastal"],
    items: ["Bath Towel", "Hand Towel", "Pillowcase Set", "Duvet Cover", "Throw Blanket", "Bath Mat", "Robe", "Sheet Set", "Tea Towel Set", "Napkin Set"],
    options: [{ name: "Color", values: ["Natural", "Sage", "Fog", "Clay"], priceStep: 0 }],
    price: [14, 129],
    consumable: false,
    selfRestocked: true,
  },
  {
    name: "Copperleaf Kitchen",
    skuPrefix: "CLK",
    productType: "Kitchen",
    descriptors: ["Copper", "Cast Iron", "Walnut", "Stainless", "Ceramic"],
    items: ["Skillet", "Saucepan", "Cutting Board", "Chef Knife", "Utensil Set", "Mixing Bowl Set", "Measuring Cups", "Dutch Oven", "Serving Tray", "Spice Rack"],
    options: [],
    price: [12, 149],
    consumable: false,
    selfRestocked: false,
  },
  {
    name: "Little Meadow Kids",
    skuPrefix: "LMK",
    productType: "Toys",
    descriptors: ["Wooden", "Rainbow", "Woodland", "Ocean", "Farmyard"],
    items: ["Stacking Rings", "Puzzle", "Block Set", "Pull Toy", "Plush Bear", "Memory Game", "Train Set", "Play Kitchen Set", "Bath Toys", "Shape Sorter"],
    options: [],
    price: [12, 64],
    consumable: false,
    selfRestocked: true,
  },
  {
    name: "Juniper Tea House",
    skuPrefix: "JTH",
    productType: "Tea",
    descriptors: ["Earl Grey", "Jasmine", "Peppermint", "Chai", "Chamomile", "Sencha", "Rooibos", "Hibiscus", "Oolong", "English Breakfast"],
    items: ["Loose Leaf", "Tea Bags", "Gift Tin"],
    options: [{ name: "Size", values: ["50 g", "100 g"], priceStep: 7 }],
    price: [9, 16],
    consumable: true,
    selfRestocked: true,
  },
  {
    name: "Foxglove Paper Goods",
    skuPrefix: "FPG",
    productType: "Stationery",
    descriptors: ["Linen", "Dotted", "Botanical", "Kraft", "Letterpress"],
    items: ["Notebook", "Planner", "Greeting Card Set", "Sticky Notes", "Pen Set", "Desk Calendar", "Journal", "Gift Wrap", "Envelope Set", "Recipe Cards"],
    options: [],
    price: [6, 34],
    consumable: true,
    selfRestocked: false,
  },
  {
    name: "Ironbark Tools",
    skuPrefix: "IBT",
    productType: "Tools",
    descriptors: ["Pro", "Compact", "Heavy Duty", "Garden", "Workshop"],
    items: ["Hammer", "Screwdriver Set", "Pruning Shears", "Tape Measure", "Utility Knife", "Trowel", "Work Gloves", "Level", "Pliers Set", "Hand Saw"],
    options: [],
    price: [11, 79],
    consumable: false,
    selfRestocked: false,
  },
  {
    name: "Bluewater Pet Supply",
    skuPrefix: "BWP",
    productType: "Pet Supplies",
    descriptors: ["Salmon", "Chicken", "Grain Free", "Calming", "Dental"],
    items: ["Dog Treats", "Cat Treats", "Chew Toy", "Leash", "Pet Bed", "Food Bowl", "Grooming Brush", "Shampoo", "Rope Toy", "Waste Bags"],
    options: [],
    price: [7, 69],
    consumable: true,
    selfRestocked: true,
  },
  {
    name: "Wildroot Botanicals",
    skuPrefix: "WRB",
    productType: "Bath & Body",
    descriptors: ["Oatmeal", "Eucalyptus", "Rose", "Charcoal", "Honey", "Lemongrass", "Shea", "Tea Tree", "Coconut", "Lavender"],
    items: ["Bar Soap", "Hand Cream", "Lip Balm", "Body Wash", "Bath Salts"],
    options: [],
    price: [6, 24],
    consumable: true,
    selfRestocked: false,
  },
  {
    name: "Summit Thread Apparel",
    skuPrefix: "STA",
    productType: "Apparel",
    descriptors: ["Classic", "Heavyweight", "Vintage Wash", "Everyday", "Logo"],
    items: ["T-Shirt", "Hoodie", "Crewneck", "Beanie", "Cap"],
    options: [
      { name: "Size", values: ["S", "M", "L", "XL"], priceStep: 0 },
      { name: "Color", values: ["Black", "Heather", "Navy"], priceStep: 0 },
    ],
    price: [24, 64],
    consumable: false,
    selfRestocked: false,
  },
];

export type DemandPattern = "steady" | "rising" | "falling" | "dead";

export type CatalogueVariant = {
  sku: string;
  optionValues: { optionName: string; name: string }[];
  price: string;
  cost: string;
  /** Share of the product's sales this variant takes. */
  mix: number;
};

export type CatalogueProduct = {
  handle: string;
  title: string;
  vendor: string;
  productType: string;
  tags: string[];
  options: { name: string; values: string[] }[];
  variants: CatalogueVariant[];
  /** Relative popularity before any trend; 0 means it never sells. */
  baseDemand: number;
  pattern: DemandPattern;
  consumable: boolean;
  selfRestocked: boolean;
};

const money = (value: number) => value.toFixed(2);

/** Prices end in .00, .50 or .95 the way small shops price. */
function shopPrice(raw: number, random: Random): number {
  const whole = Math.max(1, Math.floor(raw));
  return whole + random.pick([0, 0.5, 0.95, 0.95]);
}

function slug(text: string): string {
  return text.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function combinations(options: OptionScheme): { values: string[]; step: number }[] {
  return options.reduce<{ values: string[]; step: number }[]>(
    (rows, option) =>
      rows.flatMap((row) =>
        option.values.map((value, index) => ({
          values: [...row.values, value],
          step: row.step + index * option.priceStep,
        })),
      ),
    [{ values: [], step: 0 }],
  );
}

function productTitles(vendor: VendorSpec, random: Random): string[] {
  const all = vendor.descriptors.flatMap((d) => vendor.items.map((i) => `${d} ${i}`));
  for (let i = all.length - 1; i > 0; i--) {
    const j = random.int(0, i);
    [all[i], all[j]] = [all[j], all[i]];
  }
  return all.slice(0, PRODUCTS_PER_VENDOR);
}

function demandPattern(random: Random): DemandPattern {
  const roll = random.next();
  if (roll < 0.08) return "dead";
  if (roll < 0.18) return "rising";
  if (roll < 0.26) return "falling";
  return "steady";
}

export function buildCatalogue(): CatalogueProduct[] {
  const random = createRandom(CATALOGUE_SEED);
  const products: CatalogueProduct[] = [];

  for (const vendor of VENDORS) {
    productTitles(vendor, random).forEach((title, index) => {
      const basePrice = shopPrice(vendor.price[0] + random.next() * (vendor.price[1] - vendor.price[0]), random);
      const costRatio = 0.35 + random.next() * 0.25;
      const sku = `${vendor.skuPrefix}-${String(index + 1).padStart(3, "0")}`;
      const rows = combinations(vendor.options);
      const rawMix = rows.map((_, i) => 1 / (i + 1.5) + random.next() * 0.3);
      const mixTotal = rawMix.reduce((s, m) => s + m, 0);
      const pattern = demandPattern(random);
      // Pareto-shaped popularity: a few best sellers, a long tail.
      const baseDemand = pattern === "dead" ? 0 : 1 / Math.pow(random.int(1, 120), 0.85);

      products.push({
        handle: `${slug(vendor.skuPrefix)}-${slug(title)}`,
        title,
        vendor: vendor.name,
        productType: vendor.productType,
        tags: [SAMPLE_TAG, slug(vendor.productType)],
        options: vendor.options.map(({ name, values }) => ({ name, values })),
        variants: rows.map((row, i) => {
          const price = basePrice + row.step;
          return {
            sku: rows.length === 1 ? sku : `${sku}-${row.values.map((v) => slug(v).toUpperCase().slice(0, 4)).join("-")}`,
            optionValues: row.values.map((name, o) => ({ optionName: vendor.options[o].name, name })),
            price: money(price),
            cost: money(price * costRatio),
            mix: rawMix[i] / mixTotal,
          };
        }),
        baseDemand,
        pattern,
        consumable: vendor.consumable,
        selfRestocked: vendor.selfRestocked,
      });
    });
  }
  return products;
}

export const VENDOR_NAMES = VENDORS.map((v) => v.name);
