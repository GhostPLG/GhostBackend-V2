// src/domain/profile/commands.ts
import { Profile, ProfileChange, bumpRevision } from "./Profile";

export interface McpCommandResult {
  changedItemId: string | null;
  changedProfile: Profile;
  profileChanges: ProfileChange[];
}

export type BattlePassRewardTier = Record<string, number>;

export interface BattlePassRewardTable {
  battleBundleOfferId: string;
  battlePassOfferId: string;
  tierOfferId: string;
  paidRewards: BattlePassRewardTier[];
  freeRewards: BattlePassRewardTier[];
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
        | "battle_pass_rewards_unavailable"
        | "invalid_purchase_quantity"
        | "currency_missing"
        | "insufficient_funds";
    };

const LOCKER_TEMPLATE = "CosmeticLocker:cosmeticlocker_athena";
const MTX_CURRENCY_TEMPLATE = "Currency:MtxPurchased";
const MTX_GIVEAWAY_TEMPLATE = "Currency:mtxgiveaway";
const REWARD_CLAIMS_ATTRIBUTE = "battle_pass_rewards_granted";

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

interface BattlePassGrantResult {
  athenaChanges: ProfileChange[];
  commonCoreChanges: ProfileChange[];
  paidLoot: Array<Record<string, unknown>>;
}

const setQuantityChange = (
  changes: ProfileChange[],
  itemId: string,
  quantity: number
): void => {
  const existingChange = changes.find(
    (change) =>
      change.changeType === "itemQuantityChanged" &&
      change.itemId === itemId
  );
  if (existingChange) {
    existingChange.quantity = quantity;
    return;
  }
  changes.push({ changeType: "itemQuantityChanged", itemId, quantity });
};

const setStatChange = (
  changes: ProfileChange[],
  name: string,
  value: unknown
): void => {
  const existingChange = changes.find(
    (change) => change.changeType === "statModified" && change.name === name
  );
  if (existingChange) {
    existingChange.value = value;
    return;
  }
  changes.push({ changeType: "statModified", name, value });
};

