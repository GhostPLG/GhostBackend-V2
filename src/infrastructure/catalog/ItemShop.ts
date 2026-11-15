import { createHash } from "crypto";
import fs from "fs";
import path from "path";

export interface CatalogItemGrant {
  templateId: string;
  quantity: number;
}

export interface CatalogOffer {
  slot: string;
  offerId: string;
  itemGrants: CatalogItemGrant[];
  price: number;
  section: "Daily" | "Featured";
}

interface CatalogOfferConfig {
  itemGrants: CatalogItemGrant[];
  price: number;
}

type CatalogConfiguration = Record<string, CatalogOfferConfig>;

const expiration = "9999-12-31T23:59:59.999Z";
const configurationPath = path.join(
  __dirname,
  "..",
  "..",
  "..",
  "Config",
  "catalog_config.json"
);

const loadConfiguration = (): CatalogConfiguration => {
  const parsed: unknown = JSON.parse(
    fs.readFileSync(configurationPath, "utf-8")
  );
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Item shop configuration must be a JSON object");
  }
  return parsed as CatalogConfiguration;
};

const createOffer = (
  slot: string,
  config: CatalogOfferConfig
): CatalogOffer => {
  if (!/^(daily[1-6]|featured[1-2])$/.test(slot)) {
    throw new Error(`Invalid item shop slot: ${slot}`);
  }
  if (
    !config ||
    typeof config !== "object" ||
    !Array.isArray(config.itemGrants) ||
    !Number.isSafeInteger(config.price) ||
    config.price < 0
  ) {
    throw new Error(`Invalid item shop configuration for ${slot}`);
  }

  const grantIds = new Set<string>();
  for (const grant of config.itemGrants) {
    if (
      !grant ||
      typeof grant !== "object" ||
      Array.isArray(grant) ||
      typeof grant.templateId !== "string" ||
      grant.templateId.length === 0 ||
      !Number.isSafeInteger(grant.quantity) ||
      grant.quantity < 1
    ) {
      throw new Error(`Invalid item grant in item shop slot ${slot}`);
    }
    const normalizedTemplateId = grant.templateId.toLowerCase();
    if (grantIds.has(normalizedTemplateId)) {
      throw new Error(`Duplicate item grant in item shop slot ${slot}`);
    }
    grantIds.add(normalizedTemplateId);
  }

  const section = slot.startsWith("featured") ? "Featured" : "Daily";
  const fingerprint = JSON.stringify({
    slot,
    itemGrants: config.itemGrants,
    price: config.price,
  });
  const id = createHash("sha256").update(fingerprint).digest("hex").slice(0, 32);

  return {
    slot,
    offerId: `v2:/${id}`,
    itemGrants: config.itemGrants,
    price: config.price,
    section,
  };
};

export const getCatalogOffers = (): CatalogOffer[] =>
  Object.entries(loadConfiguration())
    .map(([slot, offer]) => createOffer(slot, offer))
    .filter((offer) => offer.itemGrants.length > 0);

export const findCatalogOffer = (offerId: string): CatalogOffer | undefined =>
  getCatalogOffers().find((offer) => offer.offerId === offerId);

export const getItemShopCatalog = () => {
  const offers = getCatalogOffers();
  const dailyOffers = offers.filter((offer) => offer.section === "Daily");
  const featuredOffers = offers.filter((offer) => offer.section === "Featured");
  const toCatalogEntry = (offer: CatalogOffer) => {
    const tileSize = offer.section === "Featured" ? "Normal" : "Small";

    return {
      devName: `[VIRTUAL]${offer.itemGrants
        .map((grant) => `${grant.quantity} x ${grant.templateId}`)
        .join(", ")} for ${offer.price} MtxCurrency`,
      offerId: offer.offerId,
      fulfillmentIds: [],
      dailyLimit: -1,
      weeklyLimit: -1,
      monthlyLimit: -1,
      categories: [],
      prices: [
        {
          currencyType: "MtxCurrency",
          currencySubType: "",
          regularPrice: offer.price,
          finalPrice: offer.price,
          saleExpiration: expiration,
          basePrice: offer.price,
        },
      ],
      meta: {
        SectionId: "Featured",
        TileSize: tileSize,
      },
      matchFilter: "",
      filterWeight: 0,
      appStoreId: [],
      requirements: offer.itemGrants.map((grant) => ({
        requirementType: "DenyOnItemOwnership",
        requiredId: grant.templateId,
        minQuantity: 1,
      })),
      offerType: "StaticPrice",
      giftInfo: {},
      refundable: false,
      metaInfo: [
        { key: "SectionId", value: "Featured" },
        { key: "TileSize", value: tileSize },
      ],
      displayAssetPath: "",
      itemGrants: offer.itemGrants,
      sortPriority: offer.section === "Daily" ? -1 : 0,
      catalogGroupPriority: 0,
    };
  };

  return {
    refreshIntervalHrs: 24,
    dailyPurchaseHrs: 24,
    expiration: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    storefronts: [
      {
        name: "BRDailyStorefront",
        catalogEntries: dailyOffers.map(toCatalogEntry),
      },
      {
        name: "BRWeeklyStorefront",
        catalogEntries: featuredOffers.map(toCatalogEntry),
      },
    ],
  };
};
