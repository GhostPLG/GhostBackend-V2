import { NextFunction, Router } from "express";
import { requireAuth, AuthenticatedRequest } from "../middleware/auth";
import { ProfileRepository } from "../../../infrastructure/persistence/ProfileRepository";
import {
  isProfileId,
  ProfileId,
  seedProfile,
} from "../../../infrastructure/catalog/fortnite";
import { fullProfileUpdate, deltaUpdate } from "../../../domain/profile/envelope";
import { profileNotFound } from "../middleware/errors";
import {
  Profile,
  ProfileChange,
  bumpRevision,
} from "../../../domain/profile/Profile";
import {
  equipBattleRoyaleCustomization,
  advanceDailyQuestObjectives,
  claimDailyQuestReward,
  ensureDailyQuests,
  markItemsSeen,
  migrateLegacyBattleStarsToPass,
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
import { resolveAdapter } from "../../../domain/build/adapter";
import { createConsecutiveLogFilter } from "../../../infrastructure/logging/consecutiveLogFilter";

export const mcpRouter = Router();
const profiles = new ProfileRepository();
const logProfileQuery = createConsecutiveLogFilter();
const logProfileQueryTiming = createConsecutiveLogFilter();
const logQuestReward = createConsecutiveLogFilter();
const logQuestAdvance = createConsecutiveLogFilter();
const logBattlePassReconcile = createConsecutiveLogFilter();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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
  profileId: ProfileId,
  adapter = resolveAdapter(undefined)
): Promise<Profile> => {
  let profile = await profiles.load(accountId, profileId);

  if (profile.rvn === 0) {
    console.warn(
      `[mcp][seed] perfil ${profileId} da conta ${accountId} não existia — semeando perfil default silenciosamente`
    );
    const seeded = seedProfile(accountId, profileId, adapter.season);
    const toSave: Profile = {
      ...seeded,
      rvn: 1,
      commandRevision: 1,
    };
    const saved = await profiles.save(toSave);
    if (!saved) throw new Error(`Failed to initialize ${profileId} profile`);
    profile = saved;
  }

  if (profileId === "common_core" || profileId === "profile0") {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const campaignAccessIds = Object.entries(profile.items)
        .filter(([, item]) => item.templateId.toLowerCase() === "token:campaignaccess")
        .map(([itemId]) => itemId);
      if (campaignAccessIds.length === 0) break;

      const withoutCampaignAccess = structuredClone(profile);
      for (const itemId of campaignAccessIds) {
        delete withoutCampaignAccess.items[itemId];
      }
      bumpRevision(withoutCampaignAccess);
      const saved = await profiles.saveIfRevision(
        withoutCampaignAccess,
        profile.rvn
      );
      if (saved) {
        profile = saved;
        console.log(
          `[stw] campaign access removed | account=${accountId} | profile=${profileId}`
        );
        break;
      }

      profile = await profiles.load(accountId, profileId);
    }

    if (
      Object.values(profile.items).some(
        (item) => item.templateId.toLowerCase() === "token:campaignaccess"
      )
    ) {
      throw new Error(
        `Failed to remove campaign access from ${profileId} profile for ${accountId}`
      );
    }
  }

  if (
    adapter.supportsBattlePass &&
    profileId === "athena" &&
    Array.isArray(profile.stats.attributes.purchased_bp_offers)
  ) {
    let migrated = false;
    let migratedSeasonNumber: number | undefined;
    const purchasedOffers =
      profile.stats.attributes.purchased_bp_offers.map((entry) => {
        if (typeof entry !== "string") return entry;
        const offer = findCatalogOffer(entry);
        if (
          !offer ||
          offer.type !== "battle_pass" ||
          offer.season !== adapter.season
        ) {
          return entry;
        }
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

  if (profileId === "athena") {
    const attributes = profile.stats.attributes;
    const seasonChanged = attributes.season_num !== adapter.season;
    const dailyQuestIds =
      seasonChanged || !adapter.supportsDailyQuests
        ? Object.entries(profile.items)
            .filter(([, item]) =>
              /^Quest:(?:AthenaDaily|athena_battlepass_)/i.test(
                item.templateId
              )
            )
            .map(([itemId]) => itemId)
        : [];
    const questManager = attributes.quest_manager;
    const questManagerNeedsReset =
      (seasonChanged || !adapter.supportsDailyQuests) &&
      typeof questManager === "object" &&
      questManager !== null &&
      Object.keys(questManager).length > 0;
    const passDataNeedsReset =
      (seasonChanged || !adapter.supportsBattlePass) &&
      (attributes.book_purchased === true ||
        attributes.book_level !== 1 ||
        attributes.book_xp !== 0 ||
        (Array.isArray(attributes.purchased_bp_offers) &&
          attributes.purchased_bp_offers.length > 0) ||
        (Array.isArray(attributes.purchased_battle_pass_tier_offers) &&
          attributes.purchased_battle_pass_tier_offers.length > 0));
    const needsSeasonUpdate =
      attributes.season_num !== adapter.season ||
      dailyQuestIds.length > 0 ||
      questManagerNeedsReset ||
      passDataNeedsReset;

    if (needsSeasonUpdate) {
      const updatedProfile = structuredClone(profile);
      const updatedAttributes = updatedProfile.stats.attributes;
      updatedAttributes.season_num = adapter.season;
      for (const itemId of dailyQuestIds) delete updatedProfile.items[itemId];
      if (seasonChanged || !adapter.supportsDailyQuests) {
        updatedAttributes.quest_manager = {};
      }
      if (
        !adapter.supportsBattlePass ||
        seasonChanged
      ) {
        updatedAttributes.book_purchased = false;
        updatedAttributes.book_level = 1;
        updatedAttributes.book_xp = 0;
        updatedAttributes.purchased_bp_offers = [];
        updatedAttributes.purchased_battle_pass_tier_offers = [];
      }
      bumpRevision(updatedProfile);
      const saved = await profiles.saveIfRevision(
        updatedProfile,
        profile.rvn
      );
      if (!saved) {
        throw new Error(
          `Failed to migrate Athena profile to season ${adapter.season} for ${accountId}`
        );
      }
      profile = saved;
      console.log(
        `[profile] migrated Athena season | account=${accountId} | season=${adapter.season} | removedDailyQuests=${dailyQuestIds.length}`
      );
    }
  }

  return profile;
};

const resolveProfile = async (
  req: AuthenticatedRequest,
  res: any
): Promise<{
  profile: Profile;
  profileId: ProfileId;
  adapter: ReturnType<typeof resolveAdapter>;
} | null> => {
  const adapter = resolveAdapter(req.get("user-agent"));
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

  const profile = await loadOrSeedProfile(
    accountId,
    profileId,
    adapter
  );
  return { profile, profileId, adapter };
};

mcpRouter.post(
  "/fortnite/api/game/v2/profile/:accountId/client/QueryProfile",
  requireAuth,
  async (req: AuthenticatedRequest, res, next: NextFunction) => {
    try {
      const profileQueryKey = `${req.params.accountId}:${req.query.profileId ?? ""}`;
      logProfileQuery(
        profileQueryKey,
        `[mcp] QueryProfile path=${req.params.accountId} | token=${req.account!.accountId} | profileId=${req.query.profileId ?? ""} | rvn=${req.query.rvn ?? ""} | ua=${req.get("user-agent") ?? ""}`
      );
      const t0 = performance.now();
      const ctx = await resolveProfile(req, res);
      const t1 = performance.now();

      if (!ctx) return;

      let profile = ctx.profile;
      let savedCurrencyProfile: Profile | undefined;
      let currencyProfileForUpdate: Profile | undefined;
      let currencyProfileChangesForUpdate: ProfileChange[] | undefined;
      if (ctx.profileId === "athena" && ctx.adapter.supportsDailyQuests) {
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
        ctx.adapter.supportsBattlePass &&
        ctx.profileId === "athena" &&
        ctx.adapter.season === 2
      ) {
        const currencyProfile = await loadOrSeedProfile(
          req.params.accountId,
          "profile0",
          ctx.adapter
        );
        const migration = migrateLegacyBattleStarsToPass(
          profile,
          currencyProfile,
          getBattlePassRewardTable(ctx.adapter.season)
        );
        if (migration.starsAwarded > 0) {
          const savedCurrency = await profiles.saveIfRevision(
            migration.changedCurrencyProfile,
            currencyProfile.rvn
          );
          if (!savedCurrency) {
            return epicError(
              res,
              409,
              "errors.com.epicgames.modules.profiles.profile_revision_mismatch",
              "The Battle Star balance changed. Retry loading the Battle Pass.",
              12813
            );
          }

          const savedAthena = await profiles.saveIfRevision(
            migration.changedProfile,
            profile.rvn
          );
          if (!savedAthena) {
            const restoredCurrency = structuredClone(currencyProfile);
            restoredCurrency.rvn = savedCurrency.rvn + 1;
            restoredCurrency.commandRevision =
              savedCurrency.commandRevision + 1;
            restoredCurrency.updatedAt = new Date().toISOString();
            const restored = await profiles.saveIfRevision(
              restoredCurrency,
              savedCurrency.rvn
            );
            if (!restored) {
              console.error(
                `[battlepass] CRITICAL: failed to roll back legacy star migration for ${req.account!.accountId}`
              );
              return epicError(
                res,
                500,
                "errors.com.epicgames.fortnite.purchase_failed",
                "The Battle Star migration could not be completed safely. Contact the server administrator.",
                12800
              );
            }
            return epicError(
              res,
              409,
              "errors.com.epicgames.modules.profiles.profile_revision_mismatch",
              "The athena profile changed. Retry loading the Battle Pass.",
              12813
            );
          }

          profile = savedAthena;
          savedCurrencyProfile = savedCurrency;
          currencyProfileForUpdate = currencyProfile;
          currencyProfileChangesForUpdate = [
            {
              changeType: "fullProfileUpdate",
              profile: savedCurrency,
            },
          ];
          console.log(
            `[battlepass] migrated legacy stars | account=${req.account!.accountId} | stars=${migration.starsAwarded} | tier=${profile.stats.attributes.book_level} | progress=${profile.stats.attributes.book_xp}`
          );
        }
      }

      if (
        ctx.adapter.supportsBattlePass &&
        ctx.profileId === "athena" &&
        profile.stats.attributes.season_num === ctx.adapter.season
      ) {
        const currencyProfileId =
          ctx.adapter.season === 2 ? "profile0" : "common_core";
        const currencyProfile = await loadOrSeedProfile(
          req.params.accountId,
          currencyProfileId,
          ctx.adapter
        );
        const updatedProfile = structuredClone(profile);
        const updatedCurrencyProfile = structuredClone(currencyProfile);
        const rewardResult = reconcileBattlePassRewards(
          updatedProfile,
          updatedCurrencyProfile,
          getBattlePassRewardTable(ctx.adapter.season),
          ctx.adapter.season
        );
        const rewardItemChanges = [
          ...rewardResult.athenaChanges,
          ...rewardResult.commonCoreChanges,
        ].filter(
          (change) =>
            change.changeType === "itemAdded" ||
            change.changeType === "itemQuantityChanged"
        ).length;
        const claimedTiers = Array.isArray(
          updatedProfile.stats.attributes.battle_pass_rewards_granted
        )
          ? updatedProfile.stats.attributes.battle_pass_rewards_granted.length
          : 0;
        const reconcileMessage =
          `[battlepass] tier reconciliation | account=${req.account!.accountId}` +
          ` | tier=${updatedProfile.stats.attributes.book_level}` +
          ` | purchased=${updatedProfile.stats.attributes.book_purchased === true}` +
          ` | itemChanges=${rewardItemChanges}` +
          ` | athenaChanges=${rewardResult.athenaChanges.length}` +
          ` | profile0Changes=${rewardResult.commonCoreChanges.length}` +
          ` | claimedEntries=${claimedTiers}`;
        logBattlePassReconcile(
          `${req.account!.accountId}:${updatedProfile.stats.attributes.book_level}:${rewardItemChanges}:${claimedTiers}`,
          reconcileMessage
        );
        if (rewardResult.commonCoreChanges.length > 0) {
          bumpRevision(updatedCurrencyProfile);
          const savedCurrency = await profiles.saveIfRevision(
            updatedCurrencyProfile,
            currencyProfile.rvn
          );
          if (!savedCurrency) {
            return epicError(
              res,
              409,
              "errors.com.epicgames.modules.profiles.profile_revision_mismatch",
              "The currency profile changed. Retry loading the Battle Pass rewards.",
              12813
            );
          }
          savedCurrencyProfile = savedCurrency;
          if (currencyProfileForUpdate) {
            currencyProfileChangesForUpdate = [
              {
                changeType: "fullProfileUpdate",
                profile: savedCurrency,
              },
            ];
          } else {
            currencyProfileForUpdate = currencyProfile;
            currencyProfileChangesForUpdate =
              rewardResult.commonCoreChanges;
          }
        }

        if (rewardResult.athenaChanges.length > 0) {
          bumpRevision(updatedProfile);
          const saved = await profiles.saveIfRevision(
            updatedProfile,
            profile.rvn
          );
          if (!saved) {
            if (savedCurrencyProfile) {
              const restoredCurrencyProfile = structuredClone(currencyProfile);
              restoredCurrencyProfile.rvn = savedCurrencyProfile.rvn + 1;
              restoredCurrencyProfile.commandRevision =
                savedCurrencyProfile.commandRevision + 1;
              restoredCurrencyProfile.updatedAt = new Date().toISOString();
              const restored = await profiles.saveIfRevision(
                restoredCurrencyProfile,
                savedCurrencyProfile.rvn
              );
              if (!restored) {
                console.error(
                  `[battlepass] CRITICAL: failed to roll back level stars after an athena revision conflict for ${req.account!.accountId}`
                );
                return epicError(
                  res,
                  500,
                  "errors.com.epicgames.fortnite.purchase_failed",
                  "The Battle Pass reward update could not be completed safely. Contact the server administrator.",
                  12800
                );
              }
            }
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

      const response = fullProfileUpdate(profile);
      if (
        savedCurrencyProfile &&
        currencyProfileForUpdate &&
        currencyProfileChangesForUpdate
      ) {
        response.multiUpdate = [
          {
            profileRevision: savedCurrencyProfile.rvn,
            profileId: savedCurrencyProfile.profileId,
            profileChangesBaseRevision: currencyProfileForUpdate.rvn,
            profileChanges: currencyProfileChangesForUpdate,
            profileCommandRevision: savedCurrencyProfile.commandRevision,
          },
        ];
      }
      res.json(response);

      logProfileQueryTiming(
        profileQueryKey,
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
  "/fortnite/api/game/v2/profile/:accountId/client/ClaimQuestReward",
  requireAuth,
  async (req: AuthenticatedRequest, res, next: NextFunction) => {
    try {
      const ctx = await resolveProfile(req, res);
      if (!ctx) return;
      if (
        ctx.profileId !== "athena" ||
        !ctx.adapter.supportsDailyQuests
      ) {
        return epicError(
          res,
          410,
          "errors.com.epicgames.modules.gamesubcatalog.purchase_not_allowed",
          "Daily quest rewards are disabled for this build.",
          28004
        );
      }

      const questIdOrTemplateId =
        typeof req.body?.questId === "string"
          ? req.body.questId
          : req.body?.questTemplateId;
      if (typeof questIdOrTemplateId !== "string") {
        return epicError(
          res,
          400,
          "errors.com.epicgames.fortnite.invalid_request",
          "A valid daily quest ID is required.",
          16027
        );
      }

      const rewardTable = getBattlePassRewardTable(ctx.adapter.season);
      const currencyProfileId =
        ctx.adapter.season === 2 ? "profile0" : "common_core";
      let profile = ctx.profile;
      let currencyProfile = await loadOrSeedProfile(
        req.params.accountId,
        currencyProfileId,
        ctx.adapter
      );
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (attempt > 0) {
          profile = await profiles.load(req.params.accountId, "athena");
          currencyProfile = await loadOrSeedProfile(
            req.params.accountId,
            currencyProfileId,
            ctx.adapter
          );
        }

        const result = claimDailyQuestReward(
          profile,
          currencyProfile,
          questIdOrTemplateId,
          rewardTable
        );
        if (!result.ok) {
          if (result.reason === "reward_unavailable") {
            throw new Error(
              `Daily quest reward is not configured for ${questIdOrTemplateId}`
            );
          }
          return epicError(
            res,
            result.reason === "quest_not_found" ? 404 : 403,
            "errors.com.epicgames.modules.gamesubcatalog.purchase_not_allowed",
            result.reason === "quest_not_found"
              ? "The daily quest could not be found."
              : "The daily quest is not complete.",
            28004
          );
        }
        const getBattleStarBalance = (target: Profile): number | "missing" =>
          Object.values(target.items).find(
            (item) =>
              item.templateId.toLowerCase() ===
              "accountresource:athenaseasonalbp"
          )?.quantity ?? "missing";
        const getBattlePassProgress = (target: Profile): string =>
          `${target.stats.attributes.book_level ?? 1}/${target.stats.attributes.book_xp ?? 0}`;
        const rewardItemChanges = [
          ...result.profileChanges,
          ...result.currencyProfileChanges,
        ].filter(
          (change) =>
            change.changeType === "itemAdded" ||
            change.changeType === "itemQuantityChanged"
        ).length;
        const logClaimOutcome = (status: string): void => {
          const message =
            `[quest] reward ${status} | account=${req.account!.accountId}` +
            ` | tier=${profile.stats.attributes.book_level}` +
            ` | level=${profile.stats.attributes.level}->${result.changedProfile.stats.attributes.level}` +
            ` | xp=${profile.stats.attributes.xp}->${result.changedProfile.stats.attributes.xp}` +
            ` | stars=${result.battleStarsAwarded}` +
            ` | pass=${getBattlePassProgress(profile)}->${getBattlePassProgress(result.changedProfile)}` +
            ` | tierItemChanges=${rewardItemChanges}` +
            ` | balance=${getBattleStarBalance(currencyProfile)}->${getBattleStarBalance(result.changedCurrencyProfile)}` +
            " | profile=athena | legacyProfile=profile0";
          logQuestReward(message, message);
        };
        if (result.profileChanges.length === 0) {
          logClaimOutcome("already claimed");
          return res.json({
            ...deltaUpdate(profile, profile.rvn, []),
            multiUpdate: [
              {
                profileRevision: currencyProfile.rvn,
                profileId: currencyProfile.profileId,
                profileChangesBaseRevision: currencyProfile.rvn,
                profileChanges: [
                  {
                    changeType: "fullProfileUpdate",
                    profile: currencyProfile,
                  },
                ],
                profileCommandRevision: currencyProfile.commandRevision,
              },
            ],
            notifications: [
              {
                type: "questClaim",
                primary: true,
                questId: result.questTemplateId,
                lootResult: { items: [] },
              },
            ],
          });
        }

        let savedCurrencyProfile = currencyProfile;
        if (result.currencyProfileChanges.length > 0) {
          const saved = await profiles.saveIfRevision(
            result.changedCurrencyProfile,
            currencyProfile.rvn
          );
          if (!saved) continue;
          savedCurrencyProfile = saved;
        }

        const saved = await profiles.saveIfRevision(
          result.changedProfile,
          profile.rvn
        );
        if (!saved) {
          if (result.currencyProfileChanges.length > 0) {
            const refundedCurrencyProfile = structuredClone(currencyProfile);
            refundedCurrencyProfile.rvn = savedCurrencyProfile.rvn + 1;
            refundedCurrencyProfile.commandRevision =
              savedCurrencyProfile.commandRevision + 1;
            refundedCurrencyProfile.updatedAt = new Date().toISOString();
            const refunded = await profiles.saveIfRevision(
              refundedCurrencyProfile,
              savedCurrencyProfile.rvn
            );
            if (!refunded) {
              console.error(
                `[mcp] CRITICAL: failed to roll back daily quest stars after an athena revision conflict for ${req.account!.accountId}`
              );
              return epicError(
                res,
                500,
                "errors.com.epicgames.fortnite.quest_reward_failed",
                "The quest reward could not be completed safely. Contact the server administrator.",
                12800
              );
            }
          }
          continue;
        }

        logClaimOutcome("persisted");

        const notifications = [
          {
            type: "questClaim",
            primary: true,
            questId: result.questTemplateId,
            lootResult: { items: result.lootItems },
          },
        ];
        return res.json({
          ...deltaUpdate(saved, profile.rvn, result.profileChanges),
          notifications,
          multiUpdate: [
            {
              profileRevision: savedCurrencyProfile.rvn,
              profileId: savedCurrencyProfile.profileId,
              profileChangesBaseRevision: currencyProfile.rvn,
              profileChanges: [
                {
                  changeType: "fullProfileUpdate",
                  profile: savedCurrencyProfile,
                },
              ],
              profileCommandRevision: savedCurrencyProfile.commandRevision,
            },
          ],
        });
      }

      return epicError(
        res,
        409,
        "errors.com.epicgames.modules.profiles.profile_revision_mismatch",
        "The athena profile changed. Retry claiming the daily quest reward.",
        12813
      );
    } catch (error) {
      return next(error);
    }
  }
);

mcpRouter.post(
  "/fortnite/api/game/v2/profile/:accountId/client/ClientQuestLogin",
  requireAuth,
  async (req: AuthenticatedRequest, res, next: NextFunction) => {
    try {
      const ctx = await resolveProfile(req, res);
      if (!ctx) return;
      if (
        ctx.profileId !== "athena" ||
        !ctx.adapter.supportsDailyQuests
      ) {
        return res.json(deltaUpdate(ctx.profile, ctx.profile.rvn, []));
      }

      let profile = ctx.profile;
      const result = ensureDailyQuests(profile);
      if (result.profileChanges.length > 0) {
        const saved = await profiles.saveIfRevision(
          result.changedProfile,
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
      return res.json(fullProfileUpdate(profile));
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
      if (!ctx.adapter.supportsDailyQuestReroll) {
        return epicError(
          res,
          410,
          "errors.com.epicgames.modules.gamesubcatalog.purchase_not_allowed",
          "Daily quest reroll is disabled for this build.",
          28004
        );
      }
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
      const isSupportedCurrencyProfile =
        ctx.profileId === "common_core" ||
        (ctx.profileId === "profile0" && ctx.adapter.season === 2);
      if (!isSupportedCurrencyProfile) {
        return epicError(
          res,
          400,
          "errors.com.epicgames.fortnite.invalid_profile",
          "PurchaseCatalogEntry requires common_core or profile0 for Season 2",
          12801
        );
      }

      const offerId = req.body?.offerId;
      if (!ctx.adapter.supportsItemShop) {
        return epicError(
          res,
          404,
          "errors.com.epicgames.fortnite.id_invalid",
          "The catalog is disabled for this build.",
          16027
        );
      }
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
      if (offer.type !== "item" && offer.season !== ctx.adapter.season) {
        return epicError(
          res,
          404,
          "errors.com.epicgames.fortnite.id_invalid",
          `Offer ID (id: "${offerId}") is not available for Season ${ctx.adapter.season}`,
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

      const currencyProfile = ctx.profile;
      const athena = await loadOrSeedProfile(
        req.account!.accountId,
        "athena",
        ctx.adapter
      );
      const rewardTable =
        offer.type === "item"
          ? undefined
          : getBattlePassRewardTable(offer.season);
      const result = purchaseCatalogOffer(
        athena,
        currencyProfile,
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

      if (offer.type === "battle_pass" && ctx.adapter.supportsDailyQuests) {
        const dailyQuestResult = ensureDailyQuests(result.athenaProfile);
        if (dailyQuestResult.profileChanges.length > 0) {
          result.athenaProfile = dailyQuestResult.changedProfile;
          result.athenaChanges.push(...dailyQuestResult.profileChanges);
        }
      }

      let savedCurrencyProfile = currencyProfile;
      if (result.currencyProfileChanges.length > 0) {
        const saved = await profiles.saveIfRevision(
          result.currencyProfile,
          currencyProfile.rvn
        );
        if (!saved) {
          return epicError(
            res,
            409,
            "errors.com.epicgames.modules.profiles.profile_revision_mismatch",
            "The currency profile changed. Retry the purchase.",
            12813
          );
        }
        savedCurrencyProfile = saved;
      }

      const savedAthena = await profiles.saveIfRevision(
        result.athenaProfile,
        athena.rvn
      );
      if (!savedAthena) {
        if (result.currencyProfileChanges.length > 0) {
          const refundedCurrencyProfile = structuredClone(currencyProfile);
          refundedCurrencyProfile.rvn = savedCurrencyProfile.rvn + 1;
          refundedCurrencyProfile.commandRevision =
            savedCurrencyProfile.commandRevision + 1;
          refundedCurrencyProfile.updatedAt = new Date().toISOString();
          const refunded = await profiles.saveIfRevision(
            refundedCurrencyProfile,
            savedCurrencyProfile.rvn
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
          savedCurrencyProfile,
          currencyProfile.rvn,
          result.currencyProfileChanges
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

    if (command === "UpdateQuests" || command === "EndBattleRoyaleGame") {
      if (
        ctx.profileId !== "athena" ||
        !ctx.adapter.supportsDailyQuests
      ) {
        return res.json(deltaUpdate(ctx.profile, ctx.profile.rvn, []));
      }

      const updates = req.body?.advance ?? [];
      if (!Array.isArray(updates) || updates.length > 200) {
        return res.status(400).json({ error: "Invalid quest advances" });
      }
      const receivedStats = updates
        .map((update) =>
          isRecord(update) && typeof update.statName === "string"
            ? update.statName.toLowerCase()
            : null
        )
        .filter((statName): statName is string => statName !== null);
      const statSummary = [...new Set(receivedStats)].sort().join(",");
      logQuestAdvance(
        `${req.params.accountId}:${command}:${statSummary}`,
        `[quest] server advances received | account=${req.params.accountId}` +
          ` | command=${command} | updates=${updates.length}` +
          ` | stats=${statSummary || "none"}`
      );

      const advances: Array<{ statName: string; count: number }> = [];
      let ignoredUpdates = 0;
      for (const update of updates) {
        if (
          !isRecord(update) ||
          typeof update.statName !== "string" ||
          !/^[a-z0-9_]+$/i.test(update.statName) ||
          typeof update.count !== "number" ||
          !Number.isSafeInteger(update.count) ||
          update.count < 0 ||
          update.count > 0x7fffffff
        ) {
          ignoredUpdates += 1;
          continue;
        }
        if (update.count === 0) continue;
        advances.push({
          statName: update.statName,
          count: update.count,
        });
      }
      if (ignoredUpdates > 0) {
        logQuestAdvance(
          `${req.params.accountId}:${command}:ignored:${ignoredUpdates}`,
          `[quest] invalid server advances ignored | account=${req.params.accountId}` +
            ` | command=${command} | count=${ignoredUpdates}`
        );
      }
      let profile = ctx.profile;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (attempt > 0) {
          profile = await profiles.load(req.params.accountId, "athena");
        }
        const result = advanceDailyQuestObjectives(profile, advances);
        if (!result) {
          return res.status(422).json({ error: "Quest advances are invalid" });
        }
        if (result.profileChanges.length === 0) {
          logQuestAdvance(
            `${req.params.accountId}:${command}:unmatched:${statSummary}`,
            `[quest] server advances matched no active objectives | account=${req.params.accountId}` +
              ` | command=${command} | stats=${statSummary || "none"}`
          );
          return res.json(deltaUpdate(profile, profile.rvn, []));
        }

        const saved = await profiles.saveIfRevision(
          result.changedProfile,
          profile.rvn
        );
        if (!saved) continue;

        console.log(
          `[quest] server advances persisted | account=${req.params.accountId}` +
            ` | command=${command} | updates=${advances.length}` +
            ` | changes=${result.profileChanges.length}` +
            ` | stats=${statSummary || "none"}`
        );
        return res.json(
          deltaUpdate(saved, profile.rvn, result.profileChanges)
        );
      }
      return epicError(
        res,
        409,
        "errors.com.epicgames.modules.profiles.profile_revision_mismatch",
        "Quest progress changed. Retry the update.",
        12813
      );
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