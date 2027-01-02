import { Router, NextFunction } from "express";
import { requireAuth, AuthenticatedRequest } from "../middleware/auth";
import { ProfileRepository } from "../../../infrastructure/persistence/ProfileRepository";
import {
  isProfileId,
  seedProfile,
  ProfileId,
} from "../../../infrastructure/catalog/fortnite";
import { deltaUpdate } from "../../../domain/profile/envelope";
import {
  advanceDailyQuestObjectives,
  claimDailyQuestReward,
} from "../../../domain/profile/commands";
import type { ProfileChange } from "../../../domain/profile/Profile";
import { getBattlePassRewardTable } from "../../../infrastructure/catalog/BattlePassRewards";
import { resolveAdapter } from "../../../domain/build/adapter";
import { Profile } from "../../../domain/profile/Profile";
import { epicError } from "../middleware/error";

/**
 * Rotas que o servidor de jogo (Core V2 / Core.dll) chama no backend.
 * Autenticadas com o token de client_credentials (sub "client").
 */
export const dedicatedServerRouter = Router();
const profiles = new ProfileRepository();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isAccountId = (value: string): boolean => /^[0-9a-f]{32}$/i.test(value);

// O servidor de jogo reenvia o mesmo relatorio (reportId): a contagem nao pode
// ser somada duas vezes.
const appliedReports = new Set<string>();
const maxAppliedReports = 4000;

const duplicateReport = (reportId: unknown): boolean => {
  if (typeof reportId !== "string" || reportId.length === 0) return false;
  if (appliedReports.has(reportId)) return true;
  appliedReports.add(reportId);
  if (appliedReports.size > maxAppliedReports) {
    const oldest = appliedReports.values().next().value;
    if (oldest !== undefined) appliedReports.delete(oldest);
  }
  return false;
};

const loadOrSeedProfile = async (
  accountId: string,
  profileId: ProfileId,
  season: number
): Promise<Profile> => {
  const loaded = await profiles.load(accountId, profileId);
  if (loaded.rvn !== 0) return loaded;
  const seeded = seedProfile(accountId, profileId, season);
  const saved = await profiles.save({
    ...seeded,
    rvn: 1,
    commandRevision: 1,
  });
  return saved ?? loaded;
};

const servedAccountId = (req: AuthenticatedRequest): string => {
  const fromPath = String(req.params?.accountId ?? "");
  if (isAccountId(fromPath)) return fromPath.toLowerCase();
  const fromToken = req.account?.accountId ?? "";
  return isAccountId(fromToken) ? fromToken.toLowerCase() : "";
};

/**
 * Resgata as diarias que ficaram em Completed.
 *
 * O advanceDailyQuestObjectives leva a quest para Completed quando o objetivo bate o alvo, mas o
 * premio dela (AccountResource:athenaseasonalxp no config da season) so e creditado no claim -
 * claimDailyQuestReward. Sem isso a quest sai da lista de ativas sem dar XP, e o jogador ve "a
 * missao sumiu e o nivel nao mudou".
 *
 * Aqui a quest vira Claimed e o XP sazonal (e as estrelas) entram no perfil na mesma resposta.
 */
const claimCompletedQuest = async (
  accountId: string,
  profile: Profile,
  season: number,
  baseChanges: ProfileChange[]
): Promise<{ profile: Profile; changes: ProfileChange[]; claimed: number; active: number }> => {
  let current = profile;
  const changes: ProfileChange[] = [...baseChanges];
  let claimed = 0;

  try {
    const completed = Object.entries(current.items)
      .filter(([, item]) => item?.attributes?.quest_state === "Completed")
      .map(([itemId]) => itemId);
    if (completed.length === 0) {
      return { profile: current, changes, claimed, active: 0 };
    }

    const table = getBattlePassRewardTable(season);
    if (!table) return { profile: current, changes, claimed, active: 0 };

    let currency = await loadOrSeedProfile(accountId, "common_core", season);
    let currencyDirty = false;

    for (const itemId of completed) {
      const claim = claimDailyQuestReward(current, currency, itemId, table);
      if (!claim.ok) {
        console.log(
          `[gs][quests] claim ignorado | account=${accountId} | quest=${itemId} | motivo=${claim.reason}`
        );
        continue;
      }
      current = claim.changedProfile;
      changes.push(...claim.profileChanges);
      currency = claim.changedCurrencyProfile;
      if (claim.currencyProfileChanges.length > 0) currencyDirty = true;
      claimed += 1;
      console.log(
        `[gs][quests] claim | account=${accountId} | quest=${itemId} | template=${claim.questTemplateId} | stars=${claim.battleStarsAwarded} | loot=${claim.lootItems.length}`
      );
    }

    if (claimed > 0) {
      await profiles.save(current);
      if (currencyDirty) await profiles.save(currency);
    }
  } catch (error) {
    console.log(`[gs][quests] claim falhou: ${(error as Error).message}`);
  }

  return { profile: current, changes, claimed, active: 0 };
};

