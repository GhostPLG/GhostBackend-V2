import { createHash } from "crypto";
import fs from "fs";
import path from "path";
import { getBattlePassRewardTable } from "./BattlePassRewards";

export interface CatalogItemGrant {
  templateId: string;
  quantity: number;
}

export interface CatalogOffer {
  type: "item";
  slot: string;
  offerId: string;
  itemGrants: CatalogItemGrant[];
  price: number;
  section: "Daily" | "Featured";
}

export interface BattlePassOffer {
  type: "battle_pass";
  offerId: string;
  price: number;
  season: number;
  grantLevels: number;
}

export interface BattlePassTierOffer {
  type: "battle_pass_tier";
  offerId: string;
  price: number;
  season: number;
}

export type PurchasableCatalogOffer =
  | CatalogOffer
  | BattlePassOffer
  | BattlePassTierOffer;

interface CatalogOfferConfig {
  itemGrants: CatalogItemGrant[];
  price: number;
}

type CatalogConfiguration = Record<string, CatalogOfferConfig>;

const expiration = "9999-12-31T23:59:59.999Z";
export const getStorefrontTimeWindow = (now = new Date()) => {
  const start = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  );
  return {
    start,
    end: new Date(start.getTime() + 24 * 60 * 60 * 1000),
  };
};

type BattlePassCatalogOffer = (BattlePassOffer | BattlePassTierOffer) & {
  devName: string;
  title: string;
  shortDescription: string;
  description: string;
  regularPrice: number;
  sortPriority: number;
  displayAssetPath: string;
};

const battlePassOffers: BattlePassCatalogOffer[] = [
  {
    type: "battle_pass",
    offerId: "19D4A5ACC90B4CD788766A0C8A6D13FB",
    devName: "BR.Season6.BattleBundle.01",
    title: "Battle Bundle",
    shortDescription: "Battle Pass + 25 tiers!",
    description: "Get the Battle Pass plus 25 tiers and unlock rewards faster.",
    price: 2800,
    season: 6,
    grantLevels: 25,
    regularPrice: 4700,
    sortPriority: 0,
    displayAssetPath:
      "/Game/Catalog/DisplayAssets/DA_BR_Season6_BattlePassWithLevels.DA_BR_Season6_BattlePassWithLevels",
  },
  {
    type: "battle_pass",
    offerId: "9C8D0323775A4F59A1D4283E3FDB356C",
    devName: "BR.Season6.BattlePass.01",
    title: "Battle Pass",
    shortDescription: "Season 6",
    description: "Unlock the Season 6 Battle Pass and earn rewards by playing.",
    price: 950,
    season: 6,
    grantLevels: 0,
    regularPrice: 950,
    sortPriority: 1,
    displayAssetPath:
      "/Game/Catalog/DisplayAssets/DA_BR_Season6_BattlePass.DA_BR_Season6_BattlePass",
  },
  {
    type: "battle_pass_tier",
    offerId: "A6FE59C497B844068E1B5D84396F19BA",
    devName: "BR.Season6.SingleTier.01",
    title: "Battle Pass Level",
    shortDescription: "One Battle Pass level",
    description: "Purchase one Battle Pass level.",
    price: 150,
    season: 6,
    regularPrice: 150,
    sortPriority: 2,
    displayAssetPath: "",
  },
];

/**
 * Ofertas de Battle Pass da Season 4. Preços e formato vindos das referências
 * (Core-Backend src/battlepass/season2.js): passe 950 (regular 1800), bundle
 * 2800 com 25 tiers (bundleTiers), tier avulso 150.
 * Os offerIds vêm de Config/battlepass_season4.json (LawinServer
 * responses/Athena/BattlePass/Season4.json).
 * displayAssetPath segue o padrão das seasons 2 e 6 (DA_BR_Season<N>_BattlePass).
 */
