import { NextFunction, Router } from "express";
import { requireAuth, AuthenticatedRequest } from "../middleware/auth";
import { ProfileRepository } from "../../../infrastructure/persistence/ProfileRepository";
import {
  isProfileId,
  ProfileId,
  seedProfile,
} from "../../../infrastructure/catalog/fortnite-6.31";
import { fullProfileUpdate, deltaUpdate } from "../../../domain/profile/envelope";
import { profileNotFound } from "../middleware/errors";
import { Profile, bumpRevision } from "../../../domain/profile/Profile";
import {
  equipBattleRoyaleCustomization,
  ensureDailyQuests,
  markItemsSeen,
  purchaseCatalogOffer,
  reconcileBattlePassRewards,
  rerollDailyQuest,
  removeGiftBox,
  setBattleRoyaleBanner,
  setCosmeticLockerSlot,
} from "../../../domain/profile/commands";
import { findCatalogOffer } from "../../../infrastructure/catalog/ItemShop";
import { getBattlePassRewardTable } from "../../../infrastructure/catalog/BattlePassRewards";
import { epicError } from "../middleware/error";

export const mcpRouter = Router();
const profiles = new ProfileRepository();

const bannerTemplateId = (type: string, value: string): string => {
  const prefix = `${type}:`;
  return value.toLowerCase().startsWith(prefix.toLowerCase())
    ? value
    : `${prefix}${value}`;
};

const isAccountId = (value: string): boolean => /^[0-9a-f]{32}$/i.test(value);

const ownsBannerTemplate = (
  profile: Profile,
  type: string,
  value: string
): boolean => {
  const templateId = bannerTemplateId(type, value).toLowerCase();
  return Object.values(profile.items).some(
    (item) => item.templateId.toLowerCase() === templateId
  );
};

const loadOrSeedProfile = async (
  accountId: string,
  profileId: ProfileId
): Promise<Profile> => {
  let profile = await profiles.load(accountId, profileId);

  if (profile.rvn === 0) {
    console.warn(
      `[mcp][seed] perfil ${profileId} da conta ${accountId} não existia — semeando perfil default silenciosamente`
    );
    const seeded = seedProfile(accountId, profileId);
    const toSave: Profile = {
      ...seeded,
      rvn: 1,
      commandRevision: 1,
    };
    const saved = await profiles.save(toSave);
    if (!saved) throw new Error(`Failed to initialize ${profileId} profile`);
    profile = saved;
  }

  if (
    profileId === "athena" &&
    Array.isArray(profile.stats.attributes.purchased_bp_offers)
  ) {
    let migrated = false;
    let migratedSeasonNumber: number | undefined;
    const purchasedOffers =
      profile.stats.attributes.purchased_bp_offers.map((entry) => {
        if (typeof entry !== "string") return entry;
        const offer = findCatalogOffer(entry);
        if (!offer || offer.type !== "battle_pass") return entry;
        migrated = true;
        migratedSeasonNumber = offer.season;
        return {
          offerId: entry,
          bIsFreePassReward: false,
          purchaseDate: profile.updatedAt,
          lootResult: [],
          currencyType: "MtxCurrency",
          totalCurrencyPaid: offer.price,
        };
      });

    if (migrated) {
      const normalizedProfile = structuredClone(profile);
      normalizedProfile.stats.attributes.purchased_bp_offers =
        purchasedOffers;
      if (migratedSeasonNumber !== undefined) {
        normalizedProfile.stats.attributes.season_num =
          migratedSeasonNumber;
      }
      normalizedProfile.stats.attributes.book_purchased = true;
      bumpRevision(normalizedProfile);
      const saved = await profiles.saveIfRevision(
        normalizedProfile,
        profile.rvn
      );
      if (!saved) {
        throw new Error(
          `Failed to migrate battle pass ownership for ${accountId}`
        );
      }
      profile = saved;
      console.log(
        `[battlepass] migrated existing purchase | account=${accountId} | season=${migratedSeasonNumber}`
      );
    }
  }

  return profile;
};

