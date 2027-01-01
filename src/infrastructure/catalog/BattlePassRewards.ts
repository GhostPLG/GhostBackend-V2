import fs from "fs";
import path from "path";
import type {
  BattlePassRewardTable,
  BattlePassRewardTier,
} from "../../domain/profile/commands";

export interface BattlePassSeasonReward {
  level: number;
  rewards: BattlePassRewardTier;
}

export interface BattlePassRewardConfig extends BattlePassRewardTable {
  seasonRewards: BattlePassSeasonReward[];
  xpOnlySeason: boolean;
  numBookLevels: number;
  numSeasonLevels: number;
}

/**
 * Na 12.x (passe XP-only, `xpOnlySeason: true`) não existe Battle Star: o tier do
 * passe acompanha o nível de season, não um contador de estrelas. Devolver um
 * limiar inatingível desliga o avanço de tier por estrela no grantBattlePassStars
 * sem precisar mexer no commands.ts.
 */
const STAR_THRESHOLD_DISABLED = 2_000_000_000;

/**
 * Oferta do Battle Bundle (Battle Pass + 25 tiers, 2800 V-Bucks) por season.
 * A 12.41 tinha esse bundle na loja, mas o objeto `season` do athena.json da
 * build só lista os ids do passe e do tier avulso. Sem o id, a loja não gera a
 * oferta (getSeasonConfigBattlePassOffers só cria o bundle se ele existir).
 * É um id interno nosso: o cliente compra o offerId que servimos no catálogo e
 * a validação de compra é feita aqui contra este valor.
 */
const BUNDLE_OFFER_IDS: Record<number, string> = {
  12: "A4C1E9F27B3D4A5E8C6B1D9F0E2A7C53",
};

const configPath = (season: number) =>
  path.join(
    __dirname,
    "..",
    "..",
    "..",
    "Config",
    `battlepass_season${season}.json`
  );
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const validateRewardTiers = (
  value: unknown,
  name: string
): BattlePassRewardTier[] => {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) {
    throw new Error(`${name} must contain between 1 and 100 level entries`);
  }

  return value.map((tier, index) => {
    if (!isRecord(tier)) {
      throw new Error(`${name}[${index}] must be an object`);
    }

    const rewards: BattlePassRewardTier = {};
    for (const [templateId, quantity] of Object.entries(tier)) {
      if (
        templateId.length === 0 ||
        typeof quantity !== "number" ||
        !Number.isSafeInteger(quantity) ||
        quantity <= 0
      ) {
        throw new Error(
          `Invalid reward at ${name}[${index}].${templateId}`
        );
      }
      rewards[templateId] = quantity;
    }
    return rewards;
  });
};
const validateSeasonXpCurve = (
  value: unknown,
  season: number
): number[] => {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(
      `seasonXpToNextLevel must contain the Season ${season} XP thresholds`
    );
  }

  return value.map((threshold, index) => {
    if (
      typeof threshold !== "number" ||
      !Number.isSafeInteger(threshold) ||
      threshold <= 0
    ) {
      throw new Error(
        `Invalid Season ${season} XP threshold at level ${index + 1}`
      );
    }
    return threshold;
  });
};

/**
 * `seasonRewards`: [{ level, rewards: [{ templateId, quantity }] }] no build.
 * Vira [{ level, rewards: { templateId: quantity } }] para reusar o tipo de tier
 * que o commands.ts já concede (grantItem). Ordenado por level.
 */
const validateSeasonRewards = (value: unknown): BattlePassSeasonReward[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error("seasonRewards must be an array");
  }

  return value
    .map((entry, index) => {
      if (!isRecord(entry)) {
        throw new Error(`seasonRewards[${index}] must be an object`);
      }
      const level = entry.level;
      if (
        typeof level !== "number" ||
        !Number.isSafeInteger(level) ||
        level < 1
      ) {
        throw new Error(`Invalid seasonRewards[${index}].level`);
      }
      const rewardsList = entry.rewards;
      if (!Array.isArray(rewardsList) || rewardsList.length === 0) {
        throw new Error(
          `seasonRewards[${index}].rewards must be a non-empty array`
        );
      }

      const rewards: BattlePassRewardTier = {};
      rewardsList.forEach((reward, rewardIndex) => {
        if (!isRecord(reward)) {
          throw new Error(
            `seasonRewards[${index}].rewards[${rewardIndex}] must be an object`
          );
        }
        const templateId = reward.templateId;
        const quantity = reward.quantity;
        if (
          typeof templateId !== "string" ||
          templateId.length === 0 ||
          typeof quantity !== "number" ||
          !Number.isSafeInteger(quantity) ||
          quantity <= 0
        ) {
          throw new Error(
            `Invalid seasonRewards[${index}].rewards[${rewardIndex}]`
          );
        }
        rewards[templateId] = (rewards[templateId] ?? 0) + quantity;
      });
      return { level, rewards };
    })
    .sort((a, b) => a.level - b.level);
};

