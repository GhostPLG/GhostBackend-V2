// src/domain/profile/commands.ts
import { Profile, ProfileChange, bumpRevision } from "./Profile";

export interface McpCommandResult {
  changedItemId: string | null;
  changedProfile: Profile;
  profileChanges: ProfileChange[];
}

export type CatalogPurchaseResult =
  | {
      ok: true;
      athenaProfile: Profile;
      commonCoreProfile: Profile;
      athenaChanges: ProfileChange[];
      commonCoreChanges: ProfileChange[];
      currencyItemId: string;
      price: number;
    }
  | {
      ok: false;
      reason: "item_already_owned" | "currency_missing" | "insufficient_funds";
    };

const LOCKER_TEMPLATE = "CosmeticLocker:cosmeticlocker_athena";
const MTX_CURRENCY_TEMPLATE = "Currency:MtxPurchased";

interface CatalogOffer {
  itemGrants: Array<{ templateId: string; quantity: number }>;
  price: number;
}

/** Nome do slot que o cliente envia → chave real em locker_slots_data.slots */
const SLOT_MAP: Record<string, string> = {
  Character: "Character",
  Backpack: "Backpack",
  Pickaxe: "Pickaxe",
  Glider: "Glider",
  Dance: "Dance",
  Emote: "Dance",
  ItemWrap: "ItemWrap",
  LoadingScreen: "LoadingScreen",
  Contrail: "SkyDiveContrail",
  SkyDiveContrail: "SkyDiveContrail",
  MusicPack: "MusicPack",
};

export const equipBattleRoyaleCustomization = (
  profile: Profile,
  body: any
): McpCommandResult => {
  const slotName = String(body?.slotName ?? "");
  const itemToSlot = String(body?.itemToSlot ?? "");
  const indexWithinSlot = Number(body?.indexWithinSlot ?? 0);

  const targetSlot = SLOT_MAP[slotName];
  if (!targetSlot) {
    return { changedItemId: null, changedProfile: profile, profileChanges: [] };
  }

  const items = { ...(profile.items ?? {}) } as Record<string, any>;

  // Encontra o item de locker (CosmeticLocker) do perfil
  const lockerId = Object.keys(items).find(
    (id) => items[id]?.templateId === LOCKER_TEMPLATE
  );
  if (!lockerId) {
    return { changedItemId: null, changedProfile: profile, profileChanges: [] };
  }

  const locker = structuredClone(items[lockerId]);
  const slots = locker?.attributes?.locker_slots_data?.slots ?? {};
  const slot = slots[targetSlot] ?? { items: [""] };

  const slotItems: string[] = Array.isArray(slot.items)
    ? [...slot.items]
    : [""];
  while (slotItems.length <= indexWithinSlot) slotItems.push("");

  slotItems[indexWithinSlot] = itemToSlot;

  slots[targetSlot] = {
    ...slot,
    items: slotItems,
    activeVariants: Array.isArray(body?.variantUpdates)
      ? body.variantUpdates
      : slot.activeVariants ?? [null],
  };

  locker.attributes.locker_slots_data.slots = slots;

  // Espelha nos stats para o cliente ler o equipado atual
  const stats = { ...(profile.stats ?? {}) } as any;
  const attributes = { ...(stats.attributes ?? {}) };
  attributes.last_applied_loadout = lockerId;

  const favoriteStatBySlot: Record<string, string> = {
    Character: "favorite_character",
    Pickaxe: "favorite_pickaxe",
    Glider: "favorite_glider",
    SkyDiveContrail: "favorite_skydivecontrail",
    Backpack: "favorite_backpack",
  };
  const favoriteStat = favoriteStatBySlot[targetSlot];
  if (favoriteStat) attributes[favoriteStat] = itemToSlot;

  stats.attributes = attributes;

  items[lockerId] = locker;

  const updated: Profile = {
    ...profile,
    items,
    stats,
    rvn: profile.rvn + 1,
    commandRevision: profile.commandRevision + 1,
    updatedAt: new Date().toISOString(),
  };

  const profileChanges: ProfileChange[] = [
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
  ];
  if (favoriteStat) {
    profileChanges.push({
      changeType: "statModified",
      name: favoriteStat,
      value: attributes[favoriteStat],
    });
  }

  return {
    changedItemId: lockerId,
    changedProfile: updated,
    profileChanges,
  };
};

export const purchaseCatalogOffer = (
  athenaProfile: Profile,
  commonCoreProfile: Profile,
  offer: CatalogOffer
): CatalogPurchaseResult => {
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

  const currencyItemId = Object.keys(commonCoreProfile.items).find(
    (id) => commonCoreProfile.items[id].templateId === MTX_CURRENCY_TEMPLATE
  );
  if (!currencyItemId) return { ok: false, reason: "currency_missing" };

  const currentBalance = commonCoreProfile.items[currencyItemId].quantity;
  if (!Number.isSafeInteger(currentBalance) || currentBalance < 0) {
    return { ok: false, reason: "currency_missing" };
  }
  if (currentBalance < offer.price) {
    return { ok: false, reason: "insufficient_funds" };
  }

  const updatedAthena = structuredClone(athenaProfile);
  const updatedCommonCore = structuredClone(commonCoreProfile);
  const athenaChanges: ProfileChange[] = [];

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
  }

  const commonCoreChanges: ProfileChange[] = [];
  if (offer.price > 0) {
    updatedCommonCore.items[currencyItemId].quantity = currentBalance - offer.price;
    commonCoreChanges.push({
      changeType: "itemQuantityChanged",
      itemId: currencyItemId,
      quantity: updatedCommonCore.items[currencyItemId].quantity,
    });
    bumpRevision(updatedCommonCore);
  }

  bumpRevision(updatedAthena);
  return {
    ok: true,
    athenaProfile: updatedAthena,
    commonCoreProfile: updatedCommonCore,
    athenaChanges,
    commonCoreChanges,
    currencyItemId,
    price: offer.price,
  };
};