const getSeason4BattlePassOffers = (season: number): BattlePassCatalogOffer[] => {
  const rewards = getBattlePassRewardTable(season);
  const offers: BattlePassCatalogOffer[] = [];

  if (rewards.battleBundleOfferId) {
    offers.push({
      type: "battle_pass",
      offerId: rewards.battleBundleOfferId,
      devName: `BR.Season${season}.BattleBundle.01`,
      title: "Battle Bundle",
      shortDescription: "Battle Pass + 25 tiers!",
      description: "Get the Battle Pass plus 25 tiers and unlock rewards faster.",
      price: 2800,
      season,
      grantLevels: 25,
      regularPrice: 2800,
      sortPriority: 0,
      displayAssetPath: `/Game/Catalog/DisplayAssets/DA_BR_Season${season}_BattlePassWithLevels.DA_BR_Season${season}_BattlePassWithLevels`,
    });
  }

  offers.push(
    {
      type: "battle_pass",
      offerId: rewards.battlePassOfferId,
      devName: `BR.Season${season}.BattlePass.01`,
      title: "Battle Pass",
      shortDescription: `Season ${season}`,
      description: `Unlock the Season ${season} Battle Pass and earn rewards by playing.`,
      price: 950,
      season,
      grantLevels: 0,
      regularPrice: 1800,
      sortPriority: 1,
      displayAssetPath: `/Game/Catalog/DisplayAssets/DA_BR_Season${season}_BattlePass.DA_BR_Season${season}_BattlePass`,
    },
    {
      type: "battle_pass_tier",
      offerId: rewards.tierOfferId,
      devName: `BR.Season${season}.SingleTier.01`,
      title: "Battle Pass Level",
      shortDescription: "Get great rewards now!",
      description: "Get great rewards now!",
      price: 150,
      season,
      regularPrice: 150,
      sortPriority: 2,
      displayAssetPath: "",
    }
  );

  return offers;
};

/**
 * Ofertas de Battle Pass da Season 7 (7.00-7.40, CL-5046157).
 * offerIds: LawinServer responses/Athena/BattlePass/Season7.json.
 * Preços: Core-Backend (passe 950, bundle 2800, tier 150 - o tierOfferId
 * 64A3020B098841A7805EE257D68C554F é o BattlePassLevelOfferID da AthenaSeason7).
 * display assets: Core-Backend src/battlepass/season2.js (DA_BR_Season7_BattlePass,
 * DA_BR_Season7_BattlePassWithLevels).
 */
const getSeason7BattlePassOffers = (season: number): BattlePassCatalogOffer[] => [
  {
    type: "battle_pass",
    offerId: "347A90158C64424980E8C1B3DC088F37",
    devName: `BR.Season${season}.BattleBundle.01`,
    title: "Battle Bundle",
    shortDescription: "Battle Pass + 25 tiers!",
    description: "Get the Battle Pass plus 25 tiers and unlock rewards faster.",
    price: 2800,
    season,
    grantLevels: 25,
    regularPrice: 2800,
    sortPriority: 0,
    displayAssetPath: `/Game/Catalog/DisplayAssets/DA_BR_Season${season}_BattlePassWithLevels.DA_BR_Season${season}_BattlePassWithLevels`,
  },
  {
    type: "battle_pass",
    offerId: "3A3C99847F144AF3A030DB5690477F5A",
    devName: `BR.Season${season}.BattlePass.01`,
    title: "Battle Pass",
    shortDescription: `Season ${season}`,
    description: `Unlock the Season ${season} Battle Pass and earn rewards by playing.`,
    price: 950,
    season,
    grantLevels: 0,
    regularPrice: 1800,
    sortPriority: 1,
    displayAssetPath: `/Game/Catalog/DisplayAssets/DA_BR_Season${season}_BattlePass.DA_BR_Season${season}_BattlePass`,
  },
  {
    type: "battle_pass_tier",
    offerId: "64A3020B098841A7805EE257D68C554F",
    devName: `BR.Season${season}.SingleTier.01`,
    title: "Battle Pass Level",
    shortDescription: "Get great rewards now!",
    description: "Get great rewards now!",
    price: 150,
    season,
    regularPrice: 150,
    sortPriority: 2,
    displayAssetPath: "",
  },
];

