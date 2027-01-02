import { Router, Request, Response, NextFunction } from "express";
import { randomUUID } from "crypto";
import { ProfileRepository } from "../../../infrastructure/persistence/ProfileRepository";
import { seedProfile } from "../../../infrastructure/catalog/fortnite";
import { Profile, ProfileChange, bumpRevision } from "../../../domain/profile/Profile";
import { resolveAdapter } from "../../../domain/build/adapter";
import {
  reconcileBattlePassRewards,
  updateDailyQuestsFromMatchResult,
  type BattlePassRewardTable,
} from "../../../domain/profile/commands";
import { claimCompletedQuests } from "../../../domain/profile/claimQuests";
import { applyMatchResultQuests } from "../../../domain/profile/matchQuestProgress";
import {
  grantMissingTierRewards,
  takePendingTierRewards,
} from "../../../domain/profile/tierRewards";

/**
 * Relatório de fim de partida da GS (CoreV2): POST /fortnite/api/game/v2/battleroyale/recordresults.
 *
 * Corpo: { playlistId, results: [{ accountId, place, kills, botKills, secondsAlive,
 *   playersOutlived?, side, accoladeXp?, accolades?: [{ templateId, count, medal }] }],
 *   countWins, matchId } e, do Chapter 2, um relatório só de XP (xpOnly: true).
 *
 * Faz o que o Core-Backend faz (services/fortnite/battleroyale.js): accoladeXp com o
 * season_match_boost por cima, medalhas furando o punch card diário, XP supercharged (rested_xp),
 * XP de temporada (level/xp/accountLevel), estrelas do passe (book_level/book_xp), recompensas de
 * tier, e a resposta em FAthenaRewardResult com os grupos de recompensa — inclusive os itens
 * concedidos no campo `items` de um grupo, no formato lootEntry do Core
 * ({ itemType, itemGuid, itemProfile, quantity }), que é o que a tela de fim de partida mostra.
 *
 * A daily de eliminação genérica (quest_s12_daily_elim) não chega no UpdateQuests: a GS conta
 * colocação e kills pelo resultado, então ela é avançada aqui (applyMatchResultQuests) e resgatada
 * (claim) na hora.
 *
 * Os itens de tier concedidos no dedicated_server/UpdateQuests (que chega antes) ficam pendentes
 * por conta e são devolvidos aqui, para a tela receber.
 */
export const matchRewardsRouter = Router();
const profiles = new ProfileRepository();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isAccountId = (value: string): boolean => /^[0-9a-f]{32}$/i.test(value);

const REWARD_SOURCE = {
  MinutesPlayed: 1,
  TeamKills: 3,
  Placement: 6,
  Medals: 7,
  FirstWin: 8,
  SeasonLevelUp: 9,
  BookLevelUp: 10,
  MatchXP: 11,
} as const;

const PUNCH_CARD_TEMPLATE = "medalspunchcard:dailypunchcard";
const DEFAULT_PUNCHES = 10;

const setStatChange = (changes: ProfileChange[], name: string, value: unknown): void => {
  const existing = changes.find((c) => c.changeType === "statModified" && c.name === name);
  if (existing) {
    existing.value = value;
    return;
  }
  changes.push({ changeType: "statModified", name, value });
};

const setAttrChange = (
  changes: ProfileChange[],
  itemId: string,
  attributeName: string,
  attributeValue: unknown
): void => {
  const existing = changes.find(
    (c) => c.changeType === "itemAttrChanged" && c.itemId === itemId && c.attributeName === attributeName
  );
  if (existing) {
    existing.attributeValue = attributeValue;
    return;
  }
  changes.push({ changeType: "itemAttrChanged", itemId, attributeName, attributeValue });
};

const describe = (profile: Profile): string => {
  const a = profile.stats.attributes as Record<string, any>;
  return `level=${a.level ?? "-"} xp=${a.xp ?? "-"} accountLevel=${a.accountLevel ?? "-"} book_level=${a.book_level ?? "-"} book_xp=${a.book_xp ?? "-"} rested_xp=${a.rested_xp ?? "-"}`;
};

let cachedTable: { season: number; table: BattlePassRewardTable } | null = null;

