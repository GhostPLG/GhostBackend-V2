/**
 * O XP de temporada dos prêmios de nível do Battle Pass é creditado direto no
 * perfil (grantSeasonXpToProfile), sem passar pelo recordLoot — por isso não
 * entra no lootList do GiftBox: GB_BattlePass e a tela de recompensa não o
 * mostra. Aqui purchaseCatalogOffer é envolvido para acrescentar as entradas
 * de XP recém-creditadas ao lootResult (o mesmo array usado no lootList do
 * giftbox e na notificação CatalogPurchase), sem tocar em commands.ts.
 */
const SEASONAL_XP_TEMPLATE = "accountresource:athenaseasonalxp";
const REWARD_CLAIMS_ATTRIBUTE = "battle_pass_rewards_granted";

type RewardTier = Record<string, number>;

type RewardTable = {
  paidRewards: RewardTier[];
  freeRewards: RewardTier[];
};

let installed = false;

const claimsOf = (profile: any): string[] => {
  const claims = profile?.stats?.attributes?.[REWARD_CLAIMS_ATTRIBUTE];
  return Array.isArray(claims)
    ? claims.filter(
        (claim: unknown): claim is string => typeof claim === "string"
      )
    : [];
};

const tierXpOf = (
  table: RewardTable,
  track: string,
  level: number
): { templateId: string; quantity: number } | null => {
  const tiers = track === "paid" ? table?.paidRewards : table?.freeRewards;
  const tier = Array.isArray(tiers) ? tiers[level - 1] : undefined;
  if (!tier) return null;
  for (const [templateId, quantity] of Object.entries(tier)) {
    if (
      templateId.toLowerCase() === SEASONAL_XP_TEMPLATE &&
      typeof quantity === "number" &&
      quantity > 0
    ) {
      return { templateId, quantity };
    }
  }
  return null;
};

const addXpLoot = (
  result: any,
  athenaBefore: any,
  table: RewardTable | undefined
): void => {
  if (!result?.ok || !Array.isArray(result.lootResult) || !table) return;
  const previous = new Set(claimsOf(athenaBefore));
  const fresh = claimsOf(result.athenaProfile).filter(
    (claim) => !previous.has(claim) && claim.includes(":season-xp:")
  );
  for (const claim of fresh) {
    // `${season}:${track}:season-xp:${level}`
    const parts = claim.split(":");
    const track = parts[1];
    const level = Number(parts[3]);
    if (!Number.isSafeInteger(level) || level < 1) continue;
    const xp = tierXpOf(table, track, level);
    if (!xp) continue;
    result.lootResult.push({
      itemType: xp.templateId,
      itemGuid: xp.templateId,
      itemProfile: "athena",
      quantity: xp.quantity,
    });
  }
};

export const installBattlePassXpLootFix = (): void => {
  if (installed) return;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const commands = require("./commands") as Record<string, any>;
  const original = commands.purchaseCatalogOffer;
  if (typeof original !== "function") return;
  commands.purchaseCatalogOffer = (
    athenaProfile: any,
    currencyProfile: any,
    offer: any,
    purchaseQuantity?: number,
    rewardTable?: RewardTable
  ) => {
    const result = original(
      athenaProfile,
      currencyProfile,
      offer,
      purchaseQuantity,
      rewardTable
    );
    addXpLoot(result, athenaProfile, rewardTable);
    return result;
  };
  installed = true;
};
