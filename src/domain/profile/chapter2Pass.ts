import { Profile, ProfileChange } from "./Profile";
import {
  claimDailyQuestReward,
  type BattlePassRewardTable,
  type DailyQuestClaimResult,
} from "./commands";
import { getDailyQuests } from "../../infrastructure/catalog/DailyQuests";

/**
 * Chapter 2 (12.x) — o passe é XP-only (`xpOnlySeason: true` no AthenaSeason12):
 *  - o tier do passe (`book_level`) acompanha o nivel de season (`level`),
 *    limitado ao total de tiers (100 na 12.41);
 *  - as daily quests são resgatadas automaticamente ao completar, sem o cliente
 *    precisar mandar ClaimQuestReward.
 *
 * Estes helpers são chamados nos pontos em que o nivel de season sobe e em que
 * uma quest passa a "Completed".
 */

const setStatChange = (
  changes: ProfileChange[],
  name: string,
  value: unknown
): void => {
  const existing = changes.find(
    (change) => change.changeType === "statModified" && change.name === name
  );
  if (existing) {
    existing.value = value;
    return;
  }
  changes.push({ changeType: "statModified", name, value });
};

/**
 * Alinha `book_level` ao nivel de season quando o passe é XP-only.
 * Tier = min(level, total de tiers); `book_xp` zera porque nao existe Battle Star.
 * Retorna true quando alterou algo.
 */
export const syncBookLevelToSeasonLevel = (
  profile: Profile,
  table: BattlePassRewardTable,
  changes: ProfileChange[]
): boolean => {
  if ((table as { xpOnlySeason?: boolean }).xpOnlySeason !== true) return false;

  const attributes = profile.stats.attributes;
  const level = attributes.level;
  if (
    typeof level !== "number" ||
    !Number.isSafeInteger(level) ||
    level < 1
  ) {
    return false;
  }
  const maxTier = Math.max(table.paidRewards.length, table.freeRewards.length);
  if (maxTier < 1) return false;

  const tier = Math.min(level, maxTier);
  const previousTier = attributes.book_level ?? 1;
  const previousBookXp = attributes.book_xp ?? 0;
  if (previousTier === tier && previousBookXp === 0) return false;

  attributes.book_level = tier;
  attributes.book_xp = 0;
  setStatChange(changes, "book_level", tier);
  setStatChange(changes, "book_xp", 0);
  return true;
};

/**
 * Resgata automaticamente toda daily quest que estiver em `Completed`.
 * Reaproveita claimDailyQuestReward (que já concede o XP de season, sobe o nivel,
 * reaplica o tier e reconcilia as recompensas do passe) e acumula as mudanças
 * numa única resposta de perfil.
 *
 * Retorna null quando não há nada a resgatar.
 */
export const autoClaimCompletedDailyQuests = (
  profile: Profile,
  currencyProfile: Profile,
  table: BattlePassRewardTable
): DailyQuestClaimResult | null => {
  if (profile.profileId !== "athena" || currencyProfile.profileId === "athena") {
    return null;
  }
  const season = profile.stats.attributes.season_num;
  if (typeof season !== "number" || !Number.isSafeInteger(season)) {
    return null;
  }
  const definitions = getDailyQuests(season);
  if (definitions.length === 0) return null;
  const known = new Set(
    definitions.map((definition) => definition.templateId.toLowerCase())
  );

  let currentProfile = profile;
  let currentCurrency = currencyProfile;
  const profileChanges: ProfileChange[] = [];
  const currencyProfileChanges: ProfileChange[] = [];
  const lootItems: Array<Record<string, unknown>> = [];
  let battleStarsAwarded = 0;
  let questTemplateId = "";
  let claimed = false;

  for (const [questId, quest] of Object.entries(profile.items)) {
    if (!known.has(quest.templateId.toLowerCase())) continue;
    if (quest.attributes?.quest_state !== "Completed") continue;

    const result = claimDailyQuestReward(
      currentProfile,
      currentCurrency,
      questId,
      table
    );
    if (!result.ok) continue;

    currentProfile = result.changedProfile;
    currentCurrency = result.changedCurrencyProfile;
    profileChanges.push(...result.profileChanges);
    currencyProfileChanges.push(...result.currencyProfileChanges);
    lootItems.push(...result.lootItems);
    battleStarsAwarded += result.battleStarsAwarded;
    questTemplateId = result.questTemplateId;
    claimed = true;
  }

  if (!claimed) return null;
  return {
    ok: true,
    changedProfile: currentProfile,
    profileChanges,
    changedCurrencyProfile: currentCurrency,
    currencyProfileChanges,
    questTemplateId,
    lootItems,
    battleStarsAwarded,
  };
};
