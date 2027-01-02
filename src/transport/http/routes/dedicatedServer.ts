import { Router, NextFunction } from "express";
import { requireAuth, AuthenticatedRequest } from "../middleware/auth";
import { ProfileRepository } from "../../../infrastructure/persistence/ProfileRepository";
import {
  isProfileId,
  seedProfile,
  ProfileId,
} from "../../../infrastructure/catalog/fortnite";
import { deltaUpdate } from "../../../domain/profile/envelope";
import { advanceDailyQuestObjectives } from "../../../domain/profile/commands";
import { claimCompletedQuests } from "../../../domain/profile/claimQuests";
import { getBattlePassRewardTable } from "../../../infrastructure/catalog/BattlePassRewards";
import {
  grantMissingTierRewards,
  queueTierRewards,
} from "../../../domain/profile/tierRewards";
import { Profile, ProfileChange, bumpRevision } from "../../../domain/profile/Profile";
import { resolveAdapter } from "../../../domain/build/adapter";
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

// Concede os itens de tier que faltam no perfil. O reconcile grava as chaves de resgate e, nos
// logs do 12.41, os itens nao apareciam no perfil (itemChanges=0, emote do tier 2 ausente).
// Aqui o que e concedido fica pendente para o recordresults seguinte mostrar na tela.
const grantTiers = async (
  accountId: string,
  profile: Profile,
  season: number,
  changes: ProfileChange[]
): Promise<Profile> => {
  const table = getBattlePassRewardTable(season);
  if (!table) return profile;
  let currency = await loadOrSeedProfile(accountId, "common_core", season);
  const grant = grantMissingTierRewards(profile, currency, table, season);
  if (grant.athenaChanges.length === 0 && grant.currencyChanges.length === 0) return profile;

  changes.push(...grant.athenaChanges);
  bumpRevision(profile);
  const written = await profiles.save(profile);
  const saved = written ?? profile;
  if (grant.currencyChanges.length > 0) {
    bumpRevision(currency);
    await profiles.save(currency);
  }
  // Guarda os itens para o recordresults (que responde o FAthenaRewardResult da tela).
  queueTierRewards(accountId, grant.granted);
  console.log(
    `[gs][quests] tier rewards | account=${accountId} | count=${grant.granted.length} | itens=${grant.granted
      .map((g) => g.templateId)
      .join(",")} | pending=1`
  );
  return saved;
};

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

          const changes: ProfileChange[] = [...result.profileChanges];
          let saved = profile;
          if (changes.length > 0) {
            const written = await profiles.saveIfRevision(
              result.changedProfile,
              profile.rvn
            );
            if (!written) continue;
            saved = written;
          }

          // Resgata as diarias que fecharam: vira Claimed e credita o XP sazonal do premio.
          const claim = claimCompletedQuests(accountId, saved, adapter.season);
          if (claim.claimed > 0) {
            changes.push(...claim.changes);
            bumpRevision(saved);
            const written = await profiles.save(saved);
            if (written) saved = written;
          }

          // O tier pode ter subido: concede os itens que faltam no perfil.
          saved = await grantTiers(accountId, saved, adapter.season, changes);

          const attributes = saved.stats.attributes as Record<string, any>;
          console.log(
            `[gs][quests] account=${accountId} | advances=${advances.length} | changes=${changes.length} | claims=${claim.claimed} | xp=${claim.xp} | level=${attributes.level ?? "-"} xp=${attributes.xp ?? "-"} book_level=${attributes.book_level ?? "-"}`
          );
          return res.json(deltaUpdate(saved, profile.rvn, changes));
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