const grantBattlePassRewards = (
  athena: Profile,
  commonCore: Profile,
  table: BattlePassRewardTable,
  season: number,
  throughLevel: number
): BattlePassGrantResult => {
  const athenaChanges: ProfileChange[] = [];
  const commonCoreChanges: ProfileChange[] = [];
  const paidLoot: Array<Record<string, unknown>> = [];
  const attributes = athena.stats.attributes;
  const claims = Array.isArray(attributes[REWARD_CLAIMS_ATTRIBUTE])
    ? attributes[REWARD_CLAIMS_ATTRIBUTE].filter(
        (claim): claim is string => typeof claim === "string"
      )
    : [];
  const claimed = new Set(claims);
  const bookPurchased = attributes.book_purchased === true;
  const tracks: Array<{
    name: "free" | "paid";
    tiers: BattlePassRewardTier[];
  }> = [{ name: "free", tiers: table.freeRewards }];
  if (bookPurchased) {
    tracks.push({ name: "paid", tiers: table.paidRewards });
  }

  const grantItem = (
    templateId: string,
    quantity: number,
    track: "free" | "paid"
  ): void => {
    const boostStat =
      templateId.toLowerCase() === "token:athenaseasonxpboost"
        ? "season_match_boost"
        : templateId.toLowerCase() === "token:athenaseasonfriendxpboost"
          ? "season_friend_match_boost"
          : undefined;
    if (boostStat) {
      const currentBoost = Number(attributes[boostStat] ?? 0);
      if (
        !Number.isSafeInteger(currentBoost) ||
        currentBoost < 0 ||
        !Number.isSafeInteger(currentBoost + quantity)
      ) {
        throw new Error(`Invalid Battle Pass boost stat: ${boostStat}`);
      }
      attributes[boostStat] = currentBoost + quantity;
      setStatChange(athenaChanges, boostStat, attributes[boostStat]);
      return;
    }

    const isMtxReward =
      templateId.toLowerCase() === MTX_GIVEAWAY_TEMPLATE.toLowerCase();
    const isHomebaseBanner = templateId
      .toLowerCase()
      .startsWith("homebasebannericon:");
    const targetProfile = isMtxReward || isHomebaseBanner ? commonCore : athena;
    const targetChanges =
      targetProfile === commonCore ? commonCoreChanges : athenaChanges;
    const existingId = Object.keys(targetProfile.items).find(
      (id) =>
        targetProfile.items[id].templateId.toLowerCase() ===
        (isMtxReward ? MTX_CURRENCY_TEMPLATE : templateId).toLowerCase()
    );

    if (isMtxReward) {
      if (!existingId) {
        throw new Error("Cannot grant V-Bucks without a common_core currency item");
      }
      const currency = targetProfile.items[existingId];
      currency.quantity += quantity;
      setQuantityChange(targetChanges, existingId, currency.quantity);
      (track === "paid" ? paidLoot : []).push({
        itemType: templateId,
        itemGuid: existingId,
        itemProfile: "common_core",
        quantity,
      });
      return;
    }

    const stackable =
      templateId.toLowerCase().startsWith("token:") ||
      templateId.toLowerCase().startsWith("accountresource:");
    if (existingId) {
      if (!stackable) return;
      const existingItem = targetProfile.items[existingId];
      existingItem.quantity += quantity;
      setQuantityChange(targetChanges, existingId, existingItem.quantity);
      (track === "paid" ? paidLoot : []).push({
        itemType: templateId,
        itemGuid: existingId,
        itemProfile: targetProfile.profileId,
        quantity,
      });
      return;
    }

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
    targetProfile.items[templateId] = item;
    targetChanges.push({
      changeType: "itemAdded",
      itemId: templateId,
      item,
    });
    (track === "paid" ? paidLoot : []).push({
      itemType: templateId,
      itemGuid: templateId,
      itemProfile: targetProfile.profileId,
      quantity,
    });
  };

  for (const track of tracks) {
    for (let level = 1; level <= throughLevel; level += 1) {
      const claimKey = `${season}:${track.name}:${level}`;
      if (claimed.has(claimKey)) continue;
      const tier = track.tiers[level - 1];
      if (!tier) {
        throw new Error(`Missing ${track.name} Battle Pass rewards for level ${level}`);
      }
      for (const [templateId, quantity] of Object.entries(tier)) {
        grantItem(templateId, quantity, track.name);
      }
      claims.push(claimKey);
      claimed.add(claimKey);
    }
  }

  attributes[REWARD_CLAIMS_ATTRIBUTE] = claims;
  athenaChanges.push({
    changeType: "statModified",
    name: REWARD_CLAIMS_ATTRIBUTE,
    value: claims,
  });

  return { athenaChanges, commonCoreChanges, paidLoot };
};

/** Nome do slot que o cliente envia → chave real em locker_slots_data.slots */
const SLOT_MAP: Record<string, string> = {
  character: "Character",
  backpack: "Backpack",
  pickaxe: "Pickaxe",
  glider: "Glider",
  dance: "Dance",
  emote: "Dance",
  itemwrap: "ItemWrap",
  loadingscreen: "LoadingScreen",
  contrail: "SkyDiveContrail",
  skydivecontrail: "SkyDiveContrail",
  musicpack: "MusicPack",
};

