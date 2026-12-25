// src/domain/profile/commands.ts
import { createHash, randomInt } from "crypto";
import {
  Profile,
  ProfileChange,
  bumpRevision,
} from "./Profile";
import { v4 as uuid } from "uuid";
import {
  getDailyQuests,
  type DailyQuestDefinition,
} from "../../infrastructure/catalog/DailyQuests";

export interface McpCommandResult {
  changedItemId: string | null;
  changedProfile: Profile;
  profileChanges: ProfileChange[];
}

export type DailyQuestClaimResult =
  | {
      ok: true;
      changedProfile: Profile;
      profileChanges: ProfileChange[];
      changedCurrencyProfile: Profile;
      currencyProfileChanges: ProfileChange[];
      questTemplateId: string;
      lootItems: Array<Record<string, unknown>>;
      battleStarsAwarded: number;
    }
  | {
      ok: false;
      reason: "quest_not_found" | "quest_not_completed" | "reward_unavailable";
    };

const getDailyQuestDefinitionsForProfile = (
  profile: Profile
): ReturnType<typeof getDailyQuests> => {
  const season = profile.stats.attributes.season_num;
  if (typeof season !== "number" || !Number.isSafeInteger(season)) {
    throw new Error("Athena profile has an invalid season_num for daily quests");
  }
  return getDailyQuests(season);
};

export type BattlePassRewardTier = Record<string, number>;

export interface BattlePassRewardTable {
  battleBundleOfferId?: string;
  battlePassOfferId: string;
  tierOfferId: string;
  battleStarsPerTier: number;
  seasonXpToNextLevel: number[];
  paidRewards: BattlePassRewardTier[];
  freeRewards: BattlePassRewardTier[];
}

export type CatalogPurchaseResult =
  | {
      ok: true;
      athenaProfile: Profile;
      currencyProfile: Profile;
      athenaChanges: ProfileChange[];
      currencyProfileChanges: ProfileChange[];
      price: number;
      lootResult: Array<Record<string, unknown>>;
    }
  | {
      ok: false;
      reason:
        | "item_already_owned"
        | "battle_pass_already_owned"
        | "battle_pass_tier_limit"
        | "battle_pass_rewards_unavailable"
        | "invalid_purchase_quantity"
        | "currency_missing"
        | "insufficient_funds";
    };

const LOCKER_TEMPLATE = "CosmeticLocker:cosmeticlocker_athena";
const MTX_CURRENCY_TEMPLATE = "Currency:MtxPurchased";
const MTX_GIVEAWAY_TEMPLATE = "Currency:mtxgiveaway";
const REWARD_CLAIMS_ATTRIBUTE = "battle_pass_rewards_granted";
const SEASONAL_XP_TEMPLATE = "AccountResource:athenaseasonalxp";
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const REGULAR_DAILY_QUEST_PREFIX = "quest:athenadaily";
const BATTLE_PASS_DAILY_QUEST_PREFIX = "quest:athena_battlepass_";
const isDailyQuestTemplate = (templateId: string): boolean => {
  const normalizedTemplateId = templateId.toLowerCase();
  return (
    normalizedTemplateId.startsWith(REGULAR_DAILY_QUEST_PREFIX) ||
    normalizedTemplateId.startsWith(BATTLE_PASS_DAILY_QUEST_PREFIX)
  );
};
const VARIANT_TOKEN_REWARDS: Record<
  string,
  { cosmeticTemplateId: string; channel: string; variant: string }
> = {
  "cosmeticvarianttoken:vtid_033_petcarrier_dog_styleb": {
    cosmeticTemplateId: "AthenaBackpack:petcarrier_001_dog",
    channel: "Material",
    variant: "Mat1",
  },
  "cosmeticvarianttoken:vtid_034_petcarrier_dog_stylec": {
    cosmeticTemplateId: "AthenaBackpack:petcarrier_001_dog",
    channel: "Material",
    variant: "Mat2",
  },
  "cosmeticvarianttoken:vtid_035_petcarrier_dragon_styleb": {
    cosmeticTemplateId: "AthenaBackpack:petcarrier_003_dragon",
    channel: "Material",
    variant: "Mat1",
  },
  "cosmeticvarianttoken:vtid_036_petcarrier_dragon_stylec": {
    cosmeticTemplateId: "AthenaBackpack:petcarrier_003_dragon",
    channel: "Material",
    variant: "Mat2",
  },
};

type CatalogOffer =
  | {
      type: "item";
      itemGrants: Array<{ templateId: string; quantity: number }>;
      price: number;
    }
  | {
      type: "battle_pass";
      offerId: string;
      price: number;
      season: number;
      grantLevels: number;
    }
  | {
      type: "battle_pass_tier";
      offerId: string;
      price: number;
      season: number;
    };

interface BattlePassGrantResult {
  athenaChanges: ProfileChange[];
  commonCoreChanges: ProfileChange[];
  paidLoot: Array<Record<string, unknown>>;
  lootResult: Array<Record<string, unknown>>;
  bookXpGained: number;
}

const setQuantityChange = (
  changes: ProfileChange[],
  itemId: string,
  quantity: number
): void => {
  const existingChange = changes.find(
    (change) =>
      change.changeType === "itemQuantityChanged" &&
      change.itemId === itemId
  );
  if (existingChange) {
    existingChange.quantity = quantity;
    return;
  }
  changes.push({ changeType: "itemQuantityChanged", itemId, quantity });
};

const setStatChange = (
  changes: ProfileChange[],
  name: string,
  value: unknown
): void => {
  const existingChange = changes.find(
    (change) => change.changeType === "statModified" && change.name === name
  );
  if (existingChange) {
    existingChange.value = value;
    return;
  }
  changes.push({ changeType: "statModified", name, value });
};

const BATTLE_STAR_TEMPLATE = "AccountResource:AthenaSeasonalBP";
const LEGACY_BATTLE_STAR_SEED = 1_000_000;

const grantBattlePassStars = (
  profile: Profile,
  changes: ProfileChange[],
  table: BattlePassRewardTable,
  quantity: number
): void => {
  if (!Number.isSafeInteger(quantity) || quantity < 0) {
    throw new Error("Invalid Battle Pass star quantity");
  }
  if (quantity === 0) return;

  const attributes = profile.stats.attributes;
  const maxTier = Math.max(table.paidRewards.length, table.freeRewards.length);
  const currentTier = attributes.book_level ?? 1;
  const currentStars = attributes.book_xp ?? 0;
  if (
    maxTier < 1 ||
    typeof currentTier !== "number" ||
    !Number.isSafeInteger(currentTier) ||
    currentTier < 1 ||
    currentTier > maxTier ||
    typeof currentStars !== "number" ||
    !Number.isSafeInteger(currentStars) ||
    currentStars < 0 ||
    !Number.isSafeInteger(currentStars + quantity)
  ) {
    throw new Error("Invalid Battle Pass star progress");
  }

  let tier = currentTier;
  let stars = currentStars + quantity;
  while (tier < maxTier && stars >= table.battleStarsPerTier) {
    stars -= table.battleStarsPerTier;
    tier += 1;
  }
  if (tier === maxTier) stars = 0;

  attributes.book_level = tier;
  attributes.book_xp = stars;
  setStatChange(changes, "book_level", tier);
  setStatChange(changes, "book_xp", stars);
};

const takeLegacyBattleStars = (
  profile: Profile,
  changes: ProfileChange[]
): number => {
  const itemId = Object.keys(profile.items).find(
    (id) =>
      profile.items[id].templateId.toLowerCase() ===
      BATTLE_STAR_TEMPLATE.toLowerCase()
  );
  if (!itemId) return 0;

  const item = profile.items[itemId];
  if (!Number.isSafeInteger(item.quantity) || item.quantity < 0) {
    throw new Error("Invalid legacy Battle Pass star balance");
  }
  const earnedQuantity =
    item.quantity >= LEGACY_BATTLE_STAR_SEED
      ? item.quantity - LEGACY_BATTLE_STAR_SEED
      : item.quantity;
  if (earnedQuantity === 0) return 0;

  item.quantity = 0;
  setQuantityChange(changes, itemId, 0);
  return earnedQuantity;
};

export const migrateLegacyBattleStarsToPass = (
  profile: Profile,
  currencyProfile: Profile,
  table: BattlePassRewardTable
): {
  changedProfile: Profile;
  profileChanges: ProfileChange[];
  changedCurrencyProfile: Profile;
  currencyProfileChanges: ProfileChange[];
  starsAwarded: number;
} => {
  const changedProfile = structuredClone(profile);
  const changedCurrencyProfile = structuredClone(currencyProfile);
  const profileChanges: ProfileChange[] = [];
  const currencyProfileChanges: ProfileChange[] = [];
  const starsAwarded = takeLegacyBattleStars(
    changedCurrencyProfile,
    currencyProfileChanges
  );
  if (starsAwarded > 0) {
    grantBattlePassStars(changedProfile, profileChanges, table, starsAwarded);
    bumpRevision(changedProfile);
    bumpRevision(changedCurrencyProfile);
  }
  return {
    changedProfile,
    profileChanges,
    changedCurrencyProfile,
    currencyProfileChanges,
    starsAwarded,
  };
};

const grantSeasonXpToProfile = (
  profile: Profile,
  table: BattlePassRewardTable,
  season: number,
  quantity: number,
  changes: ProfileChange[]
): number => {
  const attributes = profile.stats.attributes;
  const maxLevel = table.seasonXpToNextLevel.length + 1;
  const currentLevel = attributes.level ?? 1;
  const currentXp = attributes.xp ?? 0;
  if (
    !Number.isSafeInteger(quantity) ||
    quantity <= 0 ||
    typeof currentLevel !== "number" ||
    !Number.isSafeInteger(currentLevel) ||
    currentLevel < 1 ||
    currentLevel > maxLevel ||
    typeof currentXp !== "number" ||
    !Number.isSafeInteger(currentXp) ||
    currentXp < 0 ||
    !Number.isSafeInteger(currentXp + quantity)
  ) {
    throw new Error("Invalid Battle Royale season XP stats");
  }

  let level = currentLevel;
  let xp = currentXp + quantity;
  while (level < maxLevel) {
    const xpToNextLevel = table.seasonXpToNextLevel[level - 1];
    if (!Number.isSafeInteger(xpToNextLevel) || xpToNextLevel <= 0) {
      throw new Error(`Invalid Season ${season} XP curve at level ${level}`);
    }
    if (xp < xpToNextLevel) break;
    xp -= xpToNextLevel;
    level += 1;
  }
  if (level === maxLevel) xp = 0;

  const currentAccountLevel = attributes.accountLevel ?? currentLevel;
  if (
    typeof currentAccountLevel !== "number" ||
    !Number.isSafeInteger(currentAccountLevel) ||
    currentAccountLevel < currentLevel
  ) {
    throw new Error("Invalid Battle Royale account level stats");
  }
  const accountLevel = currentAccountLevel + level - currentLevel;
  if (!Number.isSafeInteger(accountLevel)) {
    throw new Error("Invalid Battle Royale account level stats");
  }

  attributes.xp = xp;
  attributes.level = level;
  attributes.accountLevel = accountLevel;
  setStatChange(changes, "xp", xp);
  setStatChange(changes, "level", level);
  setStatChange(changes, "accountLevel", accountLevel);
  const levelsGained = level - currentLevel;
  const fifthLevelsGained =
    Math.floor((level + 5) / 10) - Math.floor((currentLevel + 5) / 10);
  const tenthLevelsGained =
    Math.floor(level / 10) - Math.floor(currentLevel / 10);
  return levelsGained * 2 + fifthLevelsGained * 3 + tenthLevelsGained * 8;
};

