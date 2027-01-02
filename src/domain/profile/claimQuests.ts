import { Profile, ProfileChange } from "./Profile";
import type { BattlePassRewardTable } from "./commands";
import { getDailyQuests } from "../../infrastructure/catalog/DailyQuests";
import { getBattlePassRewardTable } from "../../infrastructure/catalog/BattlePassRewards";

/**
 * Resgata as diárias em Completed lendo o prêmio do config da season.
 *
 * O claimDailyQuestReward do commands.ts recusa a diária da season 12 com reward_unavailable (a
 * validação exige Battle Stars e a season 12 paga só XP sazonal). Aqui o prêmio é lido direto de
 * getDailyQuests(season): AccountResource:athenaseasonalxp vira XP no perfil pela curva e a quest
 * vai para Claimed, que é o estado que o cliente 12.41 espera.
 */
const SEASONAL_XP_TEMPLATE = "accountresource:athenaseasonalxp";
const BATTLE_STAR_TEMPLATES: string[] = [
  "accountresource:athenaseasonalbp",
  "accountresource:athenabattlestar",
];

const setStatChange = (changes: ProfileChange[], name: string, value: unknown): void => {
  const existing = changes.find((c) => c.changeType === "statModified" && c.name === name);
  if (existing) {
    existing.value = value;
    return;
  }
  changes.push({ changeType: "statModified", name, value });
};

/**
 * Credita XP sazonal no perfil: sobe level/xp/accountLevel pela curva da season e, em
 * temporadas xpOnly (12+), espelha o tier do passe no nível.
 */
export const addSeasonXp = (
  profile: Profile,
  amount: number,
  table: BattlePassRewardTable | null,
  changes: ProfileChange[]
): number => {
  if (!(amount > 0)) return 0;
  const attributes = profile.stats.attributes as Record<string, any>;
  const curve: number[] = Array.isArray((table as any)?.seasonXpToNextLevel)
    ? (table as any).seasonXpToNextLevel
    : [];
  const currentLevel = Number(attributes.level ?? 1);
  const currentXp = Number(attributes.xp ?? 0);
  const maxLevel = curve.length + 1;

  let level = currentLevel;
  let xp = currentXp + Math.floor(amount);
  while (curve.length > 0 && level < maxLevel) {
    const xpToNext = Number(curve[level - 1]);
    if (!Number.isFinite(xpToNext) || xpToNext <= 0) break;
    if (xp < xpToNext) break;
    xp -= xpToNext;
    level += 1;
  }
  if (curve.length > 0 && level === maxLevel) xp = 0;

  const currentAccountLevel = Number(attributes.accountLevel ?? currentLevel);
  const accountLevel =
    (currentAccountLevel >= currentLevel ? currentAccountLevel : currentLevel) + (level - currentLevel);

  attributes.xp = xp;
  attributes.level = level;
  attributes.accountLevel = accountLevel;
  setStatChange(changes, "xp", xp);
  setStatChange(changes, "level", level);
  setStatChange(changes, "accountLevel", accountLevel);

  if ((table as any)?.xpOnlySeason === true) {
    // Season 12: o tier do passe e o proprio nivel (sem Battle Stars).
    const numBookLevels = Number((table as any)?.numBookLevels ?? 100) || 100;
    const tier = Math.min(level, numBookLevels);
    const bookXp = tier >= numBookLevels ? 0 : xp;
    if (Number(attributes.book_level ?? 0) !== tier) {
      attributes.book_level = tier;
      setStatChange(changes, "book_level", tier);
    }
    if (Number(attributes.book_xp ?? 0) !== bookXp) {
      attributes.book_xp = bookXp;
      setStatChange(changes, "book_xp", bookXp);
    }
  } else if (table) {
    // Fora das temporadas xpOnly: niveis viram estrelas do passe.
    const maxTier = Math.max(table.paidRewards.length, table.freeRewards.length);
    const currentTier = Number(attributes.book_level ?? 1);
    const currentStars = Number(attributes.book_xp ?? 0);
    let tier = currentTier;
    let total = currentStars + Math.max(0, (level - currentLevel) * 2);
    while (tier < maxTier && table.battleStarsPerTier > 0 && total >= table.battleStarsPerTier) {
      total -= table.battleStarsPerTier;
      tier += 1;
    }
    if (tier === maxTier) total = 0;
    attributes.book_level = tier;
    attributes.book_xp = total;
    setStatChange(changes, "book_level", tier);
    setStatChange(changes, "book_xp", total);
  }

  return level - currentLevel;
};

export const claimCompletedQuests = (
  accountId: string,
  profile: Profile,
  season: number
): { claimed: number; xp: number; changes: ProfileChange[] } => {
  const changes: ProfileChange[] = [];
  let claimed = 0;
  let totalXp = 0;

  const table = getBattlePassRewardTable(season);
  const definitions = getDailyQuests(season);
  const byTemplate = new Map(definitions.map((d) => [d.templateId.toLowerCase(), d]));
  const completed = Object.entries(profile.items)
    .filter(([, item]) => item?.attributes?.quest_state === "Completed")
    .map(([itemId]) => itemId);
  if (completed.length === 0) return { claimed, xp: totalXp, changes };

  const now = new Date().toISOString();
  for (const itemId of completed) {
    const item = profile.items[itemId];
    if (!item) continue;
    const definition = byTemplate.get(item.templateId.toLowerCase());
    if (!definition) {
      console.log(
        `[gs][quests] claim sem definicao | account=${accountId} | quest=${itemId} | template=${item.templateId}`
      );
      continue;
    }

    let questXp = 0;
    let questStars = 0;
    for (const [rewardTemplate, quantity] of Object.entries(definition.rewards ?? {})) {
      const normalized = rewardTemplate.toLowerCase();
      const qty = Number(quantity) || 0;
      if (qty <= 0) continue;
      if (normalized === SEASONAL_XP_TEMPLATE) {
        questXp += qty;
      } else if (BATTLE_STAR_TEMPLATES.includes(normalized)) {
        questStars += qty;
      } else {
        console.log(
          `[gs][quests] reward nao tratado | account=${accountId} | template=${rewardTemplate} | qty=${qty}`
        );
      }
    }

    if (questXp > 0) {
      addSeasonXp(profile, questXp, table, changes);
      totalXp += questXp;
    }
    if (questStars > 0) {
      const attributes = profile.stats.attributes as Record<string, any>;
      const stars = Number(attributes.book_xp ?? 0) + questStars;
      attributes.book_xp = stars;
      setStatChange(changes, "book_xp", stars);
    }

    item.attributes.quest_state = "Claimed";
    item.attributes.last_state_change_time = now;
    changes.push({
      changeType: "itemAttrChanged",
      itemId,
      attributeName: "quest_state",
      attributeValue: "Claimed",
    } as any);
    changes.push({
      changeType: "itemAttrChanged",
      itemId,
      attributeName: "last_state_change_time",
      attributeValue: now,
    } as any);

    claimed += 1;
    console.log(
      `[gs][quests] claim | account=${accountId} | quest=${itemId} | template=${item.templateId} | xp=${questXp} | stars=${questStars}`
    );
  }

  return { claimed, xp: totalXp, changes };
};