export const equipBattleRoyaleCustomization = (
  profile: Profile,
  body: any
): McpCommandResult => {
  const slotName = String(body?.slotName ?? "").trim().toLowerCase();
  const itemToSlot = String(body?.itemToSlot ?? "");
  const indexWithinSlot =
    body?.indexWithinSlot === undefined
      ? 0
      : Number(body.indexWithinSlot);

  const targetSlot = SLOT_MAP[slotName];
  if (
    !targetSlot ||
    !Number.isSafeInteger(indexWithinSlot) ||
    indexWithinSlot < 0
  ) {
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

  const updatedSlot = { ...slot, items: slotItems };
  if (Array.isArray(body?.variantUpdates)) {
    updatedSlot.activeVariants = body.variantUpdates;
  } else if (Array.isArray(slot.activeVariants)) {
    updatedSlot.activeVariants = slot.activeVariants;
  } else if (
    [
      "Character",
      "Backpack",
      "Pickaxe",
      "Glider",
      "SkyDiveContrail",
      "ItemWrap",
    ].includes(targetSlot)
  ) {
    updatedSlot.activeVariants = [null];
  }
  slots[targetSlot] = updatedSlot;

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
    MusicPack: "favorite_musicpack",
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

export const setBattleRoyaleBanner = (
  profile: Profile,
  body: any
): McpCommandResult => {
  const bannerIconId =
    typeof body?.homebaseBannerIconId === "string"
      ? body.homebaseBannerIconId
      : undefined;
  const bannerColorId =
    typeof body?.homebaseBannerColorId === "string"
      ? body.homebaseBannerColorId
      : undefined;
  if (bannerIconId === undefined && bannerColorId === undefined) {
    return { changedItemId: null, changedProfile: profile, profileChanges: [] };
  }

  const items = { ...(profile.items ?? {}) } as Record<string, any>;
  const lockerId = Object.keys(items).find(
    (id) => items[id]?.templateId === LOCKER_TEMPLATE
  );
  if (!lockerId) {
    return { changedItemId: null, changedProfile: profile, profileChanges: [] };
  }

  const locker = structuredClone(items[lockerId]);
  const attributes = locker.attributes;
  const removePrefix = (value: string, prefix: string): string =>
    value.toLowerCase().startsWith(prefix.toLowerCase())
      ? value.slice(prefix.length)
      : value;
  const changes: ProfileChange[] = [];

  if (bannerIconId !== undefined) {
    const value = removePrefix(bannerIconId, "HomebaseBannerIcon:");
    if (attributes.banner_icon_template !== value) {
      attributes.banner_icon_template = value;
      changes.push({
        changeType: "itemAttrChanged",
        itemId: lockerId,
        attributeName: "banner_icon_template",
        attributeValue: value,
      });
    }
  }
  if (bannerColorId !== undefined) {
    const value = removePrefix(bannerColorId, "HomebaseBannerColor:");
    if (attributes.banner_color_template !== value) {
      attributes.banner_color_template = value;
      changes.push({
        changeType: "itemAttrChanged",
        itemId: lockerId,
        attributeName: "banner_color_template",
        attributeValue: value,
      });
    }
  }

  if (changes.length === 0) {
    return { changedItemId: null, changedProfile: profile, profileChanges: [] };
  }

  items[lockerId] = locker;
  const updated: Profile = { ...profile, items };
  bumpRevision(updated);
  return {
    changedItemId: lockerId,
    changedProfile: updated,
    profileChanges: changes,
  };
};

export const purchaseCatalogOffer = (
  athenaProfile: Profile,
  commonCoreProfile: Profile,
  offer: CatalogOffer,
  purchaseQuantity = 1,
  rewardTable?: BattlePassRewardTable
): CatalogPurchaseResult => {
  if (
    !Number.isSafeInteger(purchaseQuantity) ||
    purchaseQuantity < 1 ||
    (offer.type !== "battle_pass_tier" && purchaseQuantity !== 1)
  ) {
    return { ok: false, reason: "invalid_purchase_quantity" };
  }

  if (
    offer.type !== "item" &&
    (!rewardTable ||
      (offer.type === "battle_pass" &&
        offer.offerId !== rewardTable.battleBundleOfferId &&
        offer.offerId !== rewardTable.battlePassOfferId) ||
      (offer.type === "battle_pass_tier" &&
        offer.offerId !== rewardTable.tierOfferId))
  ) {
    return { ok: false, reason: "battle_pass_rewards_unavailable" };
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
  let paidLoot: Array<Record<string, unknown>> = [];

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

    const rewardResult = grantBattlePassRewards(
      updatedAthena,
      updatedCommonCore,
      rewardTable!,
      offer.season,
      Number(attributes.book_level) || 1
    );
    athenaChanges.push(...rewardResult.athenaChanges);
    commonCoreChanges.push(...rewardResult.commonCoreChanges);
    paidLoot = rewardResult.paidLoot;
    const purchaseRecord = purchasedOffers[purchasedOffers.length - 1];
    purchaseRecord.lootResult = paidLoot;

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

    const rewardResult = grantBattlePassRewards(
      updatedAthena,
      updatedCommonCore,
      rewardTable!,
      offer.season,
      Number(attributes.book_level)
    );
    athenaChanges.push(...rewardResult.athenaChanges);
    commonCoreChanges.push(...rewardResult.commonCoreChanges);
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
      updatedCommonCore.items[currencyItemId].quantity - totalPrice;
    setQuantityChange(
      commonCoreChanges,
      currencyItemId,
      updatedCommonCore.items[currencyItemId].quantity
    );
    bumpRevision(updatedCommonCore);
  } else if (commonCoreChanges.length > 0) {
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