const grantBattlePassRewards = (
  athena: Profile,
  commonCore: Profile,
  table: BattlePassRewardTable,
  season: number,
  throughLevel: number
): BattlePassGrantResult => {
  const athenaChanges: ProfileChange[] = [];
  const commonCoreChanges: ProfileChange[] = [];
  const paidLoot: Array<Record<string, unknown>> = [];
  const lootResult: Array<Record<string, unknown>> = [];
  let bookXpGained = 0;
  const attributes = athena.stats.attributes;
  const claims = Array.isArray(attributes[REWARD_CLAIMS_ATTRIBUTE])
    ? attributes[REWARD_CLAIMS_ATTRIBUTE].filter(
        (claim): claim is string => typeof claim === "string"
      )
    : [];
  const initialClaims = [...claims];
  const claimed = new Set(claims);
  const bookPurchased = attributes.book_purchased === true;
  const tracks: Array<{
    name: "free" | "paid";
    tiers: BattlePassRewardTier[];
  }> = [{ name: "free", tiers: table.freeRewards }];
  if (bookPurchased) {
    tracks.push({ name: "paid", tiers: table.paidRewards });
  }

  const grantItem = (
    templateId: string,
    quantity: number,
    track: "free" | "paid"
  ): void => {
    const recordLoot = (item: Record<string, unknown>): void => {
      lootResult.push(item);
      if (track === "paid") paidLoot.push(item);
    };
    const boostStat =
      templateId.toLowerCase() === "token:athenaseasonxpboost"
        ? "season_match_boost"
        : templateId.toLowerCase() === "token:athenaseasonfriendxpboost"
          ? "season_friend_match_boost"
          : undefined;
    if (boostStat) {
      const currentBoost = Number(attributes[boostStat] ?? 0);
      if (
        !Number.isSafeInteger(currentBoost) ||
        currentBoost < 0 ||
        !Number.isSafeInteger(currentBoost + quantity)
      ) {
        throw new Error(`Invalid Battle Pass boost stat: ${boostStat}`);
      }
      attributes[boostStat] = currentBoost + quantity;
      setStatChange(athenaChanges, boostStat, attributes[boostStat]);
      return;
    }

    const isMtxReward =
      templateId.toLowerCase() === MTX_GIVEAWAY_TEMPLATE.toLowerCase();
    const isHomebaseBanner = templateId
      .toLowerCase()
      .startsWith("homebasebannericon:");
    const isBattleStarReward =
      templateId.toLowerCase() === BATTLE_STAR_TEMPLATE.toLowerCase();
    if (isBattleStarReward) {
      grantBattlePassStars(athena, athenaChanges, table, quantity);
      return;
    }

    const targetProfile = isMtxReward || isHomebaseBanner ? commonCore : athena;
    const targetChanges =
      targetProfile === commonCore ? commonCoreChanges : athenaChanges;
    const existingId = Object.keys(targetProfile.items).find(
      (id) =>
        targetProfile.items[id].templateId.toLowerCase() ===
        (isMtxReward ? MTX_CURRENCY_TEMPLATE : templateId).toLowerCase()
    );

    if (isMtxReward) {
      if (!existingId) {
        throw new Error("Cannot grant V-Bucks without a common_core currency item");
      }
      const currency = targetProfile.items[existingId];
      currency.quantity += quantity;
      setQuantityChange(targetChanges, existingId, currency.quantity);
      recordLoot({
        itemType: templateId,
        itemGuid: existingId,
        itemProfile: "common_core",
        quantity,
      });
      return;
    }

    const stackable =
      templateId.toLowerCase().startsWith("token:") ||
      templateId.toLowerCase().startsWith("accountresource:");
    if (existingId) {
      if (!stackable) return;
      const existingItem = targetProfile.items[existingId];
      existingItem.quantity += quantity;
      setQuantityChange(targetChanges, existingId, existingItem.quantity);
      recordLoot({
        itemType: templateId,
        itemGuid: existingId,
        itemProfile: targetProfile.profileId,
        quantity,
      });
      return;
    }

    const item = {
      templateId,
      attributes: {
        max_level_bonus: 0,
        level: 1,
        item_seen: false,
        xp: 0,
        variants: [],
        favorite: false,
      },
      quantity,
    };
    targetProfile.items[templateId] = item;
    targetChanges.push({
      changeType: "itemAdded",
      itemId: templateId,
      item,
    });
    recordLoot({
      itemType: templateId,
      itemGuid: templateId,
      itemProfile: targetProfile.profileId,
      quantity,
    });
  };

  const removeLegacyRewardItems = (templateId: string): void => {
    const normalizedTemplateId = templateId.toLowerCase();
    for (const [itemId, item] of Object.entries(athena.items)) {
      if (item.templateId.toLowerCase() !== normalizedTemplateId) continue;
      delete athena.items[itemId];
      athenaChanges.push({ changeType: "itemRemoved", itemId });
    }
  };

  const grantVariantReward = (
    templateId: string,
    reward: (typeof VARIANT_TOKEN_REWARDS)[string]
  ): void => {
    let itemId = Object.keys(athena.items).find(
      (id) =>
        athena.items[id].templateId.toLowerCase() ===
        reward.cosmeticTemplateId.toLowerCase()
    );
    if (!itemId) {
      grantItem(reward.cosmeticTemplateId, 1, "paid");
      itemId = Object.keys(athena.items).find(
        (id) =>
          athena.items[id].templateId.toLowerCase() ===
          reward.cosmeticTemplateId.toLowerCase()
      );
    }
    if (!itemId) {
      throw new Error(
        `Cannot grant Battle Pass style ${templateId} without its cosmetic`
      );
    }

    const item = athena.items[itemId];
    const variants: unknown[] = Array.isArray(item.attributes.variants)
      ? [...item.attributes.variants]
      : [];
    const variantIndex = variants.findIndex(
      (variant) => isRecord(variant) && variant.channel === reward.channel
    );
    const candidate =
      variantIndex < 0 ? undefined : variants[variantIndex];
    const currentVariant = isRecord(candidate) ? candidate : undefined;
    const active =
      typeof currentVariant?.active === "string"
        ? currentVariant.active
        : "Mat0";
    const owned = Array.isArray(currentVariant?.owned)
      ? currentVariant.owned.filter(
          (variant): variant is string => typeof variant === "string"
        )
      : [];
    if (!owned.includes(active)) owned.push(active);
    if (!owned.includes(reward.variant)) owned.push(reward.variant);

    const updatedVariant: Record<string, unknown> = {
      ...currentVariant,
      channel: reward.channel,
      active,
      owned,
    };
    const ownedBefore = Array.isArray(currentVariant?.owned)
      ? currentVariant.owned
      : [];
    const changed =
      !currentVariant ||
      currentVariant.channel !== reward.channel ||
      currentVariant.active !== active ||
      ownedBefore.length !== owned.length ||
      ownedBefore.some((variant, index) => variant !== owned[index]);

    if (changed) {
      if (variantIndex < 0) variants.push(updatedVariant);
      else variants[variantIndex] = updatedVariant;
      item.attributes.variants = variants;
      athenaChanges.push({
        changeType: "itemAttrChanged",
        itemId,
        attributeName: "variants",
        attributeValue: variants,
      });
    }
    removeLegacyRewardItems(templateId);
  };

  for (const track of tracks) {
    for (let level = 1; level <= throughLevel; level += 1) {
      const claimKey = `${season}:${track.name}:${level}`;
      const tier = track.tiers[level - 1];
      if (!tier) {
        throw new Error(`Missing ${track.name} Battle Pass rewards for level ${level}`);
      }
      const tierClaimed = claimed.has(claimKey);
      for (const [templateId, quantity] of Object.entries(tier)) {
        const normalizedTemplateId = templateId.toLowerCase();
        if (normalizedTemplateId === SEASONAL_XP_TEMPLATE.toLowerCase()) {
          const xpClaimKey = `${season}:${track.name}:season-xp:${level}`;
          if (!claimed.has(xpClaimKey)) {
            const levelStars = grantSeasonXpToProfile(
              athena,
              table,
              season,
              quantity,
              athenaChanges
            );
            bookXpGained += levelStars;
            grantBattlePassStars(athena, athenaChanges, table, levelStars);
            claims.push(xpClaimKey);
            claimed.add(xpClaimKey);
          }
          removeLegacyRewardItems(templateId);
          continue;
        }

        const variantReward = VARIANT_TOKEN_REWARDS[normalizedTemplateId];
        if (variantReward) {
          grantVariantReward(templateId, variantReward);
          continue;
        }

        if (!tierClaimed) {
          grantItem(templateId, quantity, track.name);
        }
      }
      if (!tierClaimed) {
        claims.push(claimKey);
        claimed.add(claimKey);
      }
    }
  }

  attributes[REWARD_CLAIMS_ATTRIBUTE] = claims;
  if (
    claims.length !== initialClaims.length ||
    claims.some((claim, index) => claim !== initialClaims[index])
  ) {
    athenaChanges.push({
      changeType: "statModified",
      name: REWARD_CLAIMS_ATTRIBUTE,
      value: claims,
    });
  }

  return {
    athenaChanges,
    commonCoreChanges,
    paidLoot,
    lootResult,
    bookXpGained,
  };
};