const resolveProfile = async (
  req: AuthenticatedRequest,
  res: any
): Promise<{ profile: Profile; profileId: string } | null> => {
  const profileId = String(req.query.profileId ?? "athena");

  if (!isProfileId(profileId)) {
    profileNotFound(res, profileId);
    return null;
  }

  // Semântica do serviço Epic (é a que o Lawin usa e a que o servidor
  // dedicado espera): o accountId vem do PATH, não do token. O DS consulta
  // o perfil do jogador autenticando-se com credencial própria, então
  // accountId do path é quem define o perfil servido.
  const pathAccountId = req.params.accountId;
  const accountId =
    pathAccountId && isAccountId(pathAccountId)
      ? pathAccountId.toLowerCase()
      : req.account!.accountId;

  if (
    pathAccountId &&
    pathAccountId.toLowerCase() !== req.account!.accountId.toLowerCase() &&
    req.account!.accountId !== "client"
  ) {
    console.warn(
      `[mcp][resolve] MISMATCH: accountId no path=${pathAccountId} | accountId do token=${req.account!.accountId} — servindo o perfil do PATH`
    );
  }

  const profile = await loadOrSeedProfile(accountId, profileId);
  return { profile, profileId };
};

mcpRouter.post(
  "/fortnite/api/game/v2/profile/:accountId/client/QueryProfile",
  requireAuth,
  async (req: AuthenticatedRequest, res, next: NextFunction) => {
    try {
      console.log(
        "[mcp] QueryProfile path=", req.params.accountId,
        "token=", req.account!.accountId,
        "profileId=", req.query.profileId,
        "rvn=", req.query.rvn,
        "ua=", req.get("user-agent")
      );
      const t0 = performance.now();
      const ctx = await resolveProfile(req, res);
      const t1 = performance.now();

      if (!ctx) return;

      let profile = ctx.profile;
      if (ctx.profileId === "athena") {
        const dailyQuestResult = ensureDailyQuests(profile);
        if (dailyQuestResult.profileChanges.length > 0) {
          const saved = await profiles.saveIfRevision(
            dailyQuestResult.changedProfile,
            profile.rvn
          );
          if (!saved) {
            return epicError(
              res,
              409,
              "errors.com.epicgames.modules.profiles.profile_revision_mismatch",
              "The athena profile changed. Retry loading daily challenges.",
              12813
            );
          }
          profile = saved;
        }
      }

      if (
        ctx.profileId === "athena" &&
        profile.stats.attributes.book_purchased === true &&
        profile.stats.attributes.season_num === 6
      ) {
        const updatedProfile = structuredClone(profile);
        const rewardResult = reconcileBattlePassRewards(
          updatedProfile,
          getBattlePassRewardTable(6),
          6
        );
        if (rewardResult.athenaChanges.length > 0) {
          bumpRevision(updatedProfile);
          const saved = await profiles.saveIfRevision(
            updatedProfile,
            profile.rvn
          );
          if (!saved) {
            return epicError(
              res,
              409,
              "errors.com.epicgames.modules.profiles.profile_revision_mismatch",
              "The athena profile changed. Retry loading the Battle Pass rewards.",
              12813
            );
          }
          profile = saved;
          console.log(
            `[battlepass] reconciled rewards | account=${req.account!.accountId} | level=${profile.stats.attributes.book_level}`
          );
        }
      }

      res.json(fullProfileUpdate(profile));

      console.log(
        `[query] load=${(t1 - t0).toFixed(1)}ms | itens=${Object.keys(profile.items).length}`
      );
    } catch (error) {
      next(error);
    }
  }
);

mcpRouter.post(
  "/fortnite/api/game/v2/profile/:accountId/client/EquipBattleRoyaleCustomization",
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    const t0 = performance.now();
    const ctx = await resolveProfile(req, res);
    const t1 = performance.now();

    if (!ctx) return;

    const result = equipBattleRoyaleCustomization(ctx.profile, req.body);
    const t2 = performance.now();

    if (!result.changedItemId) {
      return res.json(deltaUpdate(ctx.profile, ctx.profile.rvn, []));
    }

    const saved = await profiles.saveIfRevision(
      result.changedProfile,
      ctx.profile.rvn
    );
    const t3 = performance.now();

    if (!saved) {
      return epicError(
        res,
        409,
        "errors.com.epicgames.modules.profiles.profile_revision_mismatch",
        "The athena profile changed. Retry equipping the item.",
        12813
      );
    }

    res.json(
      deltaUpdate(saved, ctx.profile.rvn, result.profileChanges)
    );

    console.log(
      `[equip] slot=${req.body?.slotName} load=${(t1 - t0).toFixed(1)}ms clone=${(t2 - t1).toFixed(1)}ms save=${(t3 - t2).toFixed(1)}ms | total=${(t3 - t0).toFixed(1)}ms`
    );
  }
);

