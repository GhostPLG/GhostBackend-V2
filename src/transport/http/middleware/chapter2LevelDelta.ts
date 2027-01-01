import { Request, Response, NextFunction } from "express";
import { ProfileModel } from "../../../infrastructure/persistence/schemas/profile";
import { getBattlePassRewardTable } from "../../../infrastructure/catalog/BattlePassRewards";
import { normalizeVariantUpdates } from "../../../domain/profile/variants";

/**
 * Middleware do Chapter 2 (12.x). Correções que o commands.ts não faz:
 *
 *  1. Compra de tier/passe: injeta `level`/`accountLevel`/`xp` no delta do athena
 *     e grava as chaves faltantes de `battle_pass_rewards_granted`.
 *  2. RemoveGiftBox: o cliente manda `giftBoxItemIds` (array) e o comando só lê
 *     `giftBoxItemId` (string).
 *  3. Estilos das skins (SetCosmeticLockerSlot / EquipBattleRoyaleCustomization):
 *     - reduz os nomes `Cosmetics.Variant.Channel.X` / `.Property.Y` para os
 *       tags curtos que o perfil guarda;
 *     - completa `slotIndex` (0 quando ausente) e resolve `itemToSlot` pelo slot
 *       do locker quando o cliente não manda;
 *     - pré-grava o estilo escolhido em `owned` do item (o comando recusa
 *       aplicar estilo que não esteja em owned).
 *
 * IMPORTANTE: este middleware é registrado no app (antes dos routers), então
 * `req.params` está vazio. O accountId é extraído da URL.
 */

const STAT = "statModified";
const REWARD_CLAIMS_ATTRIBUTE = "battle_pass_rewards_granted";
const LOCKER_TEMPLATE = "cosmeticlocker:cosmeticlocker_athena";

const CATEGORY_ALIASES: Record<string, string> = {
  character: "Character",
  outfit: "Character",
  backpack: "Backpack",
  backbling: "Backpack",
  pickaxe: "Pickaxe",
  harvestingtool: "Pickaxe",
  glider: "Glider",
  dance: "Dance",
  emote: "Dance",
  itemwrap: "ItemWrap",
  wrap: "ItemWrap",
  loadingscreen: "LoadingScreen",
  contrail: "SkyDiveContrail",
  skydivecontrail: "SkyDiveContrail",
  musicpack: "MusicPack",
};

/** `/fortnite/api/game/v2/profile/<accountId>/client/...` → accountId. */
const accountIdFromRequest = (req: Request): string => {
  const fromParams = String(req.params?.accountId ?? "");
  if (fromParams) return fromParams;
  const match = /\/profile\/([^/]+)\//i.exec(req.originalUrl ?? req.url ?? "");
  return match ? decodeURIComponent(match[1]) : "";
};

const hasStat = (changes: Array<Record<string, unknown>>, name: string): boolean =>
  changes.some((change) => change?.changeType === STAT && change?.name === name);

const pushStat = (
  changes: Array<Record<string, unknown>>,
  name: string,
  value: unknown
): void => {
  if (hasStat(changes, name)) return;
  changes.push({ changeType: STAT, name, value });
};

const isRecord = (value: unknown): value is Record<string, any> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const normalizeRemoveGiftBoxBody = (req: Request): string[] => {
  const body = req.body;
  if (!isRecord(body)) return [];
  const ids = Array.isArray(body.giftBoxItemIds)
    ? body.giftBoxItemIds.filter(
        (id: unknown): id is string => typeof id === "string" && id.length > 0
      )
    : [];
  if (typeof body.giftBoxItemId !== "string" && ids.length > 0) {
    body.giftBoxItemId = ids[0];
  }
  return ids;
};

/** Reduz os nomes dos estilos e acerta a categoria do body. */
const normalizeStyleBody = (req: Request): void => {
  const body = req.body;
  if (!isRecord(body)) return;
  if (Array.isArray(body.variantUpdates)) {
    body.variantUpdates = normalizeVariantUpdates(body.variantUpdates);
  }
  if (typeof body.category === "string") {
    const raw = body.category.trim();
    const short = raw.includes(".")
      ? raw.slice(raw.lastIndexOf(".") + 1)
      : raw;
    const mapped = CATEGORY_ALIASES[short.toLowerCase()];
    if (mapped) body.category = mapped;
  }
};

/**
 * Ajusta o corpo e o perfil antes do comando rodar:
 *  - garante slotIndex numérico (0 quando ausente);
 *  - se `itemToSlot` vier vazio/ausente, usa o item equipado no slot do locker;
 *  - grava o estilo escolhido em `owned` do item.
 */
