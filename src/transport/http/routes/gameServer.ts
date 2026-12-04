import { NextFunction, Request, Response, Router } from "express";
import { Profile, ProfileItem } from "../../../domain/profile/Profile";
import {
  ensureDailyQuests,
  updateDailyQuestProgress,
  updateDailyQuestsFromMatchResult,
} from "../../../domain/profile/commands";
import type { DailyQuestMatchResult } from "../../../domain/profile/commands";
import { getDailyQuests } from "../../../infrastructure/catalog/DailyQuests";
import { seedProfile } from "../../../infrastructure/catalog/fortnite";
import { ProfileRepository } from "../../../infrastructure/persistence/ProfileRepository";
import { resolveAdapter } from "../../../domain/build/adapter";

export const gameServerRouter = Router();
const profiles = new ProfileRepository();
const adapter = resolveAdapter(undefined);

// ACESSO: loopback é INTENCIONAL. O GhostGS (servidor dedicado) roda na
// mesma máquina (GAME_SERVER_IP=127.0.0.1) e consome estas rotas:
//  - GET  .../snapshot       -> FetchPlayerCosmeticLoadout + LoadDailyQuestsFromSnapshot (FortGameMode.cpp)
//  - POST .../quest-progress -> ReportDailyQuestProgress (FortQuestManager.cpp)
//  - POST .../battleroyale/recordresults -> match-based daily quest objectives
// ambientes distribuídos trocaria requireLoopback por segredo compartilhado
// em header (ex.: X-GS-Secret), comparado com constant-time compare.

const isLoopbackRequest = (remoteAddress?: string): boolean => {
  if (!remoteAddress) return false;
  const address = remoteAddress.toLowerCase().replace(/^::ffff:/, "");
  return address === "::1" || address.startsWith("127.");
};

const isAccountId = (value: string): boolean => /^[0-9a-f]{32}$/i.test(value);