export const reconcileBattlePassRewards = (
  athena: Profile,
  currencyProfile: Profile,
  table: BattlePassRewardTable,
  season: number
): BattlePassGrantResult => {
  const initialLevel = athena.stats.attributes.book_level ?? 1;
  if (
    typeof initialLevel !== "number" ||
    !Number.isSafeInteger(initialLevel) ||
    initialLevel < 1 ||
    initialLevel > table.paidRewards.length
  ) {
    throw new Error("Invalid Battle Pass level while reconciling rewards");
  }
  let throughLevel = initialLevel;

  const result: BattlePassGrantResult = {
    athenaChanges: [],
    commonCoreChanges: [],
    paidLoot: [],
    lootResult: [],
    bookXpGained: 0,
  };
  for (let pass = 0; pass < table.paidRewards.length; pass += 1) {
    const rewards = grantBattlePassRewards(
      athena,
      currencyProfile,
      table,
      season,
      throughLevel
    );
    result.athenaChanges.push(...rewards.athenaChanges);
    result.commonCoreChanges.push(...rewards.commonCoreChanges);
    result.paidLoot.push(...rewards.paidLoot);
    result.lootResult.push(...rewards.lootResult);
    result.bookXpGained += rewards.bookXpGained;

    const unlockedLevel = athena.stats.attributes.book_level;
    if (
      typeof unlockedLevel !== "number" ||
      !Number.isSafeInteger(unlockedLevel) ||
      unlockedLevel < throughLevel ||
      unlockedLevel > table.paidRewards.length
    ) {
      throw new Error("Invalid Battle Pass level after granting tier XP");
    }
    if (unlockedLevel === throughLevel) return result;
    throughLevel = unlockedLevel;
  }

  throw new Error("Battle Pass tier rewards did not stabilize");
};

export interface MatchXpAward {
  rewardSource: number;
  xp: number;
}

export interface MatchRewardResult {
  levelsGained: number;
  bookLevelsGained: number;
  totalSeasonXpGained: number;
  totalBookXpGained: number;
  prePenaltySeasonXpGained: number;
  xpMultipliers: Array<{ source: number; amount: number }>;
  rewards: Array<{
    rewardSource: number;
    score: number;
    seasonXp: number;
    bookXp: number;
    items?: Array<{
      itemType: string;
      itemGuid: string;
      quantity: number;
      itemProfile: string;
    }>;
  }>;
}

export interface MatchXpInput {
  playlistId: number;
  place: number;
  kills: number;
  secondsAlive: number;
}

export interface MatchXpApplication {
  changedProfile: Profile;
  profileChanges: ProfileChange[];
  changedCurrencyProfile: Profile;
  currencyProfileChanges: ProfileChange[];
  rewardResult: MatchRewardResult;
}

const MATCH_PLACEMENTS: Record<number, readonly [number, number]> = {
  2: [10, 25],
  10: [5, 12],
  9: [3, 6],
};

const MATCH_REWARD_SOURCE = {
  minutesPlayed: 1,
  teamKills: 3,
  placement: 4,
  firstWin: 6,
} as const;

const SEASON_2_VICTORY_UMBRELLAS = [
  "AthenaGlider:solo_umbrella",
  "AthenaGlider:umbrella_snowflake",
];

export const calculateMatchXpAwards = (
  playlistId: number,
  { place, kills, secondsAlive }: Omit<MatchXpInput, "playlistId">
): MatchXpAward[] => {
  if (
    !Number.isSafeInteger(playlistId) ||
    !Number.isSafeInteger(place) ||
    place < 1 ||
    !Number.isSafeInteger(kills) ||
    kills < 0 ||
    !Number.isSafeInteger(secondsAlive) ||
    secondsAlive < 0
  ) {
    throw new Error("Invalid Battle Royale match XP input");
  }

  const [firstCut, secondCut] = MATCH_PLACEMENTS[playlistId] ?? [0, 0];
  const placementXp =
    place === 1 ? 300 : place <= firstCut ? 100 : place <= secondCut ? 50 : 0;
  return [
    {
      rewardSource: MATCH_REWARD_SOURCE.minutesPlayed,
      xp: Math.floor(secondsAlive / 60) * 5,
    },
    { rewardSource: MATCH_REWARD_SOURCE.teamKills, xp: kills * 50 },
    { rewardSource: MATCH_REWARD_SOURCE.placement, xp: placementXp },
  ].filter(({ xp }) => xp > 0);
};

export const applyMatchSeasonXp = (
  athena: Profile,
  currencyProfile: Profile,
  table: BattlePassRewardTable,
  season: number,
  input: MatchXpInput
): MatchXpApplication => {
  if (
    athena.profileId !== "athena" ||
    !["profile0", "common_core"].includes(currencyProfile.profileId) ||
    !Number.isSafeInteger(season) ||
    season < 1
  ) {
    throw new Error("Invalid profiles for Battle Royale match rewards");
  }

  const awards = calculateMatchXpAwards(input.playlistId, input);
  const baseSeasonXp = awards.reduce((total, award) => total + award.xp, 0);
  const rawBoost = athena.stats.attributes.season_match_boost ?? 0;
  if (
    typeof rawBoost !== "number" ||
    !Number.isSafeInteger(rawBoost) ||
    rawBoost < 0
  ) {
    throw new Error("Invalid Battle Pass match XP boost");
  }
  const seasonXp = Math.floor(baseSeasonXp * (1 + rawBoost / 100));
  if (!Number.isSafeInteger(seasonXp)) {
    throw new Error("Battle Royale match XP exceeds the safe integer range");
  }

  const changedProfile = structuredClone(athena);
  const changedCurrencyProfile = structuredClone(currencyProfile);
  const profileChanges: ProfileChange[] = [];
  const currencyProfileChanges: ProfileChange[] = [];
  const beforeLevel = changedProfile.stats.attributes.level ?? 1;
  const beforeBookLevel = changedProfile.stats.attributes.book_level ?? 1;
  let bookXpGained = 0;

  if (seasonXp > 0) {
    bookXpGained = grantSeasonXpToProfile(
      changedProfile,
      table,
      season,
      seasonXp,
      profileChanges
    );
    grantBattlePassStars(changedProfile, profileChanges, table, bookXpGained);
  }

  const tierRewards = reconcileBattlePassRewards(
    changedProfile,
    changedCurrencyProfile,
    table,
    season
  );
  profileChanges.push(...tierRewards.athenaChanges);
  currencyProfileChanges.push(...tierRewards.commonCoreChanges);
  bookXpGained += tierRewards.bookXpGained;

  const victoryLoot: NonNullable<
    MatchRewardResult["rewards"][number]["items"]
  > = [];
  if (input.place === 1 && Object.hasOwn(MATCH_PLACEMENTS, input.playlistId)) {
    for (const templateId of SEASON_2_VICTORY_UMBRELLAS) {
      const alreadyOwned = Object.values(changedProfile.items).some(
        (item) => item.templateId.toLowerCase() === templateId.toLowerCase()
      );
      if (alreadyOwned) continue;

      const itemId = uuid().replace(/-/g, "");
      const item = {
        templateId,
        attributes: {
          max_level_bonus: 0,
          level: 1,
          item_seen: false,
          xp: 0,
          variants: [],
          favorite: false,
        },
        quantity: 1,
      };
      changedProfile.items[itemId] = item;
      profileChanges.push({ changeType: "itemAdded", itemId, item });
      victoryLoot.push({
        itemType: templateId,
        itemGuid: itemId,
        quantity: 1,
        itemProfile: "athena",
      });
    }
  }

  const rewards: MatchRewardResult["rewards"] = awards.map(
    ({ rewardSource, xp }) => ({
      rewardSource,
      score: xp,
      seasonXp: xp,
      bookXp: 0,
    })
  );
  if (victoryLoot.length > 0) {
    rewards.unshift({
      rewardSource: MATCH_REWARD_SOURCE.firstWin,
      score: 0,
      seasonXp: 0,
      bookXp: 0,
      items: victoryLoot,
    });
  }

  return {
    changedProfile,
    profileChanges,
    changedCurrencyProfile,
    currencyProfileChanges,
    rewardResult: {
      levelsGained: Math.max(
        0,
        Number(changedProfile.stats.attributes.level ?? 1) -
          Number(beforeLevel)
      ),
      bookLevelsGained: Math.max(
        0,
        Number(changedProfile.stats.attributes.book_level ?? 1) -
          Number(beforeBookLevel)
      ),
      totalSeasonXpGained: seasonXp,
      totalBookXpGained: bookXpGained,
      prePenaltySeasonXpGained: seasonXp,
      xpMultipliers:
        rawBoost > 0 ? [{ source: 1, amount: rawBoost }] : [],
      rewards,
    },
  };
};

/** Nome do slot que o cliente envia → chave real em locker_slots_data.slots */
const SLOT_MAP: Record<string, string> = {
  character: "Character",
  backpack: "Backpack",
  pickaxe: "Pickaxe",
  glider: "Glider",
  dance: "Dance",
  emote: "Dance",
  itemwrap: "ItemWrap",
  loadingscreen: "LoadingScreen",
  contrail: "SkyDiveContrail",
  skydivecontrail: "SkyDiveContrail",
  musicpack: "MusicPack",
};

const findActiveLockerId = (profile: Profile): string | undefined => {
  const attributes = profile.stats.attributes;
  const loadouts = attributes.loadouts;
  const activeIndex = Number(attributes.active_loadout_index ?? 0);
  if (
    Array.isArray(loadouts) &&
    Number.isSafeInteger(activeIndex) &&
    activeIndex >= 0
  ) {
    const activeLockerId = loadouts[activeIndex];
    if (
      typeof activeLockerId === "string" &&
      profile.items[activeLockerId]?.templateId === LOCKER_TEMPLATE
    ) {
      return activeLockerId;
    }
  }
  return Object.keys(profile.items).find(
    (id) => profile.items[id]?.templateId === LOCKER_TEMPLATE
  );
};

const findItemIdByTemplate = (
  profile: Profile,
  templateId: string
): string | undefined =>
  Object.keys(profile.items).find(
    (id) =>
      profile.items[id]?.templateId.toLowerCase() === templateId.toLowerCase()
  );