mcpRouter.post(
  "/fortnite/api/game/v2/profile/:accountId/client/MarkItemSeen",
  requireAuth,
  async (req: AuthenticatedRequest, res, next: NextFunction) => {
    try {
      const ctx = await resolveProfile(req, res);
      if (!ctx) return;

      const result = markItemsSeen(ctx.profile, req.body);
      if (!result.changedItemId) {
        return res.json(deltaUpdate(ctx.profile, ctx.profile.rvn, []));
      }

      const saved = await profiles.saveIfRevision(
        result.changedProfile,
        ctx.profile.rvn
      );
      if (!saved) {
        return epicError(
          res,
          409,
          "errors.com.epicgames.modules.profiles.profile_revision_mismatch",
          "The profile changed. Retry marking the items as seen.",
          12813
        );
      }

      console.log(
        `[item_seen] profile=${ctx.profileId} | count=${result.profileChanges.length}`
      );
      return res.json(
        deltaUpdate(saved, ctx.profile.rvn, result.profileChanges)
      );
    } catch (error) {
      next(error);
    }
  }
);

mcpRouter.post(
  "/fortnite/api/game/v2/profile/:accountId/client/SetCosmeticLockerSlot",
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    const ctx = await resolveProfile(req, res);
    if (!ctx) return;
    if (ctx.profileId !== "athena") {
      return epicError(
        res,
        400,
        "errors.com.epicgames.fortnite.invalid_profile",
        "SetCosmeticLockerSlot is only valid on the athena profile",
        12801
      );
    }

    const result = setCosmeticLockerSlot(ctx.profile, req.body);
    if (!result.changedItemId) {
      return epicError(
        res,
        400,
        "errors.com.epicgames.fortnite.invalid_request",
        "The locker slot request is invalid",
        16027
      );
    }

    const saved = await profiles.saveIfRevision(
      result.changedProfile,
      ctx.profile.rvn
    );
    if (!saved) {
      return epicError(
        res,
        409,
        "errors.com.epicgames.modules.profiles.profile_revision_mismatch",
        "The athena profile changed. Retry equipping the item.",
        12813
      );
    }

    console.log(
      `[locker] slot=${req.body?.category} | item=${req.body?.itemToSlot}`
    );
    return res.json(
      deltaUpdate(saved, ctx.profile.rvn, result.profileChanges)
    );
  }
);

mcpRouter.post(
  "/fortnite/api/game/v2/profile/:accountId/client/SetBattleRoyaleBanner",
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    const ctx = await resolveProfile(req, res);
    if (!ctx) return;
    if (ctx.profileId !== "athena") {
      return epicError(
        res,
        400,
        "errors.com.epicgames.fortnite.invalid_profile",
        "SetBattleRoyaleBanner is only valid on the athena profile",
        12801
      );
    }

    const bannerIconId = req.body?.homebaseBannerIconId;
    const bannerColorId = req.body?.homebaseBannerColorId;
    if (typeof bannerIconId !== "string" || typeof bannerColorId !== "string") {
      return epicError(
        res,
        400,
        "errors.com.epicgames.fortnite.invalid_request",
        "Banner icon and color IDs are required",
        16027
      );
    }

    const commonCore = await loadOrSeedProfile(
      req.account!.accountId,
      "common_core"
    );
    if (!ownsBannerTemplate(commonCore, "HomebaseBannerIcon", bannerIconId)) {
      return epicError(
        res,
        400,
        "errors.com.epicgames.fortnite.item_not_found",
        `Banner icon '${bannerIconId}' is not owned`,
        16006
      );
    }
    if (!ownsBannerTemplate(commonCore, "HomebaseBannerColor", bannerColorId)) {
      return epicError(
        res,
        400,
        "errors.com.epicgames.fortnite.item_not_found",
        `Banner color '${bannerColorId}' is not owned`,
        16006
      );
    }

    const result = setBattleRoyaleBanner(ctx.profile, req.body);
    if (!result.changedItemId) {
      return res.json(deltaUpdate(ctx.profile, ctx.profile.rvn, []));
    }

    const saved = await profiles.saveIfRevision(
      result.changedProfile,
      ctx.profile.rvn
    );
    if (!saved) {
      return epicError(
        res,
        409,
        "errors.com.epicgames.modules.profiles.profile_revision_mismatch",
        "The athena profile changed. Retry setting the banner.",
        12813
      );
    }

    console.log(
      `[banner] account=${req.account!.accountId} | icon=${req.body?.homebaseBannerIconId ?? ""} | color=${req.body?.homebaseBannerColorId ?? ""}`
    );
    return res.json(
      deltaUpdate(saved, ctx.profile.rvn, result.profileChanges)
    );
  }
);

