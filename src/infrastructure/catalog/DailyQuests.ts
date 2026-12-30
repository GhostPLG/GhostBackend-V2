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
  [7, "daily_quests_season7.json"],
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const configPath = (file: string): string =>
  path.join(__dirname, "..", "..", "..", "Config", file);

export const getDailyQuests = (season: number): DailyQuestDefinition[] => {
  const configFile = configFiles.get(season);
  if (!configFile) {
    throw new Error(`Daily quests are not configured for season ${season}`);
  }
  const filePath = configPath(configFile);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Daily quests are not configured for season ${season}`);
  }
  const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf-8"));
  if (!Array.isArray(parsed)) {
    throw new Error(`Daily quest configuration for season ${season} must be an array`);
  }

  return parsed.map((entry, index) => {
    if (!isRecord(entry) || typeof entry.templateId !== "string" || !entry.templateId) {
      throw new Error(`Invalid daily quest entry at index ${index} for season ${season}`);
    }
    const type =
      entry.type === "AthenaBattlePassQuest"
        ? "AthenaBattlePassQuest"
        : "AthenaDailyQuest";
    const objectives = Array.isArray(entry.objectives)
      ? entry.objectives.filter(
          (objective): objective is string => typeof objective === "string"
        )
      : [];
    const targets = isRecord(entry.targets)
      ? (entry.targets as Record<string, number>)
      : undefined;
    const rewards = isRecord(entry.rewards)
      ? (entry.rewards as Record<string, number>)
      : undefined;
    return { templateId: entry.templateId, type, objectives, targets, rewards };
  });
};