const applyLockerSlotChange = (
  profile: Profile,
  lockerId: string,
  targetSlot: string,
  itemToSlot: string,
  indexWithinSlot: number,
  variantUpdates?: unknown
): McpCommandResult => {
  const isDanceSlot = targetSlot === "Dance";
  const isWrapSlot = targetSlot === "ItemWrap";
  const validIndex =
    (isDanceSlot && indexWithinSlot >= 0 && indexWithinSlot <= 5) ||
    (isWrapSlot &&
      ((indexWithinSlot >= 0 && indexWithinSlot <= 7) ||
        indexWithinSlot === -1)) ||
    (!isDanceSlot && !isWrapSlot && indexWithinSlot === 0);
  if (!validIndex || !Number.isSafeInteger(indexWithinSlot)) {
    return { changedItemId: null, changedProfile: profile, profileChanges: [] };
  }

  const inventoryItemId =
    profile.items[itemToSlot] !== undefined
      ? itemToSlot
      : findItemIdByTemplate(profile, itemToSlot);
  const favoriteItemId = inventoryItemId ?? itemToSlot;
  const templateId = inventoryItemId
    ? profile.items[inventoryItemId].templateId
    : itemToSlot;
  const items = { ...(profile.items ?? {}) } as Record<string, any>;
  const variantChanges: ProfileChange[] = [];
  if (Array.isArray(variantUpdates)) {
    const requestedVariants = variantUpdates.filter(
      (variant) => variant !== null
    );
    if (requestedVariants.length > 0) {
      if (!inventoryItemId) {
        return {
          changedItemId: null,
          changedProfile: profile,
          profileChanges: [],
        };
      }

      const cosmetic = structuredClone(items[inventoryItemId]);
      const cosmeticVariants: unknown[] = Array.isArray(
        cosmetic.attributes.variants
      )
        ? [...cosmetic.attributes.variants]
        : [];
      let variantsChanged = false;
      for (const requestedVariant of requestedVariants) {
        if (
          !isRecord(requestedVariant) ||
          typeof requestedVariant.channel !== "string" ||
          typeof requestedVariant.active !== "string"
        ) {
          return {
            changedItemId: null,
            changedProfile: profile,
            profileChanges: [],
          };
        }

        const channel = requestedVariant.channel;
        const active = requestedVariant.active;
        const variantIndex = cosmeticVariants.findIndex(
          (variant) =>
            isRecord(variant) &&
            typeof variant.channel === "string" &&
            variant.channel.toLowerCase() === channel.toLowerCase()
        );
        const existingVariant =
          variantIndex < 0 ? undefined : cosmeticVariants[variantIndex];
        const currentVariant = isRecord(existingVariant)
          ? existingVariant
          : undefined;
        const ownedVariants = Array.isArray(currentVariant?.owned)
          ? currentVariant.owned.filter(
              (variant): variant is string => typeof variant === "string"
            )
          : [];
        const activeIsOwned = ownedVariants.some(
          (variant) => variant.toLowerCase() === active.toLowerCase()
        );
        if (ownedVariants.length > 0 && !activeIsOwned) {
          return {
            changedItemId: null,
            changedProfile: profile,
            profileChanges: [],
          };
        }
        const updatedOwned = activeIsOwned
          ? ownedVariants
          : [...ownedVariants, active];
        const updatedVariant = {
          ...currentVariant,
          channel,
          active,
          owned: updatedOwned,
        };
        if (
          !currentVariant ||
          currentVariant.active !== active ||
          !activeIsOwned
        ) {
          if (variantIndex < 0) cosmeticVariants.push(updatedVariant);
          else cosmeticVariants[variantIndex] = updatedVariant;
          variantsChanged = true;
        }
      }

      if (variantsChanged) {
        cosmetic.attributes.variants = cosmeticVariants;
        items[inventoryItemId] = cosmetic;
        variantChanges.push({
          changeType: "itemAttrChanged",
          itemId: inventoryItemId,
          attributeName: "variants",
          attributeValue: cosmeticVariants,
        });
      }
    }
  }

  const locker = structuredClone(items[lockerId]);
  const slots = locker?.attributes?.locker_slots_data?.slots ?? {};
  const slot = slots[targetSlot] ?? { items: [""] };

  const slotItems: string[] = Array.isArray(slot.items)
    ? [...slot.items]
    : [""];
  if (isDanceSlot || isWrapSlot) {
    const minimumSize = isDanceSlot ? 6 : 8;
    while (slotItems.length < minimumSize) slotItems.push("");
    if (isWrapSlot && indexWithinSlot === -1) {
      for (let index = 0; index < minimumSize; index += 1) {
        slotItems[index] = templateId;
      }
    } else {
      while (slotItems.length <= indexWithinSlot) slotItems.push("");
      slotItems[indexWithinSlot] = templateId;
    }
  } else {
    slotItems.splice(0, slotItems.length, templateId);
  }

  const updatedSlot = { ...slot, items: slotItems };
  if (Array.isArray(variantUpdates)) {
    updatedSlot.activeVariants = variantUpdates;
  } else if (Array.isArray(slot.activeVariants)) {
    updatedSlot.activeVariants = slot.activeVariants;
  } else if (
    [
      "Character",
      "Backpack",
      "Pickaxe",
      "Glider",
      "SkyDiveContrail",
      "ItemWrap",
    ].includes(targetSlot)
  ) {
    updatedSlot.activeVariants = [null];
  }
  slots[targetSlot] = updatedSlot;
  locker.attributes.locker_slots_data.slots = slots;

  const stats = structuredClone(profile.stats);
  const attributes = stats.attributes;
  attributes.last_applied_loadout = lockerId;
  const favoriteChanges: ProfileChange[] = [];
  const setFavoriteStat = (name: string, value: unknown): void => {
    attributes[name] = value;
    favoriteChanges.push({ changeType: "statModified", name, value });
  };
  if (isDanceSlot || isWrapSlot) {
    const favoriteName = isDanceSlot ? "favorite_dance" : "favorite_itemwraps";
    const favorites = Array.isArray(attributes[favoriteName])
      ? [...attributes[favoriteName]]
      : [];
    while (favorites.length < slotItems.length) {
      const itemTemplate = slotItems[favorites.length] ?? "";
      favorites.push(
        itemTemplate
          ? findItemIdByTemplate(profile, itemTemplate) ?? itemTemplate
          : ""
      );
    }
    if (isWrapSlot && indexWithinSlot === -1) {
      for (let index = 0; index < 8; index += 1) {
        favorites[index] = favoriteItemId;
      }
    } else {
      favorites[indexWithinSlot] = favoriteItemId;
    }
    setFavoriteStat(favoriteName, favorites);
  } else {
    setFavoriteStat(`favorite_${targetSlot.toLowerCase()}`, favoriteItemId);
  }

  items[lockerId] = locker;
  const updated: Profile = { ...profile, items, stats };
  bumpRevision(updated);
  return {
    changedItemId: lockerId,
    changedProfile: updated,
    profileChanges: [
      {
        changeType: "itemAttrChanged",
        itemId: lockerId,
        attributeName: "locker_slots_data",
        attributeValue: locker.attributes.locker_slots_data,
      },
      {
        changeType: "statModified",
        name: "last_applied_loadout",
        value: attributes.last_applied_loadout,
      },
      ...favoriteChanges,
      ...variantChanges,
    ],
  };
};

export const equipBattleRoyaleCustomization = (
  profile: Profile,
  body: any
): McpCommandResult => {
  const slotName = String(body?.slotName ?? "").trim().toLowerCase();
  const targetSlot = SLOT_MAP[slotName];
  const itemToSlot =
    typeof body?.itemToSlot === "string" ? body.itemToSlot : "";
  const indexWithinSlot =
    body?.indexWithinSlot === undefined ? 0 : Number(body.indexWithinSlot);
  const lockerId = findActiveLockerId(profile);
  if (
    !targetSlot ||
    !lockerId ||
    !Number.isSafeInteger(indexWithinSlot)
  ) {
    return { changedItemId: null, changedProfile: profile, profileChanges: [] };
  }
  return applyLockerSlotChange(
    profile,
    lockerId,
    targetSlot,
    itemToSlot,
    indexWithinSlot,
    body?.variantUpdates
  );
};

export const setCosmeticLockerSlot = (
  profile: Profile,
  body: any
): McpCommandResult => {
  const targetSlot =
    typeof body?.category === "string"
      ? SLOT_MAP[body.category.trim().toLowerCase()]
      : undefined;
  const lockerId = body?.lockerItem;
  const indexWithinSlot = body?.slotIndex;
  const itemToSlot =
    typeof body?.itemToSlot === "string" ? body.itemToSlot : undefined;
  if (
    !targetSlot ||
    typeof lockerId !== "string" ||
    profile.items[lockerId]?.templateId !== LOCKER_TEMPLATE ||
    typeof indexWithinSlot !== "number" ||
    !Number.isSafeInteger(indexWithinSlot) ||
    itemToSlot === undefined
  ) {
    return { changedItemId: null, changedProfile: profile, profileChanges: [] };
  }
  return applyLockerSlotChange(
    profile,
    lockerId,
    targetSlot,
    itemToSlot,
    indexWithinSlot,
    body?.variantUpdates
  );
};

export const setBattleRoyaleBanner = (
  profile: Profile,
  body: any
): McpCommandResult => {
  const bannerIconId =
    typeof body?.homebaseBannerIconId === "string"
      ? body.homebaseBannerIconId
      : typeof body?.bannerIconTemplateName === "string"
        ? body.bannerIconTemplateName
        : undefined;
  const bannerColorId =
    typeof body?.homebaseBannerColorId === "string"
      ? body.homebaseBannerColorId
      : typeof body?.bannerColorTemplateName === "string"
        ? body.bannerColorTemplateName
        : undefined;
  if (bannerIconId === undefined && bannerColorId === undefined) {
    return { changedItemId: null, changedProfile: profile, profileChanges: [] };
  }

  const items = { ...(profile.items ?? {}) } as Record<string, any>;
  const requestedLockerId =
    typeof body?.lockerItem === "string" ? body.lockerItem : undefined;
  const lockerId =
    requestedLockerId &&
    items[requestedLockerId]?.templateId === LOCKER_TEMPLATE
      ? requestedLockerId
      : requestedLockerId
        ? undefined
        : findActiveLockerId(profile);
  if (!lockerId) {
    return { changedItemId: null, changedProfile: profile, profileChanges: [] };
  }

  const locker = structuredClone(items[lockerId]);
  const attributes = locker.attributes;
  const removePrefix = (value: string, prefix: string): string =>
    value.toLowerCase().startsWith(prefix.toLowerCase())
      ? value.slice(prefix.length)
      : value;
  const changes: ProfileChange[] = [];

  if (bannerIconId !== undefined) {
    const value = removePrefix(bannerIconId, "HomebaseBannerIcon:");
    if (attributes.banner_icon_template !== value) {
      attributes.banner_icon_template = value;
      changes.push({
        changeType: "itemAttrChanged",
        itemId: lockerId,
        attributeName: "banner_icon_template",
        attributeValue: value,
      });
    }
  }
  if (bannerColorId !== undefined) {
    const value = removePrefix(bannerColorId, "HomebaseBannerColor:");
    if (attributes.banner_color_template !== value) {
      attributes.banner_color_template = value;
      changes.push({
        changeType: "itemAttrChanged",
        itemId: lockerId,
        attributeName: "banner_color_template",
        attributeValue: value,
      });
    }
  }

  const stats = structuredClone(profile.stats);
  if (bannerIconId !== undefined) {
    const value = removePrefix(bannerIconId, "HomebaseBannerIcon:");
    if (stats.attributes.banner_icon !== value) {
      stats.attributes.banner_icon = value;
      changes.push({
        changeType: "statModified",
        name: "banner_icon",
        value,
      });
    }
  }
  if (bannerColorId !== undefined) {
    const value = removePrefix(bannerColorId, "HomebaseBannerColor:");
    if (stats.attributes.banner_color !== value) {
      stats.attributes.banner_color = value;
      changes.push({
        changeType: "statModified",
        name: "banner_color",
        value,
      });
    }
  }

  if (changes.length === 0) {
    return { changedItemId: null, changedProfile: profile, profileChanges: [] };
  }

  items[lockerId] = locker;
  const updated: Profile = { ...profile, items, stats };
  bumpRevision(updated);
  return {
    changedItemId: lockerId,
    changedProfile: updated,
    profileChanges: changes,
  };
};

