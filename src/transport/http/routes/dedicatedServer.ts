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
          if (result.profileChanges.length === 0) {
            return res.json(deltaUpdate(profile, profile.rvn, []));
          }
          const saved = await profiles.saveIfRevision(result.changedProfile, profile.rvn);
          if (!saved) continue;

          console.log(
            `[gs][quests] account=${accountId} | advances=${advances.length} | changes=${result.profileChanges.length}`
          );
          return res.json(deltaUpdate(saved, profile.rvn, result.profileChanges));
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
