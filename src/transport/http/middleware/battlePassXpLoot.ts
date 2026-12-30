import { Request, Response, NextFunction } from "express";
import fs from "fs";
import path from "path";

/**
 * O XP de temporada dos prêmios de nível do Battle Pass é creditado direto no
 * perfil (grantSeasonXpToProfile), sem passar pelo recordLoot — por isso não
 * entra no lootList do GiftBox: GB_BattlePass e a tela de recompensa não o
 * mostra. Este middleware corrige a RESPOSTA: quando um perfil volta com
 * claims novas de XP, acrescenta as entradas correspondentes no lootList do
 * giftbox e no lootResult das notificações.
 *
 * Cuidado 1: na resposta o mesmo array pode ser referenciado em mais de um
 * lugar (paidLoot vira lootList do giftbox E lootResult da notificação), então
 * cada array é tratado uma única vez (WeakSet).
 * Cuidado 2: dois níveis podem dar o MESMO XP (2 x 1000) — a deduplicação é
 * por CONTAGEM de ocorrências, não por existência.
 */

const REWARD_CLAIMS_ATTRIBUTE = "battle_pass_rewards_granted";
const SEASONAL_XP_TEMPLATE = "accountresource:athenaseasonalxp";

interface RewardTier {
  [templateId: string]: number;
}

interface RewardTable {
  paidRewards: RewardTier[];
  freeRewards: RewardTier[];
}

let cachedTable: RewardTable | null | undefined;

const loadRewardTable = (): RewardTable | null => {
  if (cachedTable !== undefined) return cachedTable;
  try {
    const file = path.join(
      __dirname,
      "..",
      "..",
      "..",
      "..",
      "Config",
      "battlepass_season7.json"
    );
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
    cachedTable = {
      paidRewards: Array.isArray(parsed?.paidRewards) ? parsed.paidRewards : [],
      freeRewards: Array.isArray(parsed?.freeRewards) ? parsed.freeRewards : [],
    };
  } catch {
    cachedTable = null;
  }
  return cachedTable;
};

const isRecord = (value: unknown): value is Record<string, any> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const walk = (
  node: unknown,
  visit: (value: Record<string, any>) => void,
  depth = 0,
  seen = new WeakSet<object>()
): void => {
  if (depth > 12) return;
  if (Array.isArray(node)) {
    if (seen.has(node)) return;
    seen.add(node);
    for (const item of node) walk(item, visit, depth + 1, seen);
    return;
  }
  if (!isRecord(node)) return;
  if (seen.has(node)) return;
  seen.add(node);
  visit(node);
  for (const value of Object.values(node)) walk(value, visit, depth + 1, seen);
};

const tierXpQuantity = (
  table: RewardTable,
  track: string,
  level: number
): { templateId: string; quantity: number } | null => {
  const tiers = track === "paid" ? table.paidRewards : table.freeRewards;
  const tier = Array.isArray(tiers) ? tiers[level - 1] : undefined;
  if (!isRecord(tier)) return null;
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

const claimsKey = (accountId: string): string => `claims:${accountId}`;
const seenClaims = new Map<string, Set<string>>();

const readClaims = (body: unknown): string[] | null => {
  let found: string[] | null = null;
  walk(body, (node) => {
    if (
      node.changeType === "statModified" &&
      node.name === REWARD_CLAIMS_ATTRIBUTE &&
      Array.isArray(node.value)
    ) {
      found = node.value.filter(
        (claim: unknown): claim is string => typeof claim === "string"
      );
    }
  });
  return found;
};

const signature = (item: Record<string, any>): string =>
  `${String(item.itemType).toLowerCase()}|${String(item.itemGuid).toLowerCase()}|${String(item.quantity)}`;

const appendXpEntries = (
  body: unknown,
  entries: Array<Record<string, unknown>>
): void => {
  if (entries.length === 0) return;
  const handledLists = new WeakSet<unknown>();

  const pushInto = (list: unknown[]): void => {
    if (handledLists.has(list)) return;
    handledLists.add(list);

    // quantas entradas de cada assinatura queremos no total
    const wanted = new Map<string, number>();
    for (const entry of entries) {
      const key = signature(entry);
      wanted.set(key, (wanted.get(key) ?? 0) + 1);
    }
    // quantas já existem na lista
    const present = new Map<string, number>();
    for (const item of list) {
      if (!isRecord(item) || typeof item.itemType !== "string") continue;
      const key = signature(item);
      present.set(key, (present.get(key) ?? 0) + 1);
    }
    // completa apenas a diferença (permite 2 x 1000 sem duplicar o que já havia)
    for (const entry of entries) {
      const key = signature(entry);
      const have = present.get(key) ?? 0;
      const want = wanted.get(key) ?? 0;
      if (have < want) {
        list.push(entry);
        present.set(key, have + 1);
      }
    }
  };

  // lootList do GiftBox (itemAdded com templateId Giftbox:...)
  walk(body, (node) => {
    if (
      node.changeType === "itemAdded" &&
      isRecord(node.item) &&
      typeof node.item.templateId === "string" &&
      node.item.templateId.toLowerCase().startsWith("giftbox:")
    ) {
      const attributes = isRecord(node.item.attributes)
        ? node.item.attributes
        : (node.item.attributes = {});
      const lootList: unknown[] = Array.isArray(attributes.lootList)
        ? attributes.lootList
        : (attributes.lootList = []);
      pushInto(lootList);
    }

    // lootResult das notificações (CatalogPurchase)
    if (isRecord(node.lootResult) && Array.isArray(node.lootResult.items)) {
      pushInto(node.lootResult.items);
    }
  });
};

export const battlePassXpLootMiddleware = (
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  if (!req.path.includes("/profile/")) {
    next();
    return;
  }

  const originalJson = res.json.bind(res);
  res.json = (body: any) => {
    try {
      const claims = readClaims(body);
      if (claims) {
        const accountId = String(req.params?.accountId ?? "").toLowerCase();
        const key = claimsKey(accountId);
        const previous = seenClaims.get(key);
        const nextSet = new Set(claims);
        seenClaims.set(key, nextSet);

        if (previous) {
          const table = loadRewardTable();
          if (table) {
            const entries: Array<Record<string, unknown>> = [];
            for (const claim of claims) {
              if (previous.has(claim) || !claim.includes(":season-xp:")) continue;
              const parts = claim.split(":");
              const track = parts[1];
              const level = Number(parts[3]);
              if (!Number.isSafeInteger(level) || level < 1) continue;
              const xp = tierXpQuantity(table, track, level);
              if (!xp) continue;
              entries.push({
                itemType: xp.templateId,
                itemGuid: xp.templateId,
                itemProfile: "athena",
                quantity: xp.quantity,
              });
            }
            appendXpEntries(body, entries);
          }
        }
      }
    } catch {
      // nunca derrubar a resposta por causa do patch
    }
    return originalJson(body);
  };
  next();
};