export const markItemsSeen = (
  profile: Profile,
  body: unknown
): McpCommandResult => {
  const requestedIds = isRecord(body)
    ? Array.isArray(body.itemIds)
      ? body.itemIds
      : typeof body.itemId === "string"
        ? [body.itemId]
        : []
    : [];
  const itemIds = [...new Set(requestedIds.filter(
    (itemId): itemId is string => typeof itemId === "string"
  ))];
  if (itemIds.length === 0) {
    return { changedItemId: null, changedProfile: profile, profileChanges: [] };
  }

  const updated = structuredClone(profile);
  const profileChanges: ProfileChange[] = [];
  let firstChangedItemId: string | null = null;
  for (const requestedId of itemIds) {
    const itemId =
      updated.items[requestedId] !== undefined
        ? requestedId
        : Object.keys(updated.items).find(
            (id) =>
              updated.items[id].templateId.toLowerCase() ===
              requestedId.toLowerCase()
          );
    if (!itemId) continue;

    const item = updated.items[itemId];
    if (item.attributes.item_seen === true || item.attributes.item_seen === 1) {
      continue;
    }

    item.attributes.item_seen = true;
    if (firstChangedItemId === null) firstChangedItemId = itemId;
    profileChanges.push({
      changeType: "itemAttrChanged",
      itemId,
      attributeName: "item_seen",
      attributeValue: true,
    });
  }

  if (profileChanges.length === 0) {
    return { changedItemId: null, changedProfile: profile, profileChanges: [] };
  }

  bumpRevision(updated);
  return {
    changedItemId: firstChangedItemId,
    changedProfile: updated,
    profileChanges,
  };
};

export const ensureDailyQuests = (
  profile: Profile,
  now = new Date()
): McpCommandResult => {
  if (profile.profileId !== "athena") {
    return { changedItemId: null, changedProfile: profile, profileChanges: [] };
  }

  const updated = structuredClone(profile);
  const attributes = updated.stats.attributes;
  const questManager = isRecord(attributes.quest_manager)
    ? { ...attributes.quest_manager }
    : {};
  const today = now.toISOString().slice(0, 10);
  const lastLoginDay =
    typeof questManager.dailyLoginInterval === "string"
      ? questManager.dailyLoginInterval.slice(0, 10)
      : "";
  const dailyQuestDefinitions = getDailyQuestDefinitionsForProfile(profile);
  const regularDailyQuestDefinitions = dailyQuestDefinitions.filter(
    (quest) => quest.type === "AthenaDailyQuest"
  );
  const battlePassDailyQuestDefinitions = dailyQuestDefinitions.filter(
    (quest) => quest.type === "AthenaBattlePassQuest"
  );
  const supportedTemplates = new Set(
    dailyQuestDefinitions.map((quest) => quest.templateId.toLowerCase())
  );
  const battlePassTemplates = new Set(
    battlePassDailyQuestDefinitions.map((quest) =>
      quest.templateId.toLowerCase()
    )
  );
  const definitionsByTemplate = new Map(
    dailyQuestDefinitions.map((quest) => [
      quest.templateId.toLowerCase(),
      quest,
    ])
  );
  const dailyQuestItems = Object.entries(updated.items).filter(([, item]) => {
    const templateId = item.templateId.toLowerCase();
    return (
      templateId.startsWith(REGULAR_DAILY_QUEST_PREFIX) ||
      battlePassTemplates.has(templateId)
    );
  });
  const profileChanges: ProfileChange[] = [];

  for (const [itemId, item] of dailyQuestItems) {
    if (!supportedTemplates.has(item.templateId.toLowerCase())) {
      delete updated.items[itemId];
      profileChanges.push({ changeType: "itemRemoved", itemId });
    }
  }

  if (lastLoginDay !== today) {
    for (const [itemId, item] of dailyQuestItems) {
      const templateId = item.templateId.toLowerCase();
      if (regularDailyQuestDefinitions.some(
        (quest) => quest.templateId.toLowerCase() === templateId
      )) {
        delete updated.items[itemId];
        profileChanges.push({ changeType: "itemRemoved", itemId });
      } else if (
        battlePassTemplates.has(templateId) &&
        item.attributes.quest_state === "Claimed"
      ) {
        delete updated.items[itemId];
        profileChanges.push({ changeType: "itemRemoved", itemId });
      }
    }
  } else {
    for (const [itemId, item] of dailyQuestItems) {
      const definition = definitionsByTemplate.get(
        item.templateId.toLowerCase()
      );
      if (!definition) continue;

      for (const objective of definition.objectives) {
        const attr = `completion_${objective}`;
        if (item.attributes[attr] === undefined) {
          item.attributes[attr] = 0;
          profileChanges.push({
            changeType: "itemAttrChanged",
            itemId,
            attributeName: attr,
            attributeValue: 0,
          });
        }
      }

      const objectives = definition.objectives.map((objective) => ({
        target: definition.targets?.[objective],
        progress: item.attributes[`completion_${objective}`],
      }));
      if (
        objectives.some(
          ({ target, progress }) =>
            typeof target !== "number" ||
            typeof progress !== "number" ||
            !Number.isSafeInteger(progress)
        )
      ) {
        continue;
      }

      const allObjectivesComplete = objectives.every(
        ({ target, progress }) =>
          typeof target === "number" &&
          typeof progress === "number" &&
          progress >= target
      );
      const questState = item.attributes.quest_state;
      if (
        (questState === "Completed" && !allObjectivesComplete) ||
        (questState === "Active" && allObjectivesComplete)
      ) {
        const newState = allObjectivesComplete ? "Completed" : "Active";
        const stateChangedAt = now.toISOString();
        updated.items[itemId].attributes.quest_state = newState;
        updated.items[itemId].attributes.last_state_change_time =
          stateChangedAt;
        profileChanges.push(
          {
            changeType: "itemAttrChanged",
            itemId,
            attributeName: "quest_state",
            attributeValue: newState,
          },
          {
            changeType: "itemAttrChanged",
            itemId,
            attributeName: "last_state_change_time",
            attributeValue: stateChangedAt,
          }
        );
      }
    }
  }

  const ownsBattlePass =
    attributes.book_purchased === true &&
    battlePassDailyQuestDefinitions.length > 0;
  for (const [itemId, item] of Object.entries(updated.items)) {
    if (
      !ownsBattlePass &&
      battlePassTemplates.has(item.templateId.toLowerCase())
    ) {
      delete updated.items[itemId];
      profileChanges.push({ changeType: "itemRemoved", itemId });
    }
  }

  const activeRegularDailyQuests = Object.values(updated.items).filter(
    (item) =>
      regularDailyQuestDefinitions.some(
        (quest) =>
          quest.templateId.toLowerCase() === item.templateId.toLowerCase()
      )
  );
  if (activeRegularDailyQuests.length > 3) {
    const excessQuests = Object.entries(updated.items)
      .filter(([, item]) =>
        regularDailyQuestDefinitions.some(
          (quest) =>
            quest.templateId.toLowerCase() === item.templateId.toLowerCase()
        )
      )
      .sort(([, left], [, right]) =>
        String(right.attributes.creation_time ?? "").localeCompare(
          String(left.attributes.creation_time ?? "")
        )
      )
      .slice(0, activeRegularDailyQuests.length - 3);
    for (const [itemId] of excessQuests) {
      delete updated.items[itemId];
      profileChanges.push({ changeType: "itemRemoved", itemId });
    }
  }

  const activeRegularTemplates = new Set(
    Object.values(updated.items)
      .filter((item) =>
        regularDailyQuestDefinitions.some(
          (quest) =>
            quest.templateId.toLowerCase() === item.templateId.toLowerCase()
        )
      )
      .map((item) => item.templateId.toLowerCase())
  );
  const candidates = regularDailyQuestDefinitions.filter(
    (quest) => !activeRegularTemplates.has(quest.templateId.toLowerCase())
  );
  for (let index = candidates.length - 1; index > 0; index -= 1) {
    const otherIndex = randomInt(index + 1);
    [candidates[index], candidates[otherIndex]] = [
      candidates[otherIndex],
      candidates[index],
    ];
  }

  const addQuest = (quest: DailyQuestDefinition): void => {
    const itemId = uuid().replace(/-/g, "");
    const createdAt = now.toISOString();
    const item = {
      templateId: quest.templateId,
      attributes: {
        creation_time: createdAt,
        level: -1,
        item_seen: false,
        sent_new_notification: false,
        xp_reward_scalar: 1,
        quest_state: "Active",
        last_state_change_time: createdAt,
        max_level_bonus: 0,
        xp: 0,
        favorite: false,
        ...Object.fromEntries(
          quest.objectives.map((objective) => [`completion_${objective}`, 0])
        ),
      },
      quantity: 1,
    };
    updated.items[itemId] = item;
    profileChanges.push({ changeType: "itemAdded", itemId, item });
  };

  const questsToCreate = Math.max(0, 3 - activeRegularTemplates.size);
  for (const quest of candidates.slice(0, questsToCreate)) {
    addQuest(quest);
  }

  const hasBattlePassDailyQuest = Object.values(updated.items).some((item) =>
    battlePassTemplates.has(item.templateId.toLowerCase())
  );
  if (ownsBattlePass && !hasBattlePassDailyQuest) {
    const quest =
      battlePassDailyQuestDefinitions[
        randomInt(battlePassDailyQuestDefinitions.length)
      ];
    addQuest(quest);
  }

  const nextQuestManager = {
    ...questManager,
    dailyLoginInterval:
      lastLoginDay === today
        ? questManager.dailyLoginInterval
        : now.toISOString(),
    dailyQuestRerolls:
      lastLoginDay === today
        ? Number(questManager.dailyQuestRerolls ?? 0)
        : 1,
    recentMatchResultIds: Array.isArray(questManager.recentMatchResultIds)
      ? questManager.recentMatchResultIds.filter(
          (matchId): matchId is string => typeof matchId === "string"
        )
      : [],
  };
  if (
    JSON.stringify(attributes.quest_manager) !==
    JSON.stringify(nextQuestManager)
  ) {
    attributes.quest_manager = nextQuestManager;
    profileChanges.push({
      changeType: "statModified",
      name: "quest_manager",
      value: nextQuestManager,
    });
  }

  if (profileChanges.length === 0) {
    return { changedItemId: null, changedProfile: profile, profileChanges: [] };
  }

  bumpRevision(updated);
  const firstAddedItemId = profileChanges.find(
    (change) => change.changeType === "itemAdded"
  )?.itemId;
  return {
    changedItemId:
      typeof firstAddedItemId === "string" ? firstAddedItemId : null,
    changedProfile: updated,
    profileChanges,
  };
};

