import fs from "fs";
import path from "path";

export interface DailyQuestDefinition {
  templateId: string;
  type: "AthenaDailyQuest" | "AthenaBattlePassQuest";
  objectives: string[];
  targets?: Record<string, number>;
  rewards?: Record<string, number>;
}

const configFiles = new Map<number, string>([
  [2, "daily_quests_season2.json"],
  [4, "daily_quests_season4.json"],
  [6, "daily_quests_season6.json"],
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const getDailyQuests = (season: number): DailyQuestDefinition[] => {
  const configFile = configFiles.get(season);
  if (!configFile) {
    throw new Error(`Daily quests are not configured for season ${season}`);
  }

  const configPath = path.join(
    __dirname,
    "..",
    "..",
    "..",
    "Config",
    configFile
  );
  const parsed: unknown = JSON.parse(fs.readFileSync(configPath, "utf-8"));
  if (!Array.isArray(parsed) || parsed.length < 3) {
    throw new Error(
      `Season ${season} daily quest configuration must contain at least three quests`
    );
  }

  const seen = new Set<string>();
  return parsed.map((entry, index) => {
    const type =
      typeof entry === "object" &&
      entry !== null &&
      !Array.isArray(entry) &&
      entry.type === "AthenaBattlePassQuest"
        ? "AthenaBattlePassQuest"
        : "AthenaDailyQuest";
    const expectedPrefix =
      type === "AthenaBattlePassQuest"
        ? "Quest:athena_battlepass_"
        : "Quest:AthenaDaily";
    if (
      typeof entry !== "object" ||
      entry === null ||
      Array.isArray(entry) ||
      typeof entry.templateId !== "string" ||
      (entry.type !== undefined &&
        entry.type !== "AthenaDailyQuest" &&
        entry.type !== "AthenaBattlePassQuest") ||
      !entry.templateId
        .toLowerCase()
        .startsWith(expectedPrefix.toLowerCase()) ||
      !Array.isArray(entry.objectives) ||
      entry.objectives.length === 0 ||
      entry.objectives.some(
        (objective: unknown) =>
          typeof objective !== "string" ||
          !/^[a-z0-9_]+$/i.test(objective)
      )
    ) {
      throw new Error(
        `Invalid Season ${season} daily quest definition at index ${index}`
      );
    }

    const targets: Record<string, number> = {};
    if (entry.targets !== undefined) {
      if (!isRecord(entry.targets)) {
        throw new Error(
          `Invalid Season ${season} daily quest targets at index ${index}`
        );
      }
      for (const [objective, target] of Object.entries(entry.targets)) {
        if (
          !entry.objectives.includes(objective) ||
          typeof target !== "number" ||
          !Number.isSafeInteger(target) ||
          target < 1
        ) {
          throw new Error(
            `Invalid Season ${season} daily quest target at index ${index}`
          );
        }
        targets[objective] = target;
      }
    }

    const rewards: Record<string, number> = {};
    if (entry.rewards !== undefined) {
      if (!isRecord(entry.rewards)) {
        throw new Error(
          `Invalid Season ${season} daily quest rewards at index ${index}`
        );
      }
      for (const [templateId, quantity] of Object.entries(entry.rewards)) {
        if (
          !/^[a-z0-9_:]+$/i.test(templateId) ||
          typeof quantity !== "number" ||
          !Number.isSafeInteger(quantity) ||
          quantity < 1
        ) {
          throw new Error(
            `Invalid Season ${season} daily quest reward at index ${index}`
          );
        }
        rewards[templateId] = quantity;
      }
    }

    const templateKey = entry.templateId.toLowerCase();
    if (seen.has(templateKey)) {
      throw new Error(
        `Duplicate Season ${season} daily quest: ${entry.templateId}`
      );
    }
    seen.add(templateKey);
    return {
      templateId: entry.templateId,
      type,
      objectives: [...entry.objectives],
      ...(Object.keys(targets).length > 0 ? { targets } : {}),
      ...(Object.keys(rewards).length > 0 ? { rewards } : {}),
    };
  });
};
