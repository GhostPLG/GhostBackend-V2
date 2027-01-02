import { Router, NextFunction } from "express";
import { requireAuth, AuthenticatedRequest } from "../middleware/auth";
import { ProfileRepository } from "../../../infrastructure/persistence/ProfileRepository";
import { isProfileId, seedProfile } from "../../../infrastructure/catalog/fortnite";
import { deltaUpdate } from "../../../domain/profile/envelope";
import { advanceDailyQuestObjectives } from "../../../domain/profile/commands";
import { resolveAdapter } from "../../../domain/build/adapter";
import { epicError } from "../middleware/error";

/**
 * O cliente manda os stat events das quests ("elimine 5 jogadores", "cause 2000 de dano"...) por
 * aqui, no perfil athena: `{ advance: [{ statName, count }] }`.
 *
 * O Core-Backend responde isso em `UpdateQuestClientObjectives` (src/services/mcp/commands). Aqui
 * a rota não existia: o mcpRouter respondia o caminho genérico e nenhuma quest avançava pelos
 * stat events do cliente — só as de resultado de partida (updateDailyQuestsFromMatchResult, no
 * report da GS).
 *
 * Montado antes do mcpRouter no server.ts para vencer o `/:command` genérico.
 */
export const questClientRouter = Router();
const profiles = new ProfileRepository();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isAccountId = (value: string): boolean => /^[0-9a-f]{32}$/i.test(value);

questClientRouter.post(
  "/fortnite/api/game/v2/profile/:accountId/client/UpdateQuestClientObjectives",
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

      const fromPath = String(req.params?.accountId ?? "");
      const fromToken = req.account?.accountId ?? "";
      const accountId = isAccountId(fromPath)
        ? fromPath.toLowerCase()
        : isAccountId(fromToken)
          ? fromToken.toLowerCase()
          : "";
      if (!accountId) {
        return epicError(
          res,
          400,
          "errors.com.epicgames.fortnite.invalid_request",
          "A valid accountId is required",
          16027
        );
      }

      let profile = await profiles.load(accountId, profileId);
      if (profile.rvn === 0) {
        const seeded = seedProfile(accountId, profileId, adapter.season);
        profile =
          (await profiles.save({ ...seeded, rvn: 1, commandRevision: 1 })) ?? profile;
      }

      const body = isRecord(req.body) ? req.body : {};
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

      if (profileId !== "athena" || advances.length === 0) {
        return res.json(deltaUpdate(profile, profile.rvn, []));
      }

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
          `[client][quests] account=${accountId} | advances=${advances.length} | changes=${result.profileChanges.length}`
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
    } catch (error) {
      return next(error);
    }
  }
);