export const updateDailyQuestProgress = (
  profile: Profile,
  questIdOrTemplateId: string,
  objective: string,
  progress: number,
  completed = false
): McpCommandResult | null => {
  const questEntry =
    profile.items[questIdOrTemplateId] !== undefined
      ? [questIdOrTemplateId, profile.items[questIdOrTemplateId]] as const
      : Object.entries(profile.items).find(
          ([, item]) =>
            item.templateId.toLowerCase() ===
            questIdOrTemplateId.toLowerCase()
        );
  const questId = questEntry?.[0];
  const quest = questEntry?.[1];
  if (
    profile.profileId !== "athena" ||
    !questId ||
    !quest ||
    !isDailyQuestTemplate(quest.templateId) ||
    (quest.attributes.quest_state !== "Active" &&
      quest.attributes.quest_state !== "Completed") ||
    !Number.isSafeInteger(progress) ||
    progress < 0 ||
    progress > 0x7fffffff ||
    !/^[a-z0-9_]+$/i.test(objective)
  ) {
    return null;
  }

  if (quest.attributes.quest_state === "Completed") {
    return {
      changedItemId: null,
      changedProfile: profile,
      profileChanges: [],
    };
  }

  const definition = getDailyQuestDefinitionsForProfile(profile).find(
    (candidate) =>
      candidate.templateId.toLowerCase() === quest.templateId.toLowerCase()
  );
  const progressAttribute = `completion_${objective}`;
  if (
    !definition?.objectives.includes(objective)
  ) {
    return null;
  }

  const currentProgress =
    quest.attributes[progressAttribute] === undefined
      ? 0
      : quest.attributes[progressAttribute];
  if (
    typeof currentProgress !== "number" ||
    !Number.isSafeInteger(currentProgress) ||
    currentProgress < 0
  ) {
    return null;
  }
  const target = definition.targets?.[objective];
  const nextProgress =
    target === undefined ? progress : Math.min(progress, target);
  const effectiveProgress = Math.max(currentProgress, nextProgress);
  const shouldComplete =
    target === undefined ? completed : effectiveProgress >= target;
  if (nextProgress <= currentProgress && !shouldComplete) {
    return {
      changedItemId: null,
      changedProfile: profile,
      profileChanges: [],
    };
  }

  const updated = structuredClone(profile);
  const updatedQuest = updated.items[questId];
  const profileChanges: ProfileChange[] = [];
  if (nextProgress > currentProgress) {
    updatedQuest.attributes[progressAttribute] = nextProgress;
    profileChanges.push({
      changeType: "itemAttrChanged",
      itemId: questId,
      attributeName: progressAttribute,
      attributeValue: nextProgress,
    });
  }
  if (shouldComplete) {
    const stateChangedAt = new Date().toISOString();
    updatedQuest.attributes.quest_state = "Completed";
    updatedQuest.attributes.last_state_change_time = stateChangedAt;
    profileChanges.push(
      {
        changeType: "itemAttrChanged",
        itemId: questId,
        attributeName: "quest_state",
        attributeValue: "Completed",
      },
      {
        changeType: "itemAttrChanged",
        itemId: questId,
        attributeName: "last_state_change_time",
        attributeValue: stateChangedAt,
      }
    );
  }
  bumpRevision(updated);
  return {
    changedItemId: questId,
    changedProfile: updated,
    profileChanges,
  };
};

export interface DailyQuestMatchResult {
  matchId?: string;
  mode: "solo" | "duo" | "squad" | "other";
  place: number;
  kills: number;
}

export const updateDailyQuestsFromMatchResult = (
  profile: Profile,
  result: DailyQuestMatchResult
): McpCommandResult | null => {
  if (
    profile.profileId !== "athena" ||
    (result.matchId !== undefined &&
      !/^[a-z0-9_-]{1,128}$/i.test(result.matchId)) ||
    !Number.isSafeInteger(result.place) ||
    result.place < 1 ||
    !Number.isSafeInteger(result.kills) ||
    result.kills < 0
  ) {
    return null;
  }

  const attributes = profile.stats.attributes;
  const questManager = isRecord(attributes.quest_manager)
    ? attributes.quest_manager
    : undefined;
  if (result.matchId !== undefined && !questManager) return null;
  const processedMatchIds = Array.isArray(questManager?.recentMatchResultIds)
    ? questManager.recentMatchResultIds.filter(
        (matchId): matchId is string => typeof matchId === "string"
      )
    : [];
  if (result.matchId && processedMatchIds.includes(result.matchId)) {
    return { changedItemId: null, changedProfile: profile, profileChanges: [] };
  }

  const getProgressDelta = (objective: string): number => {
    switch (objective) {
      case "daily_athena_play_matches_v3":
      case "athena_battlepass_play_matches":
        return 1;
      case "daily_athena_solo_top50":
      case "athena_battlepass_solo_top50":
        return result.mode === "solo" && result.place <= 50 ? 1 : 0;
      case "daily_athena_solo_top25_v2":
      case "athena_battlepass_solo_top25":
        return result.mode === "solo" && result.place <= 25 ? 1 : 0;
      case "daily_athena_squad_top12":
      case "athena_battlepass_squad_top12":
        return result.mode === "squad" && result.place <= 12 ? 1 : 0;
      case "daily_athena_squad_top6_v2":
      case "athena_battlepass_squad_top6":
        return result.mode === "squad" && result.place <= 6 ? 1 : 0;
      case "athena_daily_kill_players_v2":
        return result.kills;
      default:
        return 0;
    }
  };

  const updated = structuredClone(profile);
  const profileChanges: ProfileChange[] = [];
  let firstChangedItemId: string | null = null;
  const definitions = getDailyQuestDefinitionsForProfile(updated);
  const definitionsByTemplate = new Map(
    definitions.map((definition) => [
      definition.templateId.toLowerCase(),
      definition,
    ])
  );
  for (const [questId, quest] of Object.entries(updated.items)) {
    if (
      !isDailyQuestTemplate(quest.templateId) ||
      quest.attributes.quest_state !== "Active"
    ) {
      continue;
    }
    const definition = definitionsByTemplate.get(
      quest.templateId.toLowerCase()
    );
    if (!definition) continue;

    for (const objective of definition.objectives) {
      const progressAttribute = `completion_${objective}`;
      const currentProgress = quest.attributes[progressAttribute];
      const target = definition.targets?.[objective];
      const delta = getProgressDelta(objective);
      if (
        delta <= 0 ||
        typeof currentProgress !== "number" ||
        !Number.isSafeInteger(currentProgress) ||
        currentProgress < 0 ||
        target === undefined
      ) {
        continue;
      }

      const nextProgress = Math.min(target, currentProgress + delta);
      if (nextProgress === currentProgress) continue;
      quest.attributes[progressAttribute] = nextProgress;
      profileChanges.push({
        changeType: "itemAttrChanged",
        itemId: questId,
        attributeName: progressAttribute,
        attributeValue: nextProgress,
      });
      if (firstChangedItemId === null) firstChangedItemId = questId;

      if (nextProgress >= target) {
        const changedAt = new Date().toISOString();
        quest.attributes.quest_state = "Completed";
        quest.attributes.last_state_change_time = changedAt;
        profileChanges.push(
          {
            changeType: "itemAttrChanged",
            itemId: questId,
            attributeName: "quest_state",
            attributeValue: "Completed",
          },
          {
            changeType: "itemAttrChanged",
            itemId: questId,
            attributeName: "last_state_change_time",
            attributeValue: changedAt,
          }
        );
        break;
      }
    }
  }

  if (result.matchId && questManager) {
    const nextProcessedMatchIds = [...processedMatchIds, result.matchId].slice(
      -500
    );
    const nextQuestManager = {
      ...questManager,
      recentMatchResultIds: nextProcessedMatchIds,
    };
    updated.stats.attributes.quest_manager = nextQuestManager;
    profileChanges.push({
      changeType: "statModified",
      name: "quest_manager",
      value: nextQuestManager,
    });
  }
  if (profileChanges.length === 0) {
    return { changedItemId: null, changedProfile: profile, profileChanges: [] };
  }
  bumpRevision(updated);
  return {
    changedItemId: firstChangedItemId,
    changedProfile: updated,
    profileChanges,
  };
};

const matchResultObjectives = new Set([
  "daily_athena_play_matches_v3",
  "daily_athena_solo_top50",
  "daily_athena_solo_top25_v2",
  "daily_athena_squad_top12",
  "daily_athena_squad_top6_v2",
  "athena_battlepass_play_matches",
  "athena_battlepass_solo_top50",
  "athena_battlepass_solo_top25",
  "athena_battlepass_squad_top12",
  "athena_battlepass_squad_top6",
  "athena_daily_kill_players_v2",
]);

export interface DailyQuestObjectiveAdvance {
  statName: string;
  count: number;
}

export const advanceDailyQuestObjectives = (
  profile: Profile,
  advances: DailyQuestObjectiveAdvance[]
): McpCommandResult | null => {
  if (profile.profileId !== "athena" || !Array.isArray(advances)) return null;

  let updatedProfile = profile;
  const profileChanges: ProfileChange[] = [];
  let firstChangedItemId: string | null = null;
  const definitionsByTemplate = new Map(
    getDailyQuestDefinitionsForProfile(profile).map((definition) => [
      definition.templateId.toLowerCase(),
      definition,
    ])
  );
  for (const advance of advances) {
    if (
      !isRecord(advance) ||
      typeof advance.statName !== "string" ||
      !/^[a-z0-9_]+$/i.test(advance.statName) ||
      !Number.isSafeInteger(advance.count) ||
      advance.count <= 0 ||
      advance.count > 0x7fffffff
    ) {
      return null;
    }

    const objective = advance.statName.toLowerCase();
    if (matchResultObjectives.has(objective)) continue;
    const questEntries = Object.entries(updatedProfile.items);
    for (const [questId, quest] of questEntries) {
      if (quest.attributes.quest_state !== "Active") continue;
      const definition = definitionsByTemplate.get(
        quest.templateId.toLowerCase()
      );
      if (!definition?.objectives.includes(objective)) continue;

      const currentProgress = quest.attributes[`completion_${objective}`];
      if (
        typeof currentProgress !== "number" ||
        !Number.isSafeInteger(currentProgress) ||
        currentProgress < 0 ||
        currentProgress + advance.count > 0x7fffffff
      ) {
        continue;
      }
      const result = updateDailyQuestProgress(
        updatedProfile,
        questId,
        objective,
        currentProgress + advance.count
      );
      if (!result || result.profileChanges.length === 0) continue;
      updatedProfile = result.changedProfile;
      profileChanges.push(...result.profileChanges);
      if (firstChangedItemId === null) firstChangedItemId = questId;
    }
  }

  if (profileChanges.length === 0) {
    return { changedItemId: null, changedProfile: profile, profileChanges: [] };
  }
  return {
    changedItemId: firstChangedItemId,
    changedProfile: updatedProfile,
    profileChanges,
  };
};

