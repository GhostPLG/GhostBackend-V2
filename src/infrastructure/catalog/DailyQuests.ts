import fs from "fs";
import path from "path";

export interface DailyQuestDefinition {
  templateId: string;
  objectives: string[];
}

const configFiles = new Map<number, string>([
  [2, "daily_quests_season2.json"],
  [6, "daily_quests_season6.json"],
]);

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
    if (
      typeof entry !== "object" ||
      entry === null ||
      Array.isArray(entry) ||
      typeof entry.templateId !== "string" ||
      !entry.templateId.startsWith("Quest:AthenaDaily") ||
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

    const templateKey = entry.templateId.toLowerCase();
    if (seen.has(templateKey)) {
      throw new Error(
        `Duplicate Season ${season} daily quest: ${entry.templateId}`
      );
    }
    seen.add(templateKey);
    return {
      templateId: entry.templateId,
      objectives: [...entry.objectives],
    };
  });
};