const prepareStyleRequest = async (req: Request): Promise<void> => {
  const body = req.body;
  if (!isRecord(body)) return;

  const accountId = accountIdFromRequest(req);
  const doc = accountId
    ? await ProfileModel.findOne({ accountId, profileId: "athena" }).lean()
    : null;
  const data = isRecord(doc?.data) ? (doc!.data as any) : null;
  const items = isRecord(data?.items) ? data.items : null;

  if (typeof body.slotIndex !== "number") body.slotIndex = 0;

  const category = typeof body.category === "string" ? body.category : "";

  if (
    items &&
    (typeof body.itemToSlot !== "string" || body.itemToSlot.length === 0) &&
    category
  ) {
    const lockerId = typeof body.lockerItem === "string" ? body.lockerItem : "";
    const locker =
      (lockerId && items[lockerId]) ||
      Object.values(items).find(
        (item: any) =>
          typeof item?.templateId === "string" &&
          item.templateId.toLowerCase() === LOCKER_TEMPLATE
      );
    const slot = locker?.attributes?.locker_slots_data?.slots?.[category];
    const first = Array.isArray(slot?.items)
      ? slot.items.find((id: unknown) => typeof id === "string" && id.length > 0)
      : undefined;
    if (typeof first === "string") {
      body.itemToSlot = first;
      console.log(
        `[variants] itemToSlot preenchido pelo slot | account=${accountId} | category=${category} | item=${first}`
      );
    }
  }

  const updates: Array<{ channel: string; active: string }> = Array.isArray(
    body.variantUpdates
  )
    ? body.variantUpdates.filter(
        (entry: unknown): entry is { channel: string; active: string } =>
          isRecord(entry) &&
          typeof entry.channel === "string" &&
          entry.channel.length > 0 &&
          typeof entry.active === "string" &&
          entry.active.length > 0
      )
    : [];

  console.log(
    `[variants] locker request | account=${accountId || "-"} | category=${category || "-"}` +
      ` | slotIndex=${body.slotIndex} | itemToSlot=${body.itemToSlot ?? "-"}` +
      ` | lockerItem=${body.lockerItem ?? "-"}` +
      ` | variants=${updates.map((u) => `${u.channel}.${u.active}`).join(",") || "-"}`
  );

  if (!items || updates.length === 0) return;

  const wanted = typeof body.itemToSlot === "string" ? body.itemToSlot : "";
  let itemId: string | undefined;
  if (wanted) {
    if (items[wanted]) itemId = wanted;
    if (!itemId) {
      const lower = wanted.toLowerCase();
      itemId = Object.keys(items).find(
        (id) =>
          typeof items[id]?.templateId === "string" &&
          items[id].templateId.toLowerCase() === lower
      );
    }
    if (!itemId) {
      const lower = wanted.toLowerCase();
      itemId = Object.keys(items).find(
        (id) =>
          typeof items[id]?.templateId === "string" &&
          items[id].templateId.toLowerCase().endsWith(`:${lower}`)
      );
    }
  }
  if (!itemId) {
    console.log(
      `[variants] item nao encontrado | account=${accountId} | itemToSlot=${wanted || "-"}`
    );
    return;
  }

  const item = items[itemId];
  if (!isRecord(item)) return;
  const variants: Array<Record<string, any>> = Array.isArray(item.attributes?.variants)
    ? item.attributes.variants.filter(isRecord).map((entry) => ({ ...entry }))
    : [];

  let changed = false;
  for (const update of updates) {
    const channel = update.channel;
    const active = update.active;
    const index = variants.findIndex(
      (entry) =>
        typeof entry.channel === "string" &&
        entry.channel.toLowerCase() === channel.toLowerCase()
    );
    if (index < 0) {
      variants.push({ channel, active, owned: [active] });
      changed = true;
      continue;
    }
    const entry = variants[index];
    const owned: string[] = Array.isArray(entry.owned)
      ? entry.owned.filter((tag: unknown): tag is string => typeof tag === "string")
      : [];
    if (!owned.some((tag) => tag.toLowerCase() === active.toLowerCase())) {
      variants[index] = { ...entry, owned: [...owned, active] };
      changed = true;
    }
  }

  if (!changed) return;
  item.attributes = { ...(item.attributes ?? {}), variants };
  await ProfileModel.findOneAndUpdate(
    { accountId, profileId: "athena" },
    { $set: { data } }
  ).lean();
  console.log(
    `[variants] style granted | account=${accountId} | item=${item.templateId} | updates=${updates
      .map((u) => `${u.channel}.${u.active}`)
      .join(",")}`
  );
};