mcpRouter.post(
  "/fortnite/api/game/v2/profile/:accountId/client/SetCosmeticLockerBanner",
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    const ctx = await resolveProfile(req, res);
    if (!ctx) return;
    if (ctx.profileId !== "athena") {
      return epicError(
        res,
        400,
        "errors.com.epicgames.fortnite.invalid_profile",
        "SetCosmeticLockerBanner is only valid on the athena profile",
        12801
      );
    }

    const iconId = req.body?.bannerIconTemplateName;
    const colorId = req.body?.bannerColorTemplateName;
    const lockerItemId = req.body?.lockerItem;
    if (
      typeof iconId !== "string" ||
      typeof colorId !== "string" ||
      typeof lockerItemId !== "string" ||
      ctx.profile.items[lockerItemId]?.templateId !==
        "CosmeticLocker:cosmeticlocker_athena"
    ) {
      return epicError(
        res,
        400,
        "errors.com.epicgames.fortnite.invalid_request",
        "A valid locker item, banner icon and banner color are required",
        16027
      );
    }

    const commonCore = await loadOrSeedProfile(
      req.account!.accountId,
      "common_core"
    );
    if (!ownsBannerTemplate(commonCore, "HomebaseBannerIcon", iconId)) {
      return epicError(
        res,
        400,
        "errors.com.epicgames.fortnite.item_not_found",
        `Banner icon '${iconId}' is not owned`,
        16006
      );
    }
    if (!ownsBannerTemplate(commonCore, "HomebaseBannerColor", colorId)) {
      return epicError(
        res,
        400,
        "errors.com.epicgames.fortnite.item_not_found",
        `Banner color '${colorId}' is not owned`,
        16006
      );
    }

    const result = setBattleRoyaleBanner(ctx.profile, req.body);
    if (!result.changedItemId) {
      return res.json(deltaUpdate(ctx.profile, ctx.profile.rvn, []));
    }

    const saved = await profiles.saveIfRevision(
      result.changedProfile,
      ctx.profile.rvn
    );
    if (!saved) {
      return epicError(
        res,
        409,
        "errors.com.epicgames.modules.profiles.profile_revision_mismatch",
        "The athena profile changed. Retry setting the banner.",
        12813
      );
    }

    console.log(
      `[banner] account=${req.account!.accountId} | locker=${lockerItemId} | icon=${iconId} | color=${colorId}`
    );
    return res.json(
      deltaUpdate(saved, ctx.profile.rvn, result.profileChanges)
    );
  }
);

mcpRouter.post(
  "/fortnite/api/game/v2/profile/:accountId/client/ClientQuestLogin",
  requireAuth,
  async (req: AuthenticatedRequest, res, next: NextFunction) => {
    try {
      const ctx = await resolveProfile(req, res);
      if (!ctx) return;
      if (ctx.profileId !== "athena") {
        return res.json(deltaUpdate(ctx.profile, ctx.profile.rvn, []));
      }

      const result = ensureDailyQuests(ctx.profile);
      if (result.profileChanges.length === 0) {
        return res.json(deltaUpdate(ctx.profile, ctx.profile.rvn, []));
      }

      const saved = await profiles.saveIfRevision(
        result.changedProfile,
        ctx.profile.rvn
      );
      if (!saved) {
        return epicError(
          res,
          409,
          "errors.com.epicgames.modules.profiles.profile_revision_mismatch",
          "The athena profile changed. Retry loading daily challenges.",
          12813
        );
      }
      return res.json(
        deltaUpdate(saved, ctx.profile.rvn, result.profileChanges)
      );
    } catch (error) {
      return next(error);
    }
  }
);

mcpRouter.post(
  "/fortnite/api/game/v2/profile/:accountId/client/FortRerollDailyQuest",
  requireAuth,
  async (req: AuthenticatedRequest, res, next: NextFunction) => {
    try {
      const ctx = await resolveProfile(req, res);
      if (!ctx) return;
      const questId = req.body?.questId;
      if (ctx.profileId !== "athena" || typeof questId !== "string") {
        return epicError(
          res,
          400,
          "errors.com.epicgames.fortnite.invalid_request",
          "A valid daily quest ID is required.",
          16027
        );
      }

      const result = rerollDailyQuest(ctx.profile, questId);
      if (!result.changedItemId) {
        return epicError(
          res,
          403,
          "errors.com.epicgames.modules.gamesubcatalog.purchase_not_allowed",
          "The daily quest cannot be rerolled.",
          28004
        );
      }

      const saved = await profiles.saveIfRevision(
        result.changedProfile,
        ctx.profile.rvn
      );
      if (!saved) {
        return epicError(
          res,
          409,
          "errors.com.epicgames.modules.profiles.profile_revision_mismatch",
          "The athena profile changed. Retry rerolling the daily quest.",
          12813
        );
      }
      const newQuest = saved.items[result.changedItemId];
      return res.json({
        ...deltaUpdate(saved, ctx.profile.rvn, result.profileChanges),
        notifications: [
          {
            type: "dailyQuestReroll",
            primary: true,
            newQuestId: newQuest.templateId,
          },
        ],
      });
    } catch (error) {
      return next(error);
    }
  }
);

