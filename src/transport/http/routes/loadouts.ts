import { NextFunction, Router } from "express";
import { requireAuth, AuthenticatedRequest } from "../middleware/auth";
import { epicError } from "../middleware/error";
import { ProfileRepository } from "../../../infrastructure/persistence/ProfileRepository";
import { bumpRevision, ProfileChange } from "../../../domain/profile/Profile";
import { deltaUpdate } from "../../../domain/profile/envelope";
import {
  copyCosmeticLoadout,
  deleteCosmeticLoadout,
  setActiveLoadoutIndex,
  setCosmeticLockerName,
  setRandomCosmeticLoadout,
  type LoadoutResult,
} from "../../../domain/profile/loadouts";

/**
 * Comandos dos presets do locker (saved loadouts, 12.21+).
 *
 * Este router é montado ANTES do mcpRouter: o mcpRouter tem uma rota genérica
 * `/:command` que responde delta vazio para tudo o que não conhece — por isso
 * CopyCosmeticLoadout respondia "OK" mas não fazia nada. Aqui os comandos de
 * loadout são tratados de verdade, e o resto cai para o mcpRouter via next().
 */

export const loadoutsRouter = Router();
const profiles = new ProfileRepository();

type LoadoutHandler = (
  profile: any,
  body: any,
  changes: ProfileChange[]
) => LoadoutResult;

const HANDLERS: Record<string, LoadoutHandler> = {
  copycosmeticloadout: copyCosmeticLoadout,
  deletecosmeticloadout: deleteCosmeticLoadout,
  setcosmeticlockername: setCosmeticLockerName,
  setactiveloadoutindex: setActiveLoadoutIndex,
  setrandomcosmeticloadout: setRandomCosmeticLoadout,
  setrandomcosmeticloadoutflag: setRandomCosmeticLoadout,
};

loadoutsRouter.post(
  "/fortnite/api/game/v2/profile/:accountId/client/:command",
  requireAuth,
  async (req: AuthenticatedRequest, res, next: NextFunction) => {
    const command = String(req.params.command ?? "").toLowerCase();
    const handler = HANDLERS[command];
    if (!handler) return next();

    try {
      const accountId = String(req.params.accountId ?? "");
      const profileId = String(req.query.profileId ?? "athena");
      if (profileId !== "athena") return next();

      const profile = await profiles.load(accountId, "athena");
      if (profile.rvn === 0) return next();

      const working = structuredClone(profile);
      const changes: ProfileChange[] = [];
      const result = handler(working, req.body ?? {}, changes);

      if (result.reason && changes.length === 0) {
        return epicError(
          res,
          400,
          "errors.com.epicgames.fortnite.invalid_parameter",
          result.reason,
          16027
        );
      }

      if (!result.changed || changes.length === 0) {
        return res.json(deltaUpdate(profile, profile.rvn, []));
      }

      bumpRevision(working);
      const saved = await profiles.saveIfRevision(working, profile.rvn);
      if (!saved) {
        return epicError(
          res,
          409,
          "errors.com.epicgames.modules.profiles.profile_revision_mismatch",
          "The athena profile changed. Retry the loadout update.",
          12813
        );
      }

      console.log(
        `[loadouts] ${command} | account=${accountId} | changes=${changes.length}`
      );
      return res.json(deltaUpdate(saved, profile.rvn, changes));
    } catch (error) {
      return next(error);
    }
  }
);