export const claimDailyQuestReward = (
  profile: Profile,
  currencyProfile: Profile,
  questIdOrTemplateId: string,
  table: BattlePassRewardTable
): DailyQuestClaimResult => {
  if (
    profile.profileId !== "athena" ||
    currencyProfile.profileId === "athena"
  ) {
    return { ok: false, reason: "quest_not_found" };
  }

  const questEntry =
    profile.items[questIdOrTemplateId] !== undefined
      ? [questIdOrTemplateId, profile.items[questIdOrTemplateId]] as const
      : Object.entries(profile.items).find(
          ([, item]) =>
            item.templateId.toLowerCase() ===
            questIdOrTemplateId.toLowerCase()
        );
  const questId = questEntry?.[0];
  const quest = questEntry?.[1];
  if (!questId || !quest) {
    return { ok: false, reason: "quest_not_found" };
  }

  const definition = getDailyQuestDefinitionsForProfile(profile).find(
    (candidate) =>
      candidate.templateId.toLowerCase() === quest.templateId.toLowerCase()
  );
  if (!definition) {
    return { ok: false, reason: "quest_not_found" };
  }
  const alreadyClaimed = quest.attributes.quest_state === "Claimed";
  if (
    !alreadyClaimed &&
    (quest.attributes.quest_state !== "Completed" ||
      definition.objectives.some((objective) => {
        const target = definition.targets?.[objective];
        const progress = quest.attributes[`completion_${objective}`];
        return (
          target === undefined ||
          typeof progress !== "number" ||
          !Number.isSafeInteger(progress) ||
          progress < target
        );
      }))
  ) {
    return { ok: false, reason: "quest_not_completed" };
  }
  if (!definition.rewards) {
    return { ok: false, reason: "reward_unavailable" };
  }
  const season = profile.stats.attributes.season_num;
  if (typeof season !== "number" || !Number.isSafeInteger(season)) {
    return { ok: false, reason: "reward_unavailable" };
  }
  const expectedCurrencyProfileId =
    season === 2 ? "profile0" : "common_core";
  if (currencyProfile.profileId !== expectedCurrencyProfileId) {
    return { ok: false, reason: "reward_unavailable" };
  }
  if (alreadyClaimed) {
    const updated = structuredClone(profile);
    const updatedCurrencyProfile = structuredClone(currencyProfile);
    const profileChanges: ProfileChange[] = [];
    const currencyProfileChanges: ProfileChange[] = [];
    const lootItems: Array<Record<string, unknown>> = [];
    const legacyBattleStars = takeLegacyBattleStars(
      updatedCurrencyProfile,
      currencyProfileChanges
    );
    if (legacyBattleStars > 0) {
      grantBattlePassStars(
        updated,
        profileChanges,
        table,
        legacyBattleStars
      );
      const tierRewards = reconcileBattlePassRewards(
        updated,
        updatedCurrencyProfile,
        table,
        season
      );
      profileChanges.push(...tierRewards.athenaChanges);
      currencyProfileChanges.push(...tierRewards.commonCoreChanges);
      lootItems.push(...tierRewards.lootResult);
      bumpRevision(updated);
      if (currencyProfileChanges.length > 0) {
        bumpRevision(updatedCurrencyProfile);
      }
    }
    return {
      ok: true,
      changedProfile: updated,
      profileChanges,
      changedCurrencyProfile: updatedCurrencyProfile,
      currencyProfileChanges,
      questTemplateId: quest.templateId,
      lootItems,
      battleStarsAwarded: legacyBattleStars,
    };
  }

  const seasonalXpTemplate = SEASONAL_XP_TEMPLATE.toLowerCase();
  const rewards = Object.entries(definition.rewards);
  if (
    rewards.length === 0 ||
    rewards.some(([templateId, quantity]) => {
      const normalizedTemplateId = templateId.toLowerCase();
      return (
        (normalizedTemplateId !== seasonalXpTemplate &&
          normalizedTemplateId !== BATTLE_STAR_TEMPLATE.toLowerCase()) ||
        !Number.isSafeInteger(quantity) ||
        quantity <= 0
      );
    })
  ) {
    return { ok: false, reason: "reward_unavailable" };
  }

  let configuredXp = 0;
  let configuredBattleStars = 0;
  for (const [templateId, quantity] of rewards) {
    if (templateId.toLowerCase() === seasonalXpTemplate) {
      configuredXp += quantity;
    } else {
      configuredBattleStars += quantity;
    }
  }
  const bookLevel = profile.stats.attributes.book_level;
  const maxBookLevel = Math.max(
    table.paidRewards.length,
    table.freeRewards.length
  );
  if (
    !Number.isSafeInteger(configuredXp) ||
    !Number.isSafeInteger(configuredBattleStars) ||
    typeof bookLevel !== "number" ||
    !Number.isSafeInteger(bookLevel) ||
    bookLevel < 0 ||
    maxBookLevel < 1
  ) {
    return { ok: false, reason: "reward_unavailable" };
  }

  const atTierCap = bookLevel >= maxBookLevel;
  const xpQuantity = atTierCap ? 1000 : configuredXp;
  const questBattleStars = atTierCap ? 0 : configuredBattleStars;
  if (xpQuantity <= 0 || (!atTierCap && questBattleStars <= 0)) {
    return { ok: false, reason: "reward_unavailable" };
  }

  const updated = structuredClone(profile);
  const updatedQuest = updated.items[questId];
  const profileChanges: ProfileChange[] = [];
  const lootItems: Array<Record<string, unknown>> = [];
  const updatedCurrencyProfile = structuredClone(currencyProfile);
  const currencyProfileChanges: ProfileChange[] = [];
  const legacyBattleStars = takeLegacyBattleStars(
    updatedCurrencyProfile,
    currencyProfileChanges
  );
  const levelStars = grantSeasonXpToProfile(
    updated,
    table,
    season,
    xpQuantity,
    profileChanges
  );
  const battleStarsAwarded =
    legacyBattleStars + questBattleStars + levelStars;
  grantBattlePassStars(
    updated,
    profileChanges,
    table,
    battleStarsAwarded
  );
  const tierRewards = reconcileBattlePassRewards(
    updated,
    updatedCurrencyProfile,
    table,
    season
  );
  profileChanges.push(...tierRewards.athenaChanges);
  currencyProfileChanges.push(...tierRewards.commonCoreChanges);
  lootItems.push(...tierRewards.lootResult);

  const stateChangedAt = new Date().toISOString();
  updatedQuest.attributes.quest_state = "Claimed";
  updatedQuest.attributes.last_state_change_time = stateChangedAt;
  profileChanges.push(
    {
      changeType: "itemAttrChanged",
      itemId: questId,
      attributeName: "quest_state",
      attributeValue: "Claimed",
    },
    {
      changeType: "itemAttrChanged",
      itemId: questId,
      attributeName: "last_state_change_time",
      attributeValue: stateChangedAt,
    }
  );

  bumpRevision(updated);
  if (currencyProfileChanges.length > 0) {
    bumpRevision(updatedCurrencyProfile);
  }
  return {
    ok: true,
    changedProfile: updated,
    profileChanges,
    changedCurrencyProfile: updatedCurrencyProfile,
    currencyProfileChanges,
    questTemplateId: quest.templateId,
    lootItems,
    battleStarsAwarded,
  };
};

export const rerollDailyQuest = (
  profile: Profile,
  questId: string,
  now = new Date()
): McpCommandResult => {
  const quest = profile.items[questId];
  const questManager = profile.stats.attributes.quest_manager;
  if (
    profile.profileId !== "athena" ||
    !quest ||
    !quest.templateId.toLowerCase().startsWith("quest:athenadaily") ||
    !isRecord(questManager) ||
    questManager.dailyLoginInterval?.toString().slice(0, 10) !==
      now.toISOString().slice(0, 10) ||
    questManager.dailyQuestRerolls !== 1
  ) {
    return { changedItemId: null, changedProfile: profile, profileChanges: [] };
  }

  const otherDailyTemplates = new Set(
    Object.entries(profile.items)
      .filter(
        ([itemId, item]) =>
          itemId !== questId &&
          item.templateId.toLowerCase().startsWith("quest:athenadaily")
      )
      .map(([, item]) => item.templateId.toLowerCase())
  );
  const definition = getDailyQuestDefinitionsForProfile(profile).find(
    (candidate) =>
      candidate.templateId.toLowerCase() === quest.templateId.toLowerCase()
  );
  const replacements = getDailyQuestDefinitionsForProfile(profile)
    .filter(
      (candidate) =>
        candidate.type === definition?.type &&
        candidate.templateId.toLowerCase() !== quest.templateId.toLowerCase() &&
        !otherDailyTemplates.has(candidate.templateId.toLowerCase())
    )
    .sort((left, right) => {
      const seed = `${profile.accountId}:${now.toISOString().slice(0, 10)}:${questId}`;
      const leftHash = createHash("sha256")
        .update(`${seed}:${left.templateId}`)
        .digest("hex");
      const rightHash = createHash("sha256")
        .update(`${seed}:${right.templateId}`)
        .digest("hex");
      return leftHash.localeCompare(rightHash);
    });
  const replacement = replacements[0];
  if (!replacement) {
    return { changedItemId: null, changedProfile: profile, profileChanges: [] };
  }

  const updated = structuredClone(profile);
  const nowIso = now.toISOString();
  const newQuestId = uuid().replace(/-/g, "");
  const newQuest = {
    templateId: replacement.templateId,
    attributes: {
      creation_time: nowIso,
      level: -1,
      item_seen: false,
      sent_new_notification: false,
      xp_reward_scalar: 1,
      quest_state: "Active",
      last_state_change_time: nowIso,
      max_level_bonus: 0,
      xp: 0,
      favorite: false,
      ...Object.fromEntries(
        replacement.objectives.map((objective) => [`completion_${objective}`, 0])
      ),
    },
    quantity: 1,
  };
  delete updated.items[questId];
  updated.items[newQuestId] = newQuest;
  const updatedQuestManager = {
    ...questManager,
    dailyQuestRerolls: 0,
  };
  updated.stats.attributes.quest_manager = updatedQuestManager;
  bumpRevision(updated);
  return {
    changedItemId: newQuestId,
    changedProfile: updated,
    profileChanges: [
      { changeType: "itemRemoved", itemId: questId },
      { changeType: "itemAdded", itemId: newQuestId, item: newQuest },
      {
        changeType: "statModified",
        name: "quest_manager",
        value: updatedQuestManager,
      },
    ],
  };
};