const loadBattlePassTable = async (season: number): Promise<BattlePassRewardTable | null> => {
  if (cachedTable?.season === season) return cachedTable.table;
  try {
    const mod: any = await import("../../../infrastructure/catalog/BattlePassRewards");
    const loader =
      mod.getBattlePassRewardTable ??
      mod.getBattlePassRewards ??
      mod.loadBattlePassRewardTable ??
      mod.loadBattlePassRewards ??
      mod.getSeasonPassRewards ??
      mod.battlePassRewards ??
      mod.default;
    let table: any = null;
    if (typeof loader === "function") table = await loader(season);
    else if (loader && Array.isArray(loader.seasonXpToNextLevel)) table = loader;
    if (table && Array.isArray(table.seasonXpToNextLevel)) {
      cachedTable = { season, table };
      console.log(
        `[match][xp] tabela do battle pass carregada | season=${season} | niveis=${table.seasonXpToNextLevel.length}`
      );
      return table;
    }
    console.log(
      `[match][xp] BattlePassRewards sem loader reconhecido | exports=${Object.keys(mod).join(",")}`
    );
  } catch (error) {
    console.log(`[match][xp] falha ao carregar BattlePassRewards: ${(error as Error).message}`);
  }
  return null;
};

const applySeasonXp = (
  profile: Profile,
  seasonXp: number,
  table: BattlePassRewardTable,
  changes: ProfileChange[]
): number => {
  const attributes = profile.stats.attributes as Record<string, any>;
  const maxLevel = table.seasonXpToNextLevel.length + 1;
  const currentLevel = Number(attributes.level ?? 1);
  const currentXp = Number(attributes.xp ?? 0);
  if (!Number.isFinite(seasonXp) || seasonXp <= 0 || currentLevel < 1 || currentLevel > maxLevel) {
    return 0;
  }
  let level = currentLevel;
  let xp = currentXp + seasonXp;
  while (level < maxLevel) {
    const xpToNext = table.seasonXpToNextLevel[level - 1];
    if (!Number.isFinite(xpToNext) || xpToNext <= 0) break;
    if (xp < xpToNext) break;
    xp -= xpToNext;
    level += 1;
  }
  if (level === maxLevel) xp = 0;
  const currentAccountLevel = Number(attributes.accountLevel ?? currentLevel);
  const accountLevel =
    (currentAccountLevel >= currentLevel ? currentAccountLevel : currentLevel) + level - currentLevel;
  attributes.xp = xp;
  attributes.level = level;
  attributes.accountLevel = accountLevel;
  setStatChange(changes, "xp", xp);
  setStatChange(changes, "level", level);
  setStatChange(changes, "accountLevel", accountLevel);
  const levelsGained = level - currentLevel;
  const fifth = Math.floor((level + 5) / 10) - Math.floor((currentLevel + 5) / 10);
  const tenth = Math.floor(level / 10) - Math.floor(currentLevel / 10);
  return levelsGained * 2 + fifth * 3 + tenth * 8;
};

const applyBattleStars = (
  profile: Profile,
  stars: number,
  table: BattlePassRewardTable,
  changes: ProfileChange[]
): void => {
  if (stars <= 0) return;
  const attributes = profile.stats.attributes as Record<string, any>;
  const maxTier = Math.max(table.paidRewards.length, table.freeRewards.length);
  const currentTier = Number(attributes.book_level ?? 1);
  const currentStars = Number(attributes.book_xp ?? 0);
  if (maxTier < 1 || !Number.isFinite(currentTier) || currentTier < 1 || currentTier > maxTier) return;
  let tier = currentTier;
  let total = currentStars + stars;
  while (tier < maxTier && total >= table.battleStarsPerTier) {
    total -= table.battleStarsPerTier;
    tier += 1;
  }
  if (tier === maxTier) total = 0;
  attributes.book_level = tier;
  attributes.book_xp = total;
  setStatChange(changes, "book_level", tier);
  setStatChange(changes, "book_xp", total);
};

/**
 * Punch card diário (MedalsPunchCard:dailypunchcard). Cria o item se o perfil não tiver: sem ele
 * as medalhas não contam (era o que fazia punches=0 nos logs).
 */
