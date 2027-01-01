import { v4 as uuid } from "uuid";
import { Profile, ProfileChange } from "./Profile";

/**
 * Recompensa de nível de season: o `seasonRewards` do AthenaSeason<N>.
 *
 * Na 12.41 (Chapter 2 Season 2) o passe é XP-only e os marcos de nível de season
 * (100, 150, 200, 250, 300) dão emblemas de banner (`BannerToken:bannertoken_0xx_s12_badge_N`),
 * diferente dos tiers do passe (`book_level`), que são 100 e dão cosméticos.
 */
export interface SeasonRewardEntry {
  level: number;
  rewards: Record<string, number>;
}

const alreadyOwned = (profile: Profile, templateId: string): boolean => {
  const normalized = templateId.toLowerCase();
  return Object.values(profile.items).some(
    (item) => item.templateId.toLowerCase() === normalized
  );
};

/**
 * Concede os emblemas dos marcos de nível de season atravessados entre
 * `previousLevel` (exclusivo) e `newLevel` (inclusivo).
 *
 * A marca de concessão é a posse do item: o templateId do emblema é único por
 * marco, então um nível já alcançado não entrega o mesmo emblema de novo, e
 * subir vários níveis de uma vez (XP grande, claim de quest, compra de nível)
 * entrega todos os marcos do intervalo na ordem.
 *
 * Retorna quantos itens foram concedidos.
 */
export const grantSeasonRewardsForLevel = (
  profile: Profile,
  seasonRewards: SeasonRewardEntry[],
  previousLevel: number,
  newLevel: number,
  changes: ProfileChange[]
): number => {
  if (!Array.isArray(seasonRewards) || seasonRewards.length === 0) return 0;
  if (
    !Number.isSafeInteger(previousLevel) ||
    !Number.isSafeInteger(newLevel) ||
    newLevel <= previousLevel
  ) {
    return 0;
  }

  let granted = 0;
  for (const entry of seasonRewards) {
    if (entry.level <= previousLevel || entry.level > newLevel) continue;
    for (const [templateId, quantity] of Object.entries(entry.rewards)) {
      if (!Number.isSafeInteger(quantity) || quantity <= 0) continue;
      if (alreadyOwned(profile, templateId)) continue;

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
        quantity,
      };
      profile.items[itemId] = item;
      changes.push({ changeType: "itemAdded", itemId, item });
      granted += 1;
    }
  }
  return granted;
};