dedicatedServerRouter.post(
  "/fortnite/api/game/v2/profile/:accountId/dedicated_server/UpdateQuests",
  requireAuth,
  async (req: AuthenticatedRequest, res, next: NextFunction) => {
    try {
      const adapter = resolveAdapter(req.get("user-agent"));
      const profileId = String(req.query.profileId ?? "athena");
      if (!isProfileId(profileId)) {
        return epicError(
          res,
          400,
          "errors.com.epicgames.fortnite.invalid_profile",
          `Invalid profileId ${profileId}`,
          12801
        );
      }
      const accountId = servedAccountId(req);
      if (!accountId) {
        return epicError(
          res,
          400,
          "errors.com.epicgames.fortnite.invalid_request",
          "A valid accountId is required",
          16027
        );
      }

      const body = isRecord(req.body) ? req.body : {};
      if (duplicateReport(body.reportId)) {
        const profile = await loadOrSeedProfile(accountId, profileId, adapter.season);
        return res.json(deltaUpdate(profile, profile.rvn, []));
      }

      let profile = await loadOrSeedProfile(accountId, profileId, adapter.season);
      const incoming = Array.isArray(body.advance) ? body.advance : [];
      const advances: Array<{ statName: string; count: number }> = [];
      for (const entry of incoming) {
        if (!isRecord(entry)) continue;
        const { statName, count } = entry;
        if (typeof statName !== "string" || !/^[a-z0-9_]+$/i.test(statName)) continue;
        if (
          typeof count !== "number" ||
          !Number.isSafeInteger(count) ||
          count <= 0 ||
          count > 0x7fffffff
        ) {
          continue;
        }
        advances.push({ statName, count });
      }

      if (profileId === "athena" && adapter.supportsDailyQuests && advances.length > 0) {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (attempt > 0) profile = await profiles.load(accountId, "athena");
          const result = advanceDailyQuestObjectives(profile, advances);
          if (!result) {
            return epicError(
              res,
              422,
              "errors.com.epicgames.fortnite.invalid_request",
              "Quest advances are invalid",
              16027
            );
          }

          let saved = profile;
          if (result.profileChanges.length > 0) {
            const written = await profiles.saveIfRevision(
              result.changedProfile,
              profile.rvn
            );
            if (!written) continue;
            saved = written;
          }

          // Resgata as diarias que fecharam: vira Claimed e credita o XP sazonal do premio.
          const claimed = await claimCompletedQuest(
            accountId,
            saved,
            adapter.season,
            result.profileChanges
          );

          const attributes = claimed.profile.stats.attributes as Record<string, any>;
          console.log(
            `[gs][quests] account=${accountId} | advances=${advances.length} | changes=${claimed.changes.length} | claims=${claimed.claimed} | level=${attributes.level ?? "-"} xp=${attributes.xp ?? "-"} book_level=${attributes.book_level ?? "-"}`
          );
          return res.json(deltaUpdate(claimed.profile, profile.rvn, claimed.changes));
        }
        return epicError(
          res,
          409,
          "errors.com.epicgames.modules.profiles.profile_revision_mismatch",
          "Quest progress changed. Retry the update.",
          12813
        );
      }

      return res.json(deltaUpdate(profile, profile.rvn, []));
    } catch (error) {
      return next(error);
    }
  }
);

// O Core envia as colecoes da partida (no 7.40, as capturas de peixe do Creative).
// Registra o reportId e responde sem alterar o profile: o envio e apenas
// confirmado, sem mudar progresso.
dedicatedServerRouter.post(
  "/fortnite/api/game/v2/profile/:accountId/dedicated_server/BulkUpdateCollections",
  requireAuth,
  async (req: AuthenticatedRequest, res, next: NextFunction) => {
    try {
      const adapter = resolveAdapter(req.get("user-agent"));
      const profileId = String(req.query.profileId ?? "collections");
      if (!isProfileId(profileId)) {
        return epicError(
          res,
          400,
          "errors.com.epicgames.fortnite.invalid_profile",
          `Invalid profileId ${profileId}`,
          12801
        );
      }
      const accountId = servedAccountId(req);
      if (!accountId) {
        return epicError(
          res,
          400,
          "errors.com.epicgames.fortnite.invalid_request",
          "A valid accountId is required",
          16027
        );
      }

      const body = isRecord(req.body) ? req.body : {};
      const items = Array.isArray(body.items) ? body.items : [];
      const duplicate = duplicateReport(body.reportId);
      const profile = await loadOrSeedProfile(accountId, profileId, adapter.season);

      if (!duplicate && items.length > 0) {
        console.log(
          `[gs][collections] account=${accountId} | items=${items.length} (ack, progresso nao aplicado)`
        );
      }
      return res.json(deltaUpdate(profile, profile.rvn, []));
    } catch (error) {
      return next(error);
    }
  }
);

dedicatedServerRouter.get(
  "/fortnite/api/game/v2/cheats",
  requireAuth,
  (_req: AuthenticatedRequest, res) => {
    res.json({ allowed: "everyone", mode: "everyone" });
  }
);

dedicatedServerRouter.get(
  "/fortnite/api/game/v2/world/structurelimit",
  requireAuth,
  (req: AuthenticatedRequest, res) => {
    res.json({
      templateId: String(req.query.templateId ?? ""),
      stormShield: null,
      maxStructures: null,
    });
  }
);