mcpRouter.post(
  "/fortnite/api/game/v2/profile/:accountId/client/RemoveGiftBox",
  requireAuth,
  async (req: AuthenticatedRequest, res, next: NextFunction) => {
    try {
      const ctx = await resolveProfile(req, res);
      if (!ctx) return;
      const result = removeGiftBox(ctx.profile, req.body);
      if (!result.changedItemId) {
        return res.json(deltaUpdate(ctx.profile, ctx.profile.rvn, []));
      }

      const saved = await profiles.saveIfRevision(
        result.changedProfile,
        ctx.profile.rvn
      );
      if (!saved) {
        return epicError(
          res,
          409,
          "errors.com.epicgames.modules.profiles.profile_revision_mismatch",
          "The profile changed. Retry removing the gift box.",
          12813
        );
      }
      return res.json(
        deltaUpdate(saved, ctx.profile.rvn, result.profileChanges)
      );
    } catch (error) {
      return next(error);
    }
  }
);

mcpRouter.post(
  "/fortnite/api/game/v2/profile/:accountId/client/PurchaseCatalogEntry",
  requireAuth,
  async (req: AuthenticatedRequest, res, next: NextFunction) => {
    try {
      const ctx = await resolveProfile(req, res);
      if (!ctx) return;
      if (ctx.profileId !== "common_core") {
        return epicError(
          res,
          400,
          "errors.com.epicgames.fortnite.invalid_profile",
          "PurchaseCatalogEntry is only valid on the common_core profile",
          12801
        );
      }

      const offerId = req.body?.offerId;
      if (typeof offerId !== "string") {
        return epicError(
          res,
          400,
          "errors.com.epicgames.fortnite.invalid_request",
          "A valid offerId is required",
          16027
        );
      }

      const offer = findCatalogOffer(offerId);
      if (!offer) {
        return epicError(
          res,
          404,
          "errors.com.epicgames.fortnite.id_invalid",
          `Offer ID (id: "${offerId}") not found`,
          16027
        );
      }

      const purchaseQuantity = req.body?.purchaseQuantity ?? 1;
      if (
        !Number.isSafeInteger(purchaseQuantity) ||
        purchaseQuantity < 1 ||
        (offer.type !== "battle_pass_tier" && purchaseQuantity !== 1)
      ) {
        return epicError(
          res,
          400,
          "errors.com.epicgames.fortnite.invalid_request",
          "The purchase quantity is invalid for this offer",
          16027
        );
      }

      const totalPrice = offer.price * purchaseQuantity;
      if (!Number.isSafeInteger(totalPrice)) {
        return epicError(
          res,
          400,
          "errors.com.epicgames.fortnite.invalid_request",
          "The purchase total is invalid",
          16027
        );
      }

      if (
        req.body?.expectedTotalPrice !== undefined &&
        req.body.expectedTotalPrice !== totalPrice
      ) {
        return epicError(
          res,
          409,
          "errors.com.epicgames.fortnite.catalog.offer_price_changed",
          "The offer price changed. Refresh the catalog and try again.",
          16027
        );
      }

      const commonCore = ctx.profile;
      const athena = await loadOrSeedProfile(
        req.account!.accountId,
        "athena"
      );
      const rewardTable =
        offer.type === "item"
          ? undefined
          : getBattlePassRewardTable(offer.season);
      const result = purchaseCatalogOffer(
        athena,
        commonCore,
        offer,
        purchaseQuantity,
        rewardTable
      );
      if (!result.ok) {
        const messages = {
          item_already_owned: [
            "errors.com.epicgames.modules.gamesubcatalog.purchase_not_allowed",
            "The offer contains an item that is already owned",
            28004,
          ],
          battle_pass_already_owned: [
            "errors.com.epicgames.modules.gamesubcatalog.purchase_not_allowed",
            "The Battle Pass has already been purchased for this account",
            28004,
          ],
          battle_pass_tier_limit: [
            "errors.com.epicgames.modules.gamesubcatalog.purchase_not_allowed",
            "The purchase would exceed the maximum Battle Pass level",
            28004,
          ],
          battle_pass_rewards_unavailable: [
            "errors.com.epicgames.fortnite.purchase_failed",
            "The Battle Pass reward configuration does not match this offer",
            12800,
          ],
          invalid_purchase_quantity: [
            "errors.com.epicgames.fortnite.invalid_request",
            "The purchase quantity is invalid for this offer",
            16027,
          ],
          currency_missing: [
            "errors.com.epicgames.modules.gamesubcatalog.purchase_not_allowed",
            "The account has no MtxCurrency item",
            28004,
          ],
          insufficient_funds: [
            "errors.com.epicgames.modules.gamesubcatalog.purchase_not_allowed",
            "Not enough MtxCurrency to purchase this offer",
            28004,
          ],
        } as const;
        const [errorCode, message, errorNumber] = messages[result.reason];
        return epicError(res, 403, errorCode, message, errorNumber);
      }

      let savedCommonCore = commonCore;
      if (result.commonCoreChanges.length > 0) {
        const saved = await profiles.saveIfRevision(
          result.commonCoreProfile,
          commonCore.rvn
        );
        if (!saved) {
          return epicError(
            res,
            409,
            "errors.com.epicgames.modules.profiles.profile_revision_mismatch",
            "The common_core profile changed. Retry the purchase.",
            12813
          );
        }
        savedCommonCore = saved;
      }

      const savedAthena = await profiles.saveIfRevision(
        result.athenaProfile,
        athena.rvn
      );
      if (!savedAthena) {
        if (result.commonCoreChanges.length > 0) {
          const refundedCommonCore = structuredClone(commonCore);
          refundedCommonCore.rvn = savedCommonCore.rvn + 1;
          refundedCommonCore.commandRevision =
            savedCommonCore.commandRevision + 1;
          refundedCommonCore.updatedAt = new Date().toISOString();
          const refunded = await profiles.saveIfRevision(
            refundedCommonCore,
            savedCommonCore.rvn
          );
          if (!refunded) {
            console.error(
              `[shop] CRITICAL: failed to refund ${result.price} MtxCurrency after an athena revision conflict for ${req.account!.accountId}`
            );
            return epicError(
              res,
              500,
              "errors.com.epicgames.fortnite.purchase_failed",
              "The purchase failed and the currency refund could not be completed. Contact the server administrator.",
              12800
            );
          }
        }
        return epicError(
          res,
          409,
          "errors.com.epicgames.modules.profiles.profile_revision_mismatch",
          "The athena profile changed. Retry the purchase.",
          12813
        );
      }

      const response = {
        ...deltaUpdate(
          savedCommonCore,
          commonCore.rvn,
          result.commonCoreChanges
        ),
        notifications: [
          {
            type: "CatalogPurchase",
            primary: true,
            lootResult: {
              ...(offer.type === "item" ? {} : { tierGroupName: "BattlePass" }),
              items: result.lootResult,
            },
          },
        ],
      };
      response.multiUpdate = [
        {
          profileRevision: savedAthena.rvn,
          profileId: savedAthena.profileId,
          profileChangesBaseRevision: athena.rvn,
          profileChanges: result.athenaChanges,
          profileCommandRevision: savedAthena.commandRevision,
        },
      ];
      const purchaseLabel =
        offer.type === "item" ? offer.slot : offer.offerId;
      console.log(
        `[shop] purchase | account=${req.account!.accountId} | offer=${purchaseLabel} | price=${offer.price}`
      );
      return res.json(response);
    } catch (error) {
      return next(error);
    }
  }
);

mcpRouter.post(
  "/fortnite/api/game/v2/profile/:accountId/client/:command",
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    const ctx = await resolveProfile(req, res);
    if (!ctx) return;

    const command = req.params.command;

    if (command === "QueryProfile") {
      return res.json(fullProfileUpdate(ctx.profile));
    }

    res.json(deltaUpdate(ctx.profile, ctx.profile.rvn, []));
  }
);

mcpRouter.post(
  "/fortnite/api/game/v2/profile/:accountId/:other/:command",
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    const ctx = await resolveProfile(req, res);
    if (!ctx) return;
    res.json(fullProfileUpdate(ctx.profile));
  }
);