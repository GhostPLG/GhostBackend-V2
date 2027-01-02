import { randomUUID } from "crypto";
import type { Profile, ProfileChange } from "./Profile";
import type { BattlePassRewardTable } from "./commands";

/**
 * Concede os itens de tier do passe que estao faltando no perfil.
 *
 * O reconcileBattlePassRewards grava as chaves de resgate (season:free:N / season:paid:N) em
 * battle_pass_rewards_granted. Nos logs de 12.41 as chaves estavam la (claimedEntries=3) e os
 * itens nao (itemChanges=0, emote do tier 2 ausente). Como a chave ja existe, a reconciliacao nao
 * tenta mais. Esta funcao ignora as chaves e confere template por template: se o item nao esta no
 * perfil, adiciona. Idempotente - rodar de novo nao duplica nada.
 *
 * Alem disso, cria o Giftbox:GB_BattlePass no common_core com o lootList dos itens concedidos — e o
 * giftbox que o cliente abre no lobby, o mesmo que a compra de tier (PurchaseCatalogEntry) gera.
 */
const MTX_GIVEAWAY_TEMPLATE = "currency:mtxgiveaway";
const MTX_CURRENCY_TEMPLATE = "currency:mtxpurchased";
const GIFTBOX_TEMPLATE = "Giftbox:GB_BattlePass";

const isStackable = (templateId: string): boolean => {
  const normalized = templateId.toLowerCase();
  return normalized.startsWith("token:") || normalized.startsWith("accountresource:");
};

const findItemId = (profile: Profile, templateId: string): string | undefined =>
  Object.keys(profile.items).find(
    (id) => profile.items[id]?.templateId?.toLowerCase() === templateId.toLowerCase()
  );

const findMtxCurrencyId = (currency: Profile): string | undefined => {
  const exact = findItemId(currency, MTX_CURRENCY_TEMPLATE);
  if (exact) return exact;
  return Object.keys(currency.items).find((id) =>
    String(currency.items[id]?.templateId ?? "").toLowerCase().startsWith("currency:mtx")
  );
};

export interface TierRewardGrant {
  tier: number;
  track: "free" | "paid";
  templateId: string;
  itemId: string;
  quantity: number;
  profile: "athena" | "common_core";
}

export interface TierRewardGrantResult {
  athenaChanges: ProfileChange[];
  currencyChanges: ProfileChange[];
  granted: TierRewardGrant[];
  giftBoxId: string | null;
}

/**
 * Itens concedidos no UpdateQuests que ainda nao foram mostrados. O ticket de fim de partida e o
 * recordresults (que responde FAthenaRewardResult); o UpdateQuests chega antes dele. Aqui o que
 * sobra do UpdateQuests espera pelo recordresults.
 */
const PENDING_TTL_MS = 15 * 60 * 1000;
const pendingByAccount = new Map<string, { at: number; grants: TierRewardGrant[] }>();

export const queueTierRewards = (accountId: string, grants: TierRewardGrant[]): void => {
  if (!accountId || grants.length === 0) return;
  const existing = pendingByAccount.get(accountId);
  const merged = existing ? [...existing.grants, ...grants] : [...grants];
  pendingByAccount.set(accountId, { at: Date.now(), grants: merged });
};

export const takePendingTierRewards = (accountId: string): TierRewardGrant[] => {
  if (!accountId) return [];
  const entry = pendingByAccount.get(accountId);
  if (!entry) return [];
  pendingByAccount.delete(accountId);
  if (Date.now() - entry.at > PENDING_TTL_MS) return [];
  return entry.grants;
};