const punchMedals = (
  profile: Profile,
  accolades: Record<string, unknown>[],
  table: BattlePassRewardTable,
  changes: ProfileChange[]
): { xp: number; punches: number; punched: string[] } => {
  const result = { xp: 0, punches: 0, punched: [] as string[] };
  const medals = accolades.filter(
    (a) => a.medal === true && typeof a.templateId === "string" && (a.templateId as string).length > 0
  );
  if (medals.length === 0) return result;

  let itemId = Object.keys(profile.items).find(
    (id) => profile.items[id]?.templateId?.toLowerCase() === PUNCH_CARD_TEMPLATE
  );
  if (!itemId) {
    itemId = randomUUID().replace(/-/g, "");
    profile.items[itemId] = {
      templateId: "MedalsPunchCard:dailypunchcard",
      attributes: {
        medal_punch_list: [],
        level: 1,
        item_seen: true,
        xp: 0,
        favorite: false,
      },
      quantity: 1,
    } as any;
    changes.push({ changeType: "itemAdded", itemId, item: profile.items[itemId] } as any);
    console.log(`[match][xp] punch card criado | account=${profile.accountId} | itemId=${itemId}`);
  }

  const item = profile.items[itemId];
  const attributes = item.attributes as Record<string, any>;
  const card: any = (table as any).punchCard ?? {};
  const punches = Number.isInteger(card?.punches) && card.punches > 0 ? card.punches : DEFAULT_PUNCHES;
  const list: string[] = Array.isArray(attributes.medal_punch_list)
    ? [...attributes.medal_punch_list]
    : [];
  while (list.length < punches) list.push("");

  const curveValue = (keys: unknown, punch: number): number => {
    const points = (Array.isArray(keys) ? keys : [])
      .filter((k: any) => k && Number.isFinite(k.punch) && Number.isFinite(k.value))
      .sort((a: any, b: any) => a.punch - b.punch);
    if (points.length === 0) return 0;
    if (punch <= points[0].punch) return points[0].value;
    if (punch >= points[points.length - 1].punch) return points[points.length - 1].value;
    for (let i = 1; i < points.length; i += 1) {
      if (punch <= points[i].punch) {
        const from = points[i - 1];
        const to = points[i];
        if (to.punch === from.punch) return to.value;
        return Math.round(
          from.value + ((to.value - from.value) * (punch - from.punch)) / (to.punch - from.punch)
        );
      }
    }
    return points[points.length - 1].value;
  };

  for (const medal of medals) {
    const templateId = String(medal.templateId);
    const count = Math.max(0, Number(medal.count) || 0);
    for (let i = 0; i < Math.min(count, punches); i += 1) {
      const slot = list.indexOf("");
      if (slot < 0) break;
      list[slot] = templateId;
      result.xp += Math.round(curveValue(card?.xp, slot + 1));
      result.punched.push(templateId);
      result.punches += 1;
    }
  }

  if (result.punches > 0) {
    attributes.medal_punch_list = list;
    setAttrChange(changes, itemId, "medal_punch_list", list);
  }
  return result;
};

const MATCH_PLACEMENTS: Record<number, readonly [number, number]> = {
  2: [10, 25],
  10: [5, 12],
  9: [3, 6],
};

const matchXpAwards = (
  playlistId: number,
  { place, kills, secondsAlive }: { place: number; kills: number; secondsAlive: number }
): Array<{ rewardSource: number; xp: number }> => {
  const [first, second] = MATCH_PLACEMENTS[playlistId] ?? [0, 0];
  const placement = place === 1 ? 300 : place <= first ? 100 : place <= second ? 50 : 0;
  return [
    { rewardSource: REWARD_SOURCE.MinutesPlayed, xp: Math.floor(secondsAlive / 60) * 5 },
    { rewardSource: REWARD_SOURCE.TeamKills, xp: kills * 50 },
    { rewardSource: REWARD_SOURCE.Placement, xp: placement },
  ].filter(({ xp }) => xp > 0);
};

const count = (value: unknown, max: number): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max ? value : null;

const loadOrSeed = async (
  accountId: string,
  profileId: "athena" | "common_core",
  season: number
): Promise<Profile> => {
  const loaded = await profiles.load(accountId, profileId);
  if (loaded && loaded.rvn !== 0) return loaded;
  const seeded = seedProfile(accountId, profileId, season);
  const initialized: Profile = { ...seeded, rvn: 1, commandRevision: 1 };
  return (await profiles.save(initialized)) ?? initialized;
};