const getBattlePassOffers = (season: number): BattlePassCatalogOffer[] => {
  if (season === 7) return getSeason7BattlePassOffers(season);
  if (season === 6) return battlePassOffers;
  if (season === 4) return getSeason4BattlePassOffers(season);
  if (season !== 2) return [];

  const rewards = getBattlePassRewardTable(season);
  return [
    {
      type: "battle_pass",
      offerId: rewards.battlePassOfferId,
      devName: "BR.Season2.BattlePass.01",
      title: "Battle Pass",
      shortDescription: "Season 2",
      description: "Unlock the Season 2 Battle Pass and earn rewards by playing.",
      price: 950,
      season,
      grantLevels: 0,
      regularPrice: 1800,
      sortPriority: 1,
      displayAssetPath:
        "/Game/Catalog/DisplayAssets/DA_BR_Season2_BattlePass.DA_BR_Season2_BattlePass",
    },
    {
      type: "battle_pass_tier",
      offerId: rewards.tierOfferId,
      devName: "BR.Season2.SingleTier.01",
      title: "Battle Pass Level",
      shortDescription: "Get great rewards now!",
      description: "Get great rewards now!",
      price: 150,
      season,
      regularPrice: 150,
      sortPriority: 0,
      displayAssetPath: "",
    },
  ];
};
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
    type: "item",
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

export const findCatalogOffer = (
  offerId: string
): PurchasableCatalogOffer | undefined =>
  getCatalogOffers().find((offer) => offer.offerId === offerId) ??
  battlePassOffers.find((offer) => offer.offerId === offerId) ??
  getBattlePassOffers(4).find((offer) => offer.offerId === offerId) ??
  getBattlePassOffers(2).find((offer) => offer.offerId === offerId);

const getBattlePassCatalogEntries = (offers: BattlePassCatalogOffer[]) =>
  offers.map((offer) => ({
    offerId: offer.offerId,
    devName: offer.devName,
    offerType: "StaticPrice",
    prices: [
      {
        currencyType: "MtxCurrency",
        currencySubType: "",
        regularPrice: offer.regularPrice,
        finalPrice: offer.price,
        ...(offer.price < offer.regularPrice ? { saleType: "PercentOff" } : {}),
        saleExpiration: expiration,
        basePrice: offer.price,
      },
    ],
    categories: [],
    dailyLimit: -1,
    weeklyLimit: -1,
    monthlyLimit: -1,
    refundable: false,
    appStoreId: Array(10).fill(""),
    requirements:
      offer.type === "battle_pass_tier"
        ? []
        : [
            {
              requirementType: "DenyOnFulfillment",
              requiredId: offer.offerId,
              minQuantity: 1,
            },
          ],
    metaInfo: [],
    catalogGroup: "",
    catalogGroupPriority: 0,
    sortPriority: offer.sortPriority,
    title: offer.title,
    shortDescription: offer.shortDescription,
    description: offer.description,
    displayAssetPath: offer.displayAssetPath,
    itemGrants: [],
  }));

export const getItemShopCatalog = (season = 4) => {
  const { end } = getStorefrontTimeWindow();
  const offers = getCatalogOffers();
  const dailyOffers = offers.filter((offer) => offer.section === "Daily");
  const featuredOffers = offers.filter((offer) => offer.section === "Featured");
  const battlePassCatalogOffers = getBattlePassOffers(season);
  const battlePassEntries = getBattlePassCatalogEntries(battlePassCatalogOffers);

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
        SectionId: offer.section,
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
        { key: "SectionId", value: offer.section },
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
    expiration: end.toISOString(),
    storefronts: [
      {
        name: "BRDailyStorefront",
        catalogEntries: dailyOffers.map(toCatalogEntry),
      },
      {
        name: "BRWeeklyStorefront",
        catalogEntries: featuredOffers.map(toCatalogEntry),
      },
      {
        // A tela da loja da season / Buy Battle Pass do cliente lê esta storefront
        // (Core-Backend src/store/seasonshop.js: StorefrontNames ["BRSeasonStorefront"]).
        name: "BRSeasonStorefront",
        catalogEntries: battlePassEntries,
      },
      {
        name: `BRSeason${season}`,
        catalogEntries: battlePassEntries,
      },
    ],
  };
};