export const removeGiftBox = (
  profile: Profile,
  body: unknown
): McpCommandResult => {
  const giftBoxItemId =
    isRecord(body) && typeof body.giftBoxItemId === "string"
      ? body.giftBoxItemId
      : undefined;
  const giftBox = giftBoxItemId
    ? profile.items[giftBoxItemId]
    : undefined;
  if (
    !giftBoxItemId ||
    !giftBox?.templateId.toLowerCase().startsWith("giftbox:")
  ) {
    return { changedItemId: null, changedProfile: profile, profileChanges: [] };
  }

  const updated = structuredClone(profile);
  delete updated.items[giftBoxItemId];
  bumpRevision(updated);
  return {
    changedItemId: giftBoxItemId,
    changedProfile: updated,
    profileChanges: [{ changeType: "itemRemoved", itemId: giftBoxItemId }],
  };
};

export const purchaseCatalogOffer = (
  athenaProfile: Profile,
  currencyProfile: Profile,
  offer: CatalogOffer,
  purchaseQuantity = 1,
  rewardTable?: BattlePassRewardTable
): CatalogPurchaseResult => {
  if (
    !Number.isSafeInteger(purchaseQuantity) ||
    purchaseQuantity < 1 ||
    (offer.type !== "battle_pass_tier" && purchaseQuantity !== 1)
  ) {
    return { ok: false, reason: "invalid_purchase_quantity" };
  }

  if (
    offer.type !== "item" &&
    (!rewardTable ||
      (offer.type === "battle_pass" &&
        offer.offerId !== rewardTable.battleBundleOfferId &&
        offer.offerId !== rewardTable.battlePassOfferId) ||
      (offer.type === "battle_pass_tier" &&
        offer.offerId !== rewardTable.tierOfferId))
  ) {
    return { ok: false, reason: "battle_pass_rewards_unavailable" };
  }

  if (offer.type === "item") {
    if (
      offer.itemGrants.some((grant) =>
        Object.values(athenaProfile.items).some(
          (item) =>
            item.templateId.toLowerCase() === grant.templateId.toLowerCase()
        )
      )
    ) {
      return { ok: false, reason: "item_already_owned" };
    }
  } else if (offer.type === "battle_pass") {
    const purchasedOffers =
      athenaProfile.stats.attributes.purchased_bp_offers;
    if (
      athenaProfile.stats.attributes.book_purchased === true ||
      (Array.isArray(purchasedOffers) &&
        purchasedOffers.some(
          (entry) =>
            entry === offer.offerId ||
            (typeof entry === "object" &&
              entry !== null &&
              "offerId" in entry &&
              entry.offerId === offer.offerId)
        ))
    ) {
      return { ok: false, reason: "battle_pass_already_owned" };
    }
  } else {
    const currentLevel = Number(athenaProfile.stats.attributes.book_level);
    const currentBookLevel =
      Number.isSafeInteger(currentLevel) && currentLevel > 0
        ? currentLevel
        : 1;
    if (
      currentBookLevel >= (rewardTable?.paidRewards.length ?? 100) ||
      purchaseQuantity >
        (rewardTable?.paidRewards.length ?? 100) - currentBookLevel
    ) {
      return { ok: false, reason: "battle_pass_tier_limit" };
    }
  }

  const totalPrice = offer.price * purchaseQuantity;
  if (!Number.isSafeInteger(totalPrice)) {
    return { ok: false, reason: "invalid_purchase_quantity" };
  }

  const currencyItemId = Object.keys(currencyProfile.items).find(
    (id) => currencyProfile.items[id].templateId === MTX_CURRENCY_TEMPLATE
  );
  if (!currencyItemId) return { ok: false, reason: "currency_missing" };

  const currentBalance = currencyProfile.items[currencyItemId].quantity;
  if (!Number.isSafeInteger(currentBalance) || currentBalance < 0) {
    return { ok: false, reason: "currency_missing" };
  }
  if (currentBalance < totalPrice) {
    return { ok: false, reason: "insufficient_funds" };
  }

  const updatedAthena = structuredClone(athenaProfile);
  const updatedCurrencyProfile = structuredClone(currencyProfile);
  const athenaChanges: ProfileChange[] = [];
  const currencyProfileChanges: ProfileChange[] = [];
  let paidLoot: Array<Record<string, unknown>> = [];
  let lootResult: Array<Record<string, unknown>> = [];

  if (offer.type === "battle_pass") {
    const attributes = updatedAthena.stats.attributes;
    attributes.season_num = offer.season;
    attributes.book_purchased = true;
    const purchasedOffers = Array.isArray(attributes.purchased_bp_offers)
      ? [...attributes.purchased_bp_offers]
      : [];
    purchasedOffers.push({
      offerId: offer.offerId,
      bIsFreePassReward: false,
      purchaseDate: new Date().toISOString(),
      lootResult: [],
      currencyType: "MtxCurrency",
      totalCurrencyPaid: offer.price,
    });
    attributes.purchased_bp_offers = purchasedOffers;

    athenaChanges.push({
      changeType: "statModified",
      name: "season_num",
      value: offer.season,
    });
    athenaChanges.push({
      changeType: "statModified",
      name: "book_purchased",
      value: true,
    });
    athenaChanges.push({
      changeType: "statModified",
      name: "purchased_bp_offers",
      value: purchasedOffers,
    });

    if (offer.grantLevels > 0) {
      const currentLevel = Number(attributes.book_level);
      const startingLevel =
        Number.isSafeInteger(currentLevel) && currentLevel > 0
          ? currentLevel
          : 1;
      attributes.book_level = Math.min(
        startingLevel + offer.grantLevels,
        rewardTable!.paidRewards.length
      );
      athenaChanges.push({
        changeType: "statModified",
        name: "book_level",
        value: attributes.book_level,
      });
    }

    const rewardResult = reconcileBattlePassRewards(
      updatedAthena,
      updatedCurrencyProfile,
      rewardTable!,
      offer.season
    );
    athenaChanges.push(...rewardResult.athenaChanges);
    currencyProfileChanges.push(...rewardResult.commonCoreChanges);
    paidLoot = rewardResult.paidLoot;
    lootResult = paidLoot;
    const purchaseRecord = purchasedOffers[purchasedOffers.length - 1];
    purchaseRecord.lootResult = paidLoot;

    const giftBoxId = uuid().replace(/-/g, "");
    const giftBox = {
      templateId: "Giftbox:GB_BattlePass",
      attributes: {
        max_level_bonus: 0,
        fromAccountId: "",
        lootList: paidLoot,
      },
      quantity: 1,
    };
    updatedCurrencyProfile.items[giftBoxId] = giftBox;
    currencyProfileChanges.push({
      changeType: "itemAdded",
      itemId: giftBoxId,
      item: giftBox,
    });

    const tokenTemplateId = `Token:athena_s${offer.season}_nobattlebundleoption_token`;
    const existingTokenId = Object.keys(updatedCurrencyProfile.items).find(
      (id) =>
        updatedCurrencyProfile.items[id].templateId.toLowerCase() ===
        tokenTemplateId.toLowerCase()
    );
    if (!existingTokenId) {
      const tokenId = `Token:Athena_S${offer.season}_NoBattleBundleOption_Token`;
      const token = {
        templateId: tokenTemplateId,
        attributes: {
          max_level_bonus: 0,
          level: 1,
          item_seen: true,
          xp: 0,
          favorite: false,
        },
        quantity: 1,
      };
      updatedCurrencyProfile.items[tokenId] = token;
      currencyProfileChanges.push({
        changeType: "itemAdded",
        itemId: tokenId,
        item: token,
      });
    }
  } else if (offer.type === "battle_pass_tier") {
    const attributes = updatedAthena.stats.attributes;
    const currentLevel = Number(attributes.book_level);
    const currentBookLevel =
      Number.isSafeInteger(currentLevel) && currentLevel > 0
        ? currentLevel
        : 1;
    attributes.season_num = offer.season;
    attributes.book_level = currentBookLevel + purchaseQuantity;

    const purchasedTierOffers = Array.isArray(
      attributes.purchased_battle_pass_tier_offers
    )
      ? [...attributes.purchased_battle_pass_tier_offers]
      : [];
    purchasedTierOffers.push(offer.offerId);
    attributes.purchased_battle_pass_tier_offers = purchasedTierOffers;

    athenaChanges.push(
      {
        changeType: "statModified",
        name: "season_num",
        value: offer.season,
      },
      {
        changeType: "statModified",
        name: "book_level",
        value: attributes.book_level,
      },
      {
        changeType: "statModified",
        name: "purchased_battle_pass_tier_offers",
        value: purchasedTierOffers,
      }
    );

    const rewardResult = reconcileBattlePassRewards(
      updatedAthena,
      updatedCurrencyProfile,
      rewardTable!,
      offer.season
    );
    athenaChanges.push(...rewardResult.athenaChanges);
    currencyProfileChanges.push(...rewardResult.commonCoreChanges);
    lootResult = rewardResult.lootResult;

    const giftBoxId = uuid().replace(/-/g, "");
    const giftBox = {
      templateId: "Giftbox:GB_BattlePass",
      attributes: {
        max_level_bonus: 0,
        fromAccountId: "",
        lootList: lootResult,
      },
      quantity: 1,
    };
    updatedCurrencyProfile.items[giftBoxId] = giftBox;
    currencyProfileChanges.push({
      changeType: "itemAdded",
      itemId: giftBoxId,
      item: giftBox,
    });
  } else {
    for (const grant of offer.itemGrants) {
      const item = {
        templateId: grant.templateId,
        attributes: {
          max_level_bonus: 0,
          level: 1,
          item_seen: false,
          xp: 0,
          variants: [],
          favorite: false,
        },
        quantity: grant.quantity,
      };
      updatedAthena.items[grant.templateId] = item;
      athenaChanges.push({
        changeType: "itemAdded",
        itemId: grant.templateId,
        item,
      });
      lootResult.push({
        itemType: grant.templateId,
        itemGuid: grant.templateId,
        itemProfile: "athena",
        quantity: grant.quantity,
      });
    }
  }

  if (totalPrice > 0) {
    updatedCurrencyProfile.items[currencyItemId].quantity =
      updatedCurrencyProfile.items[currencyItemId].quantity - totalPrice;
    setQuantityChange(
      currencyProfileChanges,
      currencyItemId,
      updatedCurrencyProfile.items[currencyItemId].quantity
    );
    bumpRevision(updatedCurrencyProfile);
  } else if (currencyProfileChanges.length > 0) {
    bumpRevision(updatedCurrencyProfile);
  }

  bumpRevision(updatedAthena);
  return {
    ok: true,
    athenaProfile: updatedAthena,
    currencyProfile: updatedCurrencyProfile,
    athenaChanges,
    currencyProfileChanges,
    price: totalPrice,
    lootResult,
  };
};