export const chapter2LevelDeltaMiddleware = (
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  const path = req.path.toLowerCase();

  if (path.includes("removegiftbox")) {
    try {
      normalizeRemoveGiftBoxBody(req);
    } catch {
      // nunca derruba a requisição
    }
    next();
    return;
  }

  if (
    path.includes("setcosmeticlockerslot") ||
    path.includes("equipbattleroyalecustomization")
  ) {
    try {
      normalizeStyleBody(req);
    } catch {
      // nunca derruba a requisição
    }
    prepareStyleRequest(req)
      .catch((error) => {
        console.warn(
          `[variants] falha ao preparar request: ${error instanceof Error ? error.message : error}`
        );
      })
      .finally(() => next());
    return;
  }

  if (!path.includes("/profile/") || !path.includes("purchasecatalogentry")) {
    next();
    return;
  }

  const originalJson = res.json.bind(res);
  let handled = false;

  res.json = (body: any) => {
    if (handled) return originalJson(body);
    handled = true;

    try {
      const multiUpdate = Array.isArray(body?.multiUpdate) ? body.multiUpdate : null;
      const athena = multiUpdate?.find((entry: any) => entry?.profileId === "athena");
      const changes: Array<Record<string, unknown>> | undefined = athena?.profileChanges;
      if (!Array.isArray(changes)) {
        return originalJson(body);
      }

      const bookLevelChange = changes.find(
        (change) => change?.changeType === STAT && change?.name === "book_level"
      );
      const bookLevel = Number(bookLevelChange?.value);
      const claimsChange = changes.find(
        (change) => change?.changeType === STAT && change?.name === REWARD_CLAIMS_ATTRIBUTE
      );
      const lootItems = Array.isArray(body?.notifications?.[0]?.lootResult?.items)
        ? body.notifications[0].lootResult.items
        : [];
      const lootTemplates = lootItems
        .map((item: any) => String(item?.itemType ?? ""))
        .filter(Boolean);

      console.log(
        `[ch2][purchase] offer=${req.body?.offerId ?? ""} | book_level=${bookLevelChange?.value ?? "-"}` +
          ` | claimsInDelta=${Array.isArray(claimsChange?.value) ? claimsChange.value.length : 0}` +
          ` | loot=${lootTemplates.join(",") || "-"}`
      );

      const accountId = accountIdFromRequest(req);
      const applyLevelAndClaims = (): void => {
        ProfileModel.findOne({ accountId, profileId: "athena" })
          .lean()
          .then((doc) => {
            const data = isRecord(doc?.data) ? (doc!.data as any) : null;
            const attributes = data?.stats?.attributes;
            if (!isRecord(attributes)) {
              if (Number.isSafeInteger(bookLevel) && bookLevel >= 1) {
                pushStat(changes, "level", bookLevel);
                pushStat(changes, "xp", 0);
                pushStat(changes, "accountLevel", bookLevel);
              }
              return originalJson(body);
            }

            if (!hasStat(changes, "level")) {
              const level = Number(attributes.level);
              const accountLevel = Number(attributes.accountLevel);
              const xp = Number(attributes.xp ?? 0);
              if (Number.isSafeInteger(level) && level >= 1) {
                pushStat(changes, "level", level);
                pushStat(changes, "xp", Number.isSafeInteger(xp) && xp >= 0 ? xp : 0);
                pushStat(
                  changes,
                  "accountLevel",
                  Number.isSafeInteger(accountLevel) ? accountLevel : level
                );
              } else if (Number.isSafeInteger(bookLevel) && bookLevel >= 1) {
                pushStat(changes, "level", bookLevel);
                pushStat(changes, "xp", 0);
                pushStat(changes, "accountLevel", bookLevel);
              }
            }

            try {
              const season = Number(attributes.season_num);
              const tier = Number(attributes.book_level);
              if (
                Number.isSafeInteger(season) &&
                season >= 1 &&
                Number.isSafeInteger(tier) &&
                tier > 1
              ) {
                const table = getBattlePassRewardTable(season) as ReturnType<
                  typeof getBattlePassRewardTable
                > & { xpOnlySeason?: boolean };
                if (table.xpOnlySeason === true) {
                  const raw = attributes[REWARD_CLAIMS_ATTRIBUTE];
                  const claims: string[] = Array.isArray(raw)
                    ? raw.filter(
                        (claim): claim is string => typeof claim === "string"
                      )
                    : [];
                  const claimed = new Set(claims);
                  const tracks: Array<"free" | "paid"> = ["free"];
                  if (attributes.book_purchased === true) tracks.push("paid");
                  let added = 0;
                  for (const track of tracks) {
                    for (let level = 1; level < tier; level += 1) {
                      const key = `${season}:${track}:${level}`;
                      if (claimed.has(key)) continue;
                      claims.push(key);
                      claimed.add(key);
                      added += 1;
                    }
                  }
                  if (added > 0) {
                    attributes[REWARD_CLAIMS_ATTRIBUTE] = claims;
                    pushStat(changes, REWARD_CLAIMS_ATTRIBUTE, claims);
                    ProfileModel.findOneAndUpdate(
                      { accountId, profileId: "athena" },
                      { $set: { data } }
                    ).lean().catch(() => undefined);
                    console.log(
                      `[ch2][claims] ${added} chave(s) adicionadas | account=${accountId} | tier=${tier} | total=${claims.length}`
                    );
                  }
                }
              }
            } catch {
              // nunca derruba a resposta
            }

            originalJson(body);
          })
          .catch(() => {
            if (Number.isSafeInteger(bookLevel) && bookLevel >= 1) {
              pushStat(changes, "level", bookLevel);
              pushStat(changes, "xp", 0);
              pushStat(changes, "accountLevel", bookLevel);
            }
            originalJson(body);
          });
      };

      applyLevelAndClaims();
    } catch {
      return originalJson(body);
    }
    return res;
  };

  next();
};