const parsePositiveInteger = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : fallback;

/**
 * Tabela placeholder usada quando Config/battlepass_seasonN.json não existe.
 */
const PLACEHOLDER_TIER_COUNT = 100;
const PLACEHOLDER_XP_PER_LEVEL = 1000;

const buildPlaceholderTable = (season: number): BattlePassRewardConfig => ({
  battlePassOfferId: `Placeholder_Season${season}_BattlePass`,
  tierOfferId: `Placeholder_Season${season}_BattlePass_Tier`,
  battleStarsPerTier: 1,
  seasonXpToNextLevel: Array.from(
    { length: PLACEHOLDER_TIER_COUNT },
    () => PLACEHOLDER_XP_PER_LEVEL
  ),
  paidRewards: Array.from({ length: PLACEHOLDER_TIER_COUNT }, () => ({})),
  freeRewards: Array.from({ length: PLACEHOLDER_TIER_COUNT }, () => ({})),
  seasonRewards: [],
  xpOnlySeason: false,
  numBookLevels: PLACEHOLDER_TIER_COUNT,
  numSeasonLevels: PLACEHOLDER_TIER_COUNT + 1,
});

export const getBattlePassRewardTable = (
  season: number
): BattlePassRewardConfig => {
  if (!Number.isSafeInteger(season) || season < 1) {
    throw new Error(`Invalid Battle Pass season: ${season}`);
  }
  const filePath = configPath(season);
  if (!fs.existsSync(filePath)) {
    console.warn(
      `[catalog] battlepass_season${season}.json ausente; usando tabela placeholder sem recompensas`
    );
    return buildPlaceholderTable(season);
  }

  const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf-8"));
  if (!isRecord(parsed)) {
    throw new Error(`Battle Pass reward configuration for season ${season} must be an object`);
  }

  const battleBundleOfferId = parsed.battleBundleOfferId;
  const battlePassOfferId = parsed.battlePassOfferId;
  const tierOfferId = parsed.tierOfferId;
  const battleStarsPerTier = parsed.battleStarsPerTier;
  if (
    battleBundleOfferId !== undefined &&
    (typeof battleBundleOfferId !== "string" || !battleBundleOfferId)
  ) {
    throw new Error(
      "Invalid battleBundleOfferId in Battle Pass reward configuration"
    );
  }
  if (typeof battlePassOfferId !== "string" || !battlePassOfferId) {
    throw new Error("Invalid battlePassOfferId in Battle Pass reward configuration");
  }
  if (typeof tierOfferId !== "string" || !tierOfferId) {
    throw new Error("Invalid tierOfferId in Battle Pass reward configuration");
  }
  if (
    typeof battleStarsPerTier !== "number" ||
    !Number.isSafeInteger(battleStarsPerTier) ||
    battleStarsPerTier <= 0
  ) {
    throw new Error("Invalid battleStarsPerTier in Battle Pass reward configuration");
  }

  const paidRewards = validateRewardTiers(parsed.paidRewards, "paidRewards");
  const freeRewards = validateRewardTiers(parsed.freeRewards, "freeRewards");
  const tierCount = Math.max(paidRewards.length, freeRewards.length);
  while (paidRewards.length < tierCount) paidRewards.push({});
  while (freeRewards.length < tierCount) freeRewards.push({});
  if (tierCount > 100) {
    console.warn(
      `[catalog] battlepass_season${season}: ${tierCount} tiers (> 100); truncando em 100`
    );
    paidRewards.length = 100;
    freeRewards.length = 100;
  }

  const seasonXpToNextLevel = validateSeasonXpCurve(
    parsed.seasonXpToNextLevel,
    season
  );
  const xpOnlySeason = parsed.xpOnlySeason === true;
  const bundleOfferId =
    typeof battleBundleOfferId === "string"
      ? battleBundleOfferId
      : BUNDLE_OFFER_IDS[season];

  return {
    ...(bundleOfferId ? { battleBundleOfferId: bundleOfferId } : {}),
    battlePassOfferId,
    tierOfferId,
    battleStarsPerTier: xpOnlySeason
      ? STAR_THRESHOLD_DISABLED
      : battleStarsPerTier,
    seasonXpToNextLevel,
    paidRewards,
    freeRewards,
    seasonRewards: validateSeasonRewards(parsed.seasonRewards),
    xpOnlySeason,
    numBookLevels: parsePositiveInteger(
      parsed.numBookLevels,
      paidRewards.length
    ),
    numSeasonLevels: parsePositiveInteger(
      parsed.numSeasonLevels,
      seasonXpToNextLevel.length + 1
    ),
  };
};