matchRewardsRouter.post(
  "/fortnite/api/game/v2/battleroyale/recordresults",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = isRecord(req.body) ? req.body : {};
      const results = Array.isArray(body.results) ? body.results.filter(isRecord) : [];
      const hasXpEvents = results.some(
        (r) => typeof r.accoladeXp === "number" || Array.isArray(r.accolades) || r.xpOnly === true
      );
      if (!hasXpEvents) {
        return next();
      }

      const adapter = resolveAdapter(undefined);
      const playlistId = count(body.playlistId, 100000) ?? 0;
      const matchId =
        typeof body.matchId === "string" && /^[a-z0-9_-]{1,128}$/i.test(body.matchId)
          ? body.matchId
          : undefined;
      const answered: Array<Record<string, unknown>> = [];

      for (const raw of results) {
        const accountId =
          typeof raw.accountId === "string" && isAccountId(raw.accountId)
            ? raw.accountId.toLowerCase()
            : "";
        if (!accountId) continue;

        const place = count(raw.place, 1000);
        const kills = count(raw.kills, 1000);
        const secondsAlive = count(raw.secondsAlive, 24 * 60 * 60) ?? 0;
        const accoladeXp = count(raw.accoladeXp, 10_000_000);
        const accolades = Array.isArray(raw.accolades) ? raw.accolades.filter(isRecord) : [];

        let athena = await loadOrSeed(accountId, "athena", adapter.season);
        const currency = await loadOrSeed(accountId, "common_core", adapter.season);
        const season = Number(athena.stats.attributes?.season_num ?? adapter.season) || adapter.season;
        const rvnBefore = athena.rvn;
        console.log(`[match][xp] antes | account=${accountId} | rvn=${rvnBefore} | ${describe(athena)}`);

        const beforeLevel = Number(athena.stats.attributes?.level ?? 1);
        const beforeBookLevel = Number(athena.stats.attributes?.book_level ?? 1);
        const beforeStars = Number(athena.stats.attributes?.book_xp ?? 0);
        const changes: ProfileChange[] = [];
        const currencyChanges: ProfileChange[] = [];
        // Itens concedidos nesta partida, no formato lootEntry do Core-Backend.
        const lootItems: Array<{
          itemType: string;
          itemGuid: string;
          quantity: number;
          itemProfile: string;
        }> = [];
        let questClaims = 0;

        // Itens de tier concedidos no UpdateQuests (que chega antes): entram na resposta daqui.
        for (const pending of takePendingTierRewards(accountId)) {
          lootItems.push({
            itemType: pending.templateId,
            itemGuid: pending.itemId,
            quantity: pending.quantity,
            itemProfile: "athena",
          });
        }

        if (place !== null && kills !== null) {
          const mode = playlistId === 10 ? "duo" : playlistId === 2 ? "solo" : "other";
          const questResult = updateDailyQuestsFromMatchResult(athena, {
            ...(matchId ? { matchId } : {}),
            mode,
            place: place || 1,
            kills,
          });
          if (questResult) {
            athena = questResult.changedProfile;
            changes.push(...questResult.profileChanges);
          }

          // Objetivos da season 12 contados pelo resultado (eliminação genérica): o getProgressDelta
          // do commands.ts só conhece os nomes antigos, então eles são avançados aqui.
          const matchQuests = applyMatchResultQuests(athena, season, {
            mode,
            place: place || 1,
            kills,
          });
          changes.push(...matchQuests.changes);

          // Diárias que completaram pelo resultado (eliminação genérica): resgata na hora.
          const claim = claimCompletedQuests(accountId, athena, season);
          if (claim.claimed > 0) {
            changes.push(...claim.changes);
            questClaims += claim.claimed;
          }
        }

        let earnedXp = 0;
        if (accoladeXp !== null) {
          earnedXp = accoladeXp;
        } else if (place !== null && kills !== null) {
          earnedXp = matchXpAwards(playlistId, { place, kills, secondsAlive }).reduce(
            (sum, a) => sum + a.xp,
            0
          );
        }

        let seasonXp = 0;
        let medalXp = 0;
        let punches = 0;
        let punched: string[] = [];
        const attributes = athena.stats.attributes as Record<string, any>;
        if (earnedXp > 0) {
          const table = await loadBattlePassTable(season);
          if (table) {
            const boost = Math.max(0, Number(attributes.season_match_boost ?? 0) || 0);
            const boosted = Math.floor(earnedXp * (1 + boost / 100));

            let matchBonus = 0;
            const restedConfig: any = (table as any).restedXp;
            const multiplier = Number(restedConfig?.multiplier ?? 0) || 0;
            const restedHeld = Math.max(0, Number(attributes.rested_xp ?? 0) || 0);
            if (multiplier > 1 && restedHeld > 0) {
              const extraRate = multiplier - 1;
              matchBonus = Math.min(restedHeld, Math.floor(boosted * extraRate));
              if (matchBonus > 0) {
                attributes.rested_xp = restedHeld - matchBonus;
                setStatChange(changes, "rested_xp", attributes.rested_xp);
              }
            }

            const punch = punchMedals(athena, accolades, table, changes);
            medalXp = punch.xp;
            punches = punch.punches;
            punched = punch.punched;

            seasonXp = boosted + matchBonus + medalXp;
            const starsFromLevels = applySeasonXp(athena, seasonXp, table, changes);
            applyBattleStars(athena, starsFromLevels, table, changes);
            const reconciled = reconcileBattlePassRewards(athena, currency, table, season);
            changes.push(...reconciled.athenaChanges);
            currencyChanges.push(...reconciled.commonCoreChanges);

            // O reconcile grava as chaves de resgate; confere item por item e adiciona o que falta
            // (no 12.41 as chaves estavam la e o emote do tier 2 nao).
            const tierGrant = grantMissingTierRewards(athena, currency, table, season);
            changes.push(...tierGrant.athenaChanges);
            currencyChanges.push(...tierGrant.currencyChanges);
            for (const g of tierGrant.granted) {
              lootItems.push({
                itemType: g.templateId,
                itemGuid: g.itemId,
                quantity: g.quantity,
                itemProfile: "athena",
              });
            }
            if (tierGrant.granted.length > 0) {
              console.log(
                `[match][xp] tier rewards | account=${accountId} | count=${tierGrant.granted.length} | itens=${tierGrant.granted
                  .map((g) => g.templateId)
                  .join(",")}`
              );
            }
          } else {
            console.log(
              `[match][xp] sem tabela do passe | season=${season} | xp nao aplicado | account=${accountId}`
            );
          }
        }

        bumpRevision(athena);
        const savedAthena = await profiles.save(athena);
        if (!savedAthena) {
          console.log(`[match][xp] falha ao salvar athena | account=${accountId}`);
          continue;
        }
        if (currencyChanges.length > 0) {
          bumpRevision(currency);
          await profiles.save(currency);
        }

        // Confere o que ficou gravado: se nao bater com o calculado, outra escrita sobrescreveu.
        const reread = await profiles.load(accountId, "athena");
        console.log(
          `[match][xp] gravado | account=${accountId} | rvn=${rvnBefore}->${savedAthena.rvn} | ${describe(
            savedAthena
          )}${reread ? ` | releitura rvn=${reread.rvn} ${describe(reread)}` : " | releitura nula"}`
        );

        const after = athena.stats.attributes as Record<string, any>;
        const awards =
          accoladeXp !== null
            ? [
                { rewardSource: REWARD_SOURCE.MatchXP, xp: seasonXp - medalXp },
                { rewardSource: REWARD_SOURCE.Medals, xp: medalXp },
              ].filter(({ xp }) => xp > 0)
            : matchXpAwards(playlistId, {
                place: place ?? 1,
                kills: kills ?? 0,
                secondsAlive,
              });

        const rewards: Array<Record<string, unknown>> = awards.map(
          ({ rewardSource, xp }) => ({
            rewardSource,
            score: xp,
            seasonXp: xp,
            bookXp: 0,
          })
        );
        if (lootItems.length > 0) {
          // No Core-Backend os itens conquistados vao no grupo de FirstWin (8).
          rewards.unshift({
            rewardSource: REWARD_SOURCE.FirstWin,
            score: 0,
            seasonXp: 0,
            bookXp: 0,
            items: lootItems,
          });
          console.log(
            `[match][xp] reward group | account=${accountId} | ${JSON.stringify(lootItems)}`
          );
        }

        answered.push({
          accountId,
          levelsGained: Math.max(0, Number(after.level ?? 1) - beforeLevel),
          bookLevelsGained: Math.max(0, Number(after.book_level ?? 1) - beforeBookLevel),
          totalSeasonXpGained: seasonXp,
          totalBookXpGained: Math.max(0, Number(after.book_xp ?? 0) - beforeStars),
          prePenaltySeasonXpGained: seasonXp,
          xpMultipliers: [],
          rewards,
        });

        console.log(
          `[match][xp] account=${accountId} | playlist=${playlistId} | place=${place ?? "-"} | kills=${kills ?? "-"} | accoladeXp=${accoladeXp ?? 0} | accolades=${accolades.length} | punches=${punches} | medalXp=${medalXp} | seasonXp=${seasonXp} | quests=${questClaims} | changes=${changes.length} | currencyChanges=${currencyChanges.length} | rewardItems=${lootItems.length}${
            punched.length > 0 ? ` | punched=${punched.join(",")}` : ""
          }`
        );
      }

      return res.json({ results: answered });
    } catch (error) {
      console.log(`[match][xp] erro: ${(error as Error).message}`);
      return next(error);
    }
  }
);
