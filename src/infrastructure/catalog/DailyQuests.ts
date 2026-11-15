import fs from "fs";
import path from "path";

export interface DailyQuestDefinition {
  templateId: string;
  objectives: string[];
}

const configPath = path.join(
  __dirname,
  "..",
  "..",
  "..",
  "Config",
  "daily_quests_season6.json"
);

export const getSeason6DailyQuests = (): DailyQuestDefinition[] => {
  const parsed: unknown = JSON.parse(fs.readFileSync(configPath, "utf-8"));
  if (!Array.isArray(parsed) || parsed.length < 3) {
    throw new Error("Season 6 daily quest configuration must contain at least three quests");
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
      throw new Error(`Invalid Season 6 daily quest definition at index ${index}`);
    }

    const templateKey = entry.templateId.toLowerCase();
    if (seen.has(templateKey)) {
      throw new Error(`Duplicate Season 6 daily quest: ${entry.templateId}`);
    }
    seen.add(templateKey);
    return {
      templateId: entry.templateId,
      objectives: [...entry.objectives],
    };
  });
};
