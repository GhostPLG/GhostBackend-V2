import fs from "fs";
import path from "path";
import type {
  BattlePassRewardTable,
  BattlePassRewardTier,
} from "../../domain/profile/commands";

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
 * Tabela placeholder usada quando Config/battlepass_seasonN.json não existe.
 *
 * A validação do loader exige ao menos 1 tier e uma curva de XP não vazia, então
 * não dá para devolver lista vazia. Aqui sai uma tabela com a forma da season 12
 * (100 tiers, sem recompensas) e curva neutra: o QueryProfile do athena volta e o
 * lobby abre, mas o passe não entrega item nenhum até o JSON real ser gerado a
 * partir do gamedata do build.
 */
const PLACEHOLDER_TIER_COUNT = 100;
const PLACEHOLDER_XP_PER_LEVEL = 1000;

const buildPlaceholderTable = (season: number): BattlePassRewardTable => ({
  battlePassOfferId: `Placeholder_Season${season}_BattlePass`,
  tierOfferId: `Placeholder_Season${season}_BattlePass_Tier`,
  battleStarsPerTier: 1,
  seasonXpToNextLevel: Array.from(
    { length: PLACEHOLDER_TIER_COUNT },
    () => PLACEHOLDER_XP_PER_LEVEL
  ),
  paidRewards: Array.from({ length: PLACEHOLDER_TIER_COUNT }, () => ({})),
  freeRewards: Array.from({ length: PLACEHOLDER_TIER_COUNT }, () => ({})),
});

export const getBattlePassRewardTable = (
  season: number
): BattlePassRewardTable => {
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
  if (paidRewards.length !== freeRewards.length) {
    throw new Error("paidRewards and freeRewards must have the same number of levels");
  }

  return {
    ...(typeof battleBundleOfferId === "string" ? { battleBundleOfferId } : {}),
    battlePassOfferId,
    tierOfferId,
    battleStarsPerTier,
    seasonXpToNextLevel: validateSeasonXpCurve(
      parsed.seasonXpToNextLevel,
      season
    ),
    paidRewards,
    freeRewards,
  };
};