const requireLoopback = (
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  if (!isLoopbackRequest(req.socket.remoteAddress)) {
    res.status(403).json({ error: "Loopback access only" });
    return;
  }
  next();
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isSafeCount = (value: unknown, maximum: number): value is number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= maximum;

const resolvePlaylistMode = (
  value: unknown
): DailyQuestMatchResult["mode"] => {
  const playlist = String(value ?? "").toLowerCase();
  if (playlist === "2" || playlist.includes("solo")) return "solo";
  if (playlist === "10" || playlist.includes("duo")) return "duo";
  if (playlist === "9" || playlist.includes("squad")) return "squad";
  return "other";
};

const getActiveLocker = (profile: Profile): ProfileItem | undefined => {
  const attributes = profile.stats.attributes;
  const loadouts = attributes.loadouts;
  const activeIndex = Number(attributes.active_loadout_index ?? 0);
  if (Array.isArray(loadouts) && Number.isSafeInteger(activeIndex)) {
    const activeId = loadouts[activeIndex];
    if (
      typeof activeId === "string" &&
      profile.items[activeId]?.templateId.toLowerCase() ===
        "cosmeticlocker:cosmeticlocker_athena"
    ) {
      return profile.items[activeId];
    }
  }

  const locker = Object.values(profile.items).find(
    (item) =>
      item.templateId.toLowerCase() === "cosmeticlocker:cosmeticlocker_athena"
  );
  return locker;
};

const getSlotItem = (
  locker: ProfileItem | undefined,
  slotName: string
): string => {
  const lockerSlotsData = locker?.attributes.locker_slots_data;
  if (!isRecord(lockerSlotsData) || !isRecord(lockerSlotsData.slots)) return "";
  const slot = lockerSlotsData.slots[slotName];
  if (!isRecord(slot)) return "";
  const items = slot.items;
  const templateId = Array.isArray(items) ? items[0] : undefined;
  return typeof templateId === "string" &&
    /^[a-z0-9_:]+$/i.test(templateId)
    ? templateId
    : "";
};

const encodeProfileSnapshot = (profile: Profile): string => {
  const locker = getActiveLocker(profile);
  const lines = [
    `account=${profile.accountId}`,
    `character=${getSlotItem(locker, "Character")}`,
    `backpack=${getSlotItem(locker, "Backpack")}`,
    `pickaxe=${getSlotItem(locker, "Pickaxe")}`,
    `glider=${getSlotItem(locker, "Glider")}`,
    `contrail=${getSlotItem(locker, "SkyDiveContrail")}`,
  ];
  const questDefinitions = adapter.supportsDailyQuests
    ? getDailyQuests(adapter.season)
    : [];

  for (const [itemId, item] of Object.entries(profile.items)) {
    if (item.attributes.quest_state !== "Active") continue;

    const definition = questDefinitions.find(
      (candidate) =>
        candidate.templateId.toLowerCase() === item.templateId.toLowerCase()
    );
    if (!definition || !/^[a-f0-9]{32}$/i.test(itemId)) continue;

    const objectiveProgress = definition.objectives
      .map((objective) => {
        const progress = item.attributes[`completion_${objective}`];
        const target = definition.targets?.[objective] ?? 0;
        return `${objective}:${
          typeof progress === "number" &&
          Number.isSafeInteger(progress) &&
          progress >= 0
            ? progress
            : 0
        }:${target}`;
      })
      .join(",");
    lines.push(`quest=${itemId}|${item.templateId}|${objectiveProgress}`);
  }

  return `${lines.join("\n")}\n`;
};

gameServerRouter.get(
  "/fortnite/api/internal/gs/profiles/:accountId/snapshot",
  requireLoopback,
  async (req, res, next) => {
    try {
      const { accountId } = req.params;
      if (!isAccountId(accountId)) {
        return res.status(400).json({ error: "Invalid account id" });
      }

      let profile = await profiles.load(accountId, "athena");
      if (profile.rvn === 0) {
        const seeded = seedProfile(accountId, "athena", adapter.season);
        const initialized: Profile = {
          ...seeded,
          rvn: 1,
          commandRevision: 1,
        };
        const saved = await profiles.save(initialized);
        if (!saved) throw new Error("Failed to initialize Athena profile");
        profile = saved;
      }

      if (adapter.supportsDailyQuests) {
        const questResult = ensureDailyQuests(profile);
        if (questResult.profileChanges.length > 0) {
          const saved = await profiles.saveIfRevision(
            questResult.changedProfile,
            profile.rvn
          );
          if (!saved) {
            return res.status(409).json({ error: "Profile revision conflict" });
          }
          profile = saved;
        }
      }

      res.type("text/plain").send(encodeProfileSnapshot(profile));
    } catch (error) {
      next(error);
    }
  }
);

gameServerRouter.post(
  "/fortnite/api/game/v2/battleroyale/recordresults",
  requireLoopback,
  async (req, res, next) => {
    try {
      if (!adapter.supportsDailyQuests) {
        return res
          .status(410)
          .json({ error: "Daily quests are disabled for this build" });
      }

      const body = req.body;
      if (
        !isRecord(body) ||
        (body.matchId !== undefined &&
          body.matchId !== null &&
          (typeof body.matchId !== "string" ||
            !/^[a-z0-9_-]{1,128}$/i.test(body.matchId))) ||
        !Array.isArray(body.results) ||
        body.results.length > 100
      ) {
        return res.status(400).json({ error: "Invalid match results payload" });
      }

      const parsedResults: Array<{
        accountId: string;
        result: DailyQuestMatchResult;
      }> = [];
      for (const rawResult of body.results) {
        if (
          !isRecord(rawResult) ||
          typeof rawResult.accountId !== "string" ||
          !isAccountId(rawResult.accountId) ||
          !isSafeCount(rawResult.place, 1000) ||
          rawResult.place < 1 ||
          !isSafeCount(rawResult.kills, 1000) ||
          (rawResult.secondsAlive !== undefined &&
            rawResult.secondsAlive !== null &&
            !isSafeCount(rawResult.secondsAlive, 24 * 60 * 60)) ||
          (rawResult.playersOutlived !== undefined &&
            rawResult.playersOutlived !== null &&
            !isSafeCount(rawResult.playersOutlived, 0x7fffffff))
        ) {
          return res.status(400).json({ error: "Invalid player match result" });
        }

        const mode = resolvePlaylistMode(
          rawResult.mode ?? rawResult.playlistId ?? body.playlistId
        );
        parsedResults.push({
          accountId: rawResult.accountId,
          result: {
            ...(typeof body.matchId === "string"
              ? { matchId: body.matchId }
              : {}),
            mode,
            place: rawResult.place,
            kills: rawResult.kills,
          },
        });
      }

      const noMatchRewards = (accountId: string): Record<string, unknown> => ({
        accountId,
        levelsGained: 0,
        bookLevelsGained: 0,
        totalSeasonXpGained: 0,
        totalBookXpGained: 0,
        prePenaltySeasonXpGained: 0,
        xpMultipliers: [],
        rewards: [],
      });
      const savedResults: Array<Record<string, unknown>> = [];
      for (const { accountId, result } of parsedResults) {
        let savedResult = false;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const profile = await profiles.load(accountId, "athena");
          if (profile.rvn === 0) {
            return res.status(404).json({ error: "Athena profile not found" });
          }

          const initialized = ensureDailyQuests(profile);
          const baseProfile =
            initialized.profileChanges.length > 0
              ? initialized.changedProfile
              : profile;
          const progress = updateDailyQuestsFromMatchResult(
            baseProfile,
            result
          );
          if (!progress) {
            return res.status(422).json({ error: "Match result is not valid" });
          }

          const profileChanges = [
            ...initialized.profileChanges,
            ...progress.profileChanges,
          ];
          console.log(
            `[quest] match result received | account=${accountId}` +
              ` | matchId=${result.matchId ?? "missing"} | mode=${result.mode}` +
              ` | place=${result.place} | kills=${result.kills}` +
              ` | changes=${progress.profileChanges.length}`
          );
          if (profileChanges.length === 0) {
            savedResults.push(noMatchRewards(accountId));
            savedResult = true;
            break;
          }

          const changedProfile =
            progress.profileChanges.length > 0
              ? progress.changedProfile
              : baseProfile;
          const saved = await profiles.saveIfRevision(
            changedProfile,
            profile.rvn
          );
          if (saved) {
            savedResults.push(noMatchRewards(accountId));
            savedResult = true;
            break;
          }
        }
        if (!savedResult) {
          return res.status(409).json({ error: "Profile revision conflict" });
        }
      }

      return res.json({ results: savedResults });
    } catch (error) {
      next(error);
    }
  }
);