export const grantMissingTierRewards = (
  athena: Profile,
  currency: Profile,
  table: BattlePassRewardTable | null,
  season: number
): TierRewardGrantResult => {
  const result: TierRewardGrantResult = {
    athenaChanges: [],
    currencyChanges: [],
    granted: [],
    giftBoxId: null,
  };
  if (!table) return result;

  const maxTier = Math.max(table.paidRewards?.length ?? 0, table.freeRewards?.length ?? 0);
  if (maxTier < 1) return result;

  const attributes = athena.stats.attributes as Record<string, any>;
  const numBookLevels = Number((table as any).numBookLevels ?? maxTier) || maxTier;
  const throughTier = Math.min(Number(attributes.book_level ?? 1), maxTier, numBookLevels);
  const purchased = attributes.book_purchased === true;
  if (throughTier < 1) return result;

  for (let tier = 1; tier <= throughTier; tier += 1) {
    const tracks: Array<{ name: "free" | "paid"; rewards: Record<string, number> }> = [
      { name: "free", rewards: (table.freeRewards?.[tier - 1] ?? {}) as Record<string, number> },
    ];
    if (purchased) {
      tracks.push({
        name: "paid",
        rewards: (table.paidRewards?.[tier - 1] ?? {}) as Record<string, number>,
      });
    }

    for (const track of tracks) {
      for (const [templateId, quantity] of Object.entries(track.rewards ?? {})) {
        const qty = Number(quantity) || 0;
        if (qty <= 0) continue;

        if (templateId.toLowerCase() === MTX_GIVEAWAY_TEMPLATE) {
          let existingId = findMtxCurrencyId(currency);
          if (!existingId) {
            existingId = randomUUID().replace(/-/g, "");
            const created = {
              templateId: "Currency:MtxPurchased",
              attributes: {
                max_level_bonus: 0,
                level: 1,
                item_seen: true,
                xp: 0,
                favorite: false,
              },
              quantity: qty,
            };
            currency.items[existingId] = created as any;
            result.currencyChanges.push({
              changeType: "itemAdded",
              itemId: existingId,
              item: created,
            } as any);
            result.granted.push({
              tier,
              track: track.name,
              templateId,
              itemId: existingId,
              quantity: qty,
              profile: "common_core",
            });
            console.log(
              `[tier] v-bucks sem item de moeda no common_core: criado Currency:MtxPurchased | +${qty}`
            );
            continue;
          }
          const item = currency.items[existingId];
          item.quantity = (Number(item.quantity) || 0) + qty;
          result.currencyChanges.push({
            changeType: "itemQuantityChanged",
            itemId: existingId,
            quantity: item.quantity,
          } as any);
          result.granted.push({
            tier,
            track: track.name,
            templateId,
            itemId: existingId,
            quantity: qty,
            profile: "common_core",
          });
          continue;
        }

        const existingId = findItemId(athena, templateId);
        if (existingId) {
          if (!isStackable(templateId)) continue;
          const item = athena.items[existingId];
          item.quantity = (Number(item.quantity) || 0) + qty;
          result.athenaChanges.push({
            changeType: "itemQuantityChanged",
            itemId: existingId,
            quantity: item.quantity,
          } as any);
          result.granted.push({
            tier,
            track: track.name,
            templateId,
            itemId: existingId,
            quantity: qty,
            profile: "athena",
          });
          continue;
        }

        const itemId = randomUUID().replace(/-/g, "");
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
          quantity: qty,
        };
        athena.items[itemId] = item as any;
        result.athenaChanges.push({ changeType: "itemAdded", itemId, item } as any);
        result.granted.push({
          tier,
          track: track.name,
          templateId,
          itemId,
          quantity: qty,
          profile: "athena",
        });
      }
    }
  }

  // Giftbox com o loot dos itens concedidos — e o que o cliente abre no lobby, igual ao comprar
  // um tier do passe (PurchaseCatalogEntry cria Giftbox:GB_BattlePass com lootList).
  if (result.granted.length > 0) {
    const giftBoxId = randomUUID().replace(/-/g, "");
    const lootList = result.granted.map((g) => ({
      itemType: g.templateId,
      itemGuid: g.itemId,
      itemProfile: g.profile,
      quantity: g.quantity,
    }));
    const giftBox = {
      templateId: GIFTBOX_TEMPLATE,
      attributes: { max_level_bonus: 0, fromAccountId: "", lootList },
      quantity: 1,
    };
    currency.items[giftBoxId] = giftBox as any;
    result.currencyChanges.push({ changeType: "itemAdded", itemId: giftBoxId, item: giftBox } as any);
    result.giftBoxId = giftBoxId;
    console.log(
      `[tier] giftbox criado | itemId=${giftBoxId} | loot=${lootList
        .map((l) => l.itemType)
        .join(",")}`
    );
  }

  return result;
};
