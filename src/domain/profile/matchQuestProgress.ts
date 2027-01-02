import { Profile, ProfileChange } from "./Profile";
import { getDailyQuests } from "../../infrastructure/catalog/DailyQuests";

/**
 * Avança as diárias cujos objetivos são contados pelo resultado da partida (place/kills), não pelo
 * dedicated_server/UpdateQuests.
 *
 * O FortQuestManager.cpp:1823 diz que colocação e kills são contados pelo backend no
 * battleroyale/recordresults (countedFromResults), e a GS pula esses objetivos no UpdateQuests para
 * não contar duas vezes. No commands.ts, o getProgressDelta do updateDailyQuestsFromMatchResult só
 * mapeia os nomes antigos (athena_daily_kill_players_v2 etc.), então os objetivos da season 12
 * ("quest_s12_daily_elim", alvo 5) caem no default (0) e a missão nunca anda.
 *
 * Aqui o mapeamento é feito pelos nomes da season 12, sem depender de editar o commands.ts.
 */
const DAILY_TEMPLATE_PREFIXES = [
  "quest:athenadaily",
  "quest:athena_battlepass_",
  "quest:quest_s",
];

const isDailyTemplate = (templateId: string): boolean => {
  const normalized = templateId.toLowerCase();
  return DAILY_TEMPLATE_PREFIXES.some((prefix) => normalized.startsWith(prefix));
};

export interface MatchResultForQuests {
  mode: "solo" | "duo" | "squad" | "other";
  place: number;
  kills: number;
}

const deltaForObjective = (objective: string, result: MatchResultForQuests): number => {
  const name = objective.toLowerCase();
  // Eliminação genérica: "quest_s12_daily_elim" (as específicas — elim_shotgun, elim_noads etc. —
  // vêm pelo UpdateQuests da GS e não podem ser contadas aqui).
  if (/(^|_)elim$/.test(name)) return result.kills;
  if (/(^|_)play_matches?$/.test(name)) return 1;
  if (name.includes("solo_top50")) return result.mode === "solo" && result.place <= 50 ? 1 : 0;
  if (name.includes("solo_top25")) return result.mode === "solo" && result.place <= 25 ? 1 : 0;
  if (name.includes("squad_top12")) return result.mode === "squad" && result.place <= 12 ? 1 : 0;
  if (name.includes("squad_top6")) return result.mode === "squad" && result.place <= 6 ? 1 : 0;
  return 0;
};

export const applyMatchResultQuests = (
  profile: Profile,
  season: number,
  result: MatchResultForQuests
): { changes: ProfileChange[]; advanced: number } => {
  const changes: ProfileChange[] = [];
  let advanced = 0;
  if (profile.profileId !== "athena") return { changes, advanced };

  const definitions = getDailyQuests(season);
  const byTemplate = new Map(definitions.map((d) => [d.templateId.toLowerCase(), d]));
  const now = new Date().toISOString();

  const activeDailies: string[] = [];
  for (const [itemId, item] of Object.entries(profile.items)) {
    if (!item || !isDailyTemplate(item.templateId)) continue;
    if (item.attributes?.quest_state !== "Active") continue;
    activeDailies.push(item.templateId);

    const definition = byTemplate.get(item.templateId.toLowerCase());
    if (!definition) continue;

    for (const objective of definition.objectives ?? []) {
      const delta = deltaForObjective(objective, result);
      if (delta <= 0) continue;
      const attributeName = `completion_${objective}`;
      const target = definition.targets?.[objective];
      const current = Number(item.attributes[attributeName] ?? 0);
      if (target === undefined || !Number.isFinite(current)) continue;

      const next = Math.min(target, current + delta);
      if (next === current) continue;

      item.attributes[attributeName] = next;
      changes.push({
        changeType: "itemAttrChanged",
        itemId,
        attributeName,
        attributeValue: next,
      } as any);
      advanced += 1;
      console.log(
        `[match][quests] advance | quest=${item.templateId} | objective=${objective} | ${current}->${next}/${target}`
      );

      if (next >= target) {
        item.attributes.quest_state = "Completed";
        item.attributes.last_state_change_time = now;
        changes.push({
          changeType: "itemAttrChanged",
          itemId,
          attributeName: "quest_state",
          attributeValue: "Completed",
        } as any);
        changes.push({
          changeType: "itemAttrChanged",
          itemId,
          attributeName: "last_state_change_time",
          attributeValue: now,
        } as any);
      }
    }
  }

  console.log(
    `[match][quests] active=${activeDailies.length} | ${activeDailies.join(",")} | kills=${result.kills} | place=${result.place} | advanced=${advanced}`
  );

  return { changes, advanced };
};