gameServerRouter.post(
  "/fortnite/api/internal/gs/profiles/:accountId/quest-progress",
  requireLoopback,
  async (req, res, next) => {
    try {
      if (!adapter.supportsDailyQuests) {
        return res
          .status(410)
          .json({ error: "Daily quests are disabled for this build" });
      }

      const { accountId } = req.params;
      const { questId, templateId, objective, progress, completed = false } =
        req.body ?? {};
      const questIdOrTemplateId =
        typeof questId === "string" ? questId : templateId;
      if (
        !isAccountId(accountId) ||
        typeof questIdOrTemplateId !== "string" ||
        !(
          /^[a-f0-9]{32}$/i.test(questIdOrTemplateId) ||
          /^Quest:(?:AthenaDaily|athena_battlepass_)[A-Za-z0-9_]*$/i.test(
            questIdOrTemplateId
          )
        ) ||
        typeof objective !== "string" ||
        typeof progress !== "number" ||
        !Number.isSafeInteger(progress) ||
        progress < 0 ||
        progress > 0x7fffffff ||
        typeof completed !== "boolean"
      ) {
        return res.status(400).json({ error: "Invalid quest progress payload" });
      }

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const profile = await profiles.load(accountId, "athena");
        if (profile.rvn === 0) {
          return res.status(404).json({ error: "Athena profile not found" });
        }

        const result = updateDailyQuestProgress(
          profile,
          questIdOrTemplateId,
          objective,
          progress,
          completed
        );
        if (!result) {
          return res.status(422).json({ error: "Quest progress is not valid" });
        }
        if (result.profileChanges.length === 0) {
          return res.status(204).end();
        }

        const saved = await profiles.saveIfRevision(
          result.changedProfile,
          profile.rvn
        );
        if (saved) return res.status(204).end();
      }

      res.status(409).json({ error: "Profile revision conflict" });
    } catch (error) {
      next(error);
    }
  }
);
