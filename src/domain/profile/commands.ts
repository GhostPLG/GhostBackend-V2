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
      price: number;
    }
  | {
      ok: false;
      reason:
        | "item_already_owned"
        | "battle_pass_already_owned"
        | "battle_pass_tier_limit"
        | "invalid_purchase_quantity"
        | "currency_missing"
        | "insufficient_funds";
    };

const LOCKER_TEMPLATE = "CosmeticLocker:cosmeticlocker_athena";
const MTX_CURRENCY_TEMPLATE = "Currency:MtxPurchased";

type CatalogOffer =
  | {
      type: "item";
      itemGrants: Array<{ templateId: string; quantity: number }>;
      price: number;
    }
  | {
      type: "battle_pass";
      offerId: string;
      price: number;
      season: number;
      grantLevels: number;
    }
  | {
      type: "battle_pass_tier";
      offerId: string;
      price: number;
      season: number;
    };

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
  offer: CatalogOffer,
  purchaseQuantity = 1
): CatalogPurchaseResult => {
  if (
    !Number.isSafeInteger(purchaseQuantity) ||
    purchaseQuantity < 1 ||
    (offer.type !== "battle_pass_tier" && purchaseQuantity !== 1)
  ) {
    return { ok: false, reason: "invalid_purchase_quantity" };
  }

  if (offer.type === "item") {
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
  } else if (offer.type === "battle_pass") {
    const purchasedOffers =
      athenaProfile.stats.attributes.purchased_bp_offers;
    if (
      athenaProfile.stats.attributes.book_purchased === true ||
      (Array.isArray(purchasedOffers) &&
        purchasedOffers.some(
          (entry) =>
            entry === offer.offerId ||
            (typeof entry === "object" &&
              entry !== null &&
              "offerId" in entry &&
              entry.offerId === offer.offerId)
        ))
    ) {
      return { ok: false, reason: "battle_pass_already_owned" };
    }
  } else {
    const currentLevel = Number(athenaProfile.stats.attributes.book_level);
    const currentBookLevel =
      Number.isSafeInteger(currentLevel) && currentLevel > 0
        ? currentLevel
        : 1;
    if (
      currentBookLevel >= 100 ||
      purchaseQuantity > 100 - currentBookLevel
    ) {
      return { ok: false, reason: "battle_pass_tier_limit" };
    }
  }

  const totalPrice = offer.price * purchaseQuantity;
  if (!Number.isSafeInteger(totalPrice)) {
    return { ok: false, reason: "invalid_purchase_quantity" };
  }

  const currencyItemId = Object.keys(commonCoreProfile.items).find(
    (id) => commonCoreProfile.items[id].templateId === MTX_CURRENCY_TEMPLATE
  );
  if (!currencyItemId) return { ok: false, reason: "currency_missing" };

  const currentBalance = commonCoreProfile.items[currencyItemId].quantity;
  if (!Number.isSafeInteger(currentBalance) || currentBalance < 0) {
    return { ok: false, reason: "currency_missing" };
  }
  if (currentBalance < totalPrice) {
    return { ok: false, reason: "insufficient_funds" };
  }

  const updatedAthena = structuredClone(athenaProfile);
  const updatedCommonCore = structuredClone(commonCoreProfile);
  const athenaChanges: ProfileChange[] = [];
  const commonCoreChanges: ProfileChange[] = [];

  if (offer.type === "battle_pass") {
    const attributes = updatedAthena.stats.attributes;
    attributes.season_num = offer.season;
    attributes.book_purchased = true;
    const purchasedOffers = Array.isArray(attributes.purchased_bp_offers)
      ? [...attributes.purchased_bp_offers]
      : [];
    purchasedOffers.push({
      offerId: offer.offerId,
      bIsFreePassReward: false,
      purchaseDate: new Date().toISOString(),
      lootResult: [],
      currencyType: "MtxCurrency",
      totalCurrencyPaid: offer.price,
    });
    attributes.purchased_bp_offers = purchasedOffers;

    athenaChanges.push({
      changeType: "statModified",
      name: "season_num",
      value: offer.season,
    });
    athenaChanges.push({
      changeType: "statModified",
      name: "book_purchased",
      value: true,
    });
    athenaChanges.push({
      changeType: "statModified",
      name: "purchased_bp_offers",
      value: purchasedOffers,
    });

    if (offer.grantLevels > 0) {
      const currentLevel = Number(attributes.book_level);
      const startingLevel =
        Number.isSafeInteger(currentLevel) && currentLevel > 0
          ? currentLevel
          : 1;
      attributes.book_level = Math.min(startingLevel + offer.grantLevels, 100);
      athenaChanges.push({
        changeType: "statModified",
        name: "book_level",
        value: attributes.book_level,
      });
    }

    const tokenTemplateId = `Token:athena_s${offer.season}_nobattlebundleoption_token`;
    const existingTokenId = Object.keys(updatedCommonCore.items).find(
      (id) =>
        updatedCommonCore.items[id].templateId.toLowerCase() ===
        tokenTemplateId.toLowerCase()
    );
    if (!existingTokenId) {
      const tokenId = `Token:Athena_S${offer.season}_NoBattleBundleOption_Token`;
      const token = {
        templateId: tokenTemplateId,
        attributes: {
          max_level_bonus: 0,
          level: 1,
          item_seen: true,
          xp: 0,
          favorite: false,
        },
        quantity: 1,
      };
      updatedCommonCore.items[tokenId] = token;
      commonCoreChanges.push({
        changeType: "itemAdded",
        itemId: tokenId,
        item: token,
      });
    }
  } else if (offer.type === "battle_pass_tier") {
    const attributes = updatedAthena.stats.attributes;
    const currentLevel = Number(attributes.book_level);
    const currentBookLevel =
      Number.isSafeInteger(currentLevel) && currentLevel > 0
        ? currentLevel
        : 1;
    attributes.season_num = offer.season;
    attributes.book_level = currentBookLevel + purchaseQuantity;

    const purchasedTierOffers = Array.isArray(
      attributes.purchased_battle_pass_tier_offers
    )
      ? [...attributes.purchased_battle_pass_tier_offers]
      : [];
    purchasedTierOffers.push(offer.offerId);
    attributes.purchased_battle_pass_tier_offers = purchasedTierOffers;

    athenaChanges.push(
      {
        changeType: "statModified",
        name: "season_num",
        value: offer.season,
      },
      {
        changeType: "statModified",
        name: "book_level",
        value: attributes.book_level,
      },
      {
        changeType: "statModified",
        name: "purchased_battle_pass_tier_offers",
        value: purchasedTierOffers,
      }
    );
  } else {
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
  }

  if (totalPrice > 0) {
    updatedCommonCore.items[currencyItemId].quantity =
      currentBalance - totalPrice;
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
    price: totalPrice,
  };
};