import { Router, Request, Response, NextFunction } from "express";
import { ProfileRepository } from "../../../infrastructure/persistence/ProfileRepository";
import { seedProfile } from "../../../infrastructure/catalog/fortnite";
import { Profile, ProfileChange, bumpRevision } from "../../../domain/profile/Profile";
import { resolveAdapter } from "../../../domain/build/adapter";
import {
  reconcileBattlePassRewards,
  updateDailyQuestsFromMatchResult,
  type BattlePassRewardTable,
} from "../../../domain/profile/commands";

/**
 * Relatório de fim de partida da GS (CoreV2): POST /fortnite/api/game/v2/battleroyale/recordresults.
 *
 * O que a GS manda (FortGameModeAthena.cpp, MatchResultsUrl):
 *   { playlistId, results: [{ accountId, place, kills, botKills, secondsAlive,
 *       playersOutlived?, side, accoladeXp?, accolades?: [{ templateId, count, medal }] }],
 *     countWins, matchId }
 * E, desde o Chapter 2 (11.00), também um relatório só de XP (xpOnly: true), com accoladeXp e
 * accolades: é o XP que a partida deu e as medalhas (acoladas) que o jogador ganhou — o que
 * aparece como Match XP e Medals na tela de fim de partida.
 *
 * O que o Core-Backend faz com isso (services/fortnite/battleroyale.js): o virtual XP do
 * resultado (accoladeXp) substitui a fórmula de colocação/kills/tempo; as medalhas furam o
 * cartão de diárias (punchMedals) e o XP delas soma; o total vira XP de temporada
 * (addSeasonXp) e, depois, reconcentra as recompensas do passe (reconcileBattlePassRewards); a
 * resposta volta em FAthenaRewardResult para a tela de fim de partida preencher.
 *
 * O GhostBackend tinha só as rotas do GhostGS/Erbium (internal/gs/...) e a de diarias: nao havia
 * aplicacao de XP de temporada nem leitura de accoladeXp/accolades. Esta rota cobre o caso com
 * XP/medalhas; quando o report nao traz nenhum dos dois, ela passa adiante (next()) e o
 * gameServerRouter existente trata o resultado como antes.
 */
export const matchRewardsRouter = Router();
const profiles = new ProfileRepository();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isAccountId = (value: string): boolean => /^[0-9a-f]{32}$/i.test(value);

const setStatChange = (changes: ProfileChange[], name: string, value: unknown): void => {
  const existing = changes.find((c) => c.changeType === "statModified" && c.name === name);
  if (existing) {
    existing.value = value;
    return;
  }
  changes.push({ changeType: "statModified", name, value });
};

// Tabela do passe por temporada. O loader existe em infrastructure/catalog/BattlePassRewards.ts,
// mas o export muda de nome entre versoes do fork; procuramos pelos nomes usuais e logamos qual
// foi usado (appears once, entao o log diz se resolveu).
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

// Curva de XP de temporada (o mesmo que grantSeasonXpToProfile do commands.ts): sobe de nivel ate
// a tabela da temporada, carrega accountLevel junto e devolve quantas estrelas do passe os
// niveis ganhos dao (2 por nivel, +3 a cada 5, +8 a cada 10).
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

// Estrelas do passe (battleStarsPerTier, book_level, book_xp).
const applyBattleStars = (profile: Profile, stars: number, table: BattlePassRewardTable, changes: ProfileChange[]): void => {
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

const count = (value: unknown, max: number): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max ? value : null;

const loadOrSeed = async (accountId: string, profileId: "athena" | "common_core", season: number): Promise<Profile> => {
  const loaded = await profiles.load(accountId, profileId);
  if (loaded && loaded.rvn !== 0) return loaded;
  const seeded = seedProfile(accountId, profileId, season);
  return (await profiles.save({ ...seeded, rvn: 1, commandRevision: 1 })) ?? seeded;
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
        // Sem XP/medalhas no relatorio: deixa o gameServerRouter cuidar (diarias por resultado).
        return next();
      }

      const adapter = resolveAdapter(undefined);
      const playlistId = count(body.playlistId, 100000) ?? 0;
      const matchId = typeof body.matchId === "string" && /^[a-z0-9_-]{1,128}$/i.test(body.matchId) ? body.matchId : undefined;
      const answered: Array<Record<string, unknown>> = [];

      for (const raw of results) {
        const accountId = typeof raw.accountId === "string" && isAccountId(raw.accountId) ? raw.accountId.toLowerCase() : "";
        if (!accountId) continue;

        const place = count(raw.place, 1000);
        const kills = count(raw.kills, 1000);
        const secondsAlive = count(raw.secondsAlive, 24 * 60 * 60) ?? 0;
        const accoladeXp = count(raw.accoladeXp, 10_000_000);
        const accolades = Array.isArray(raw.accolades) ? raw.accolades.filter(isRecord) : [];

        let athena = await loadOrSeed(accountId, "athena", adapter.season);
        const currency = await loadOrSeed(accountId, "common_core", adapter.season);
        const season = Number(athena.stats.attributes?.season_num ?? adapter.season) || adapter.season;

        const beforeLevel = Number(athena.stats.attributes?.level ?? 1);
        const beforeBookLevel = Number(athena.stats.attributes?.book_level ?? 1);
        const beforeStars = Number(athena.stats.attributes?.book_xp ?? 0);
        const changes: ProfileChange[] = [];

        // 1) Diarias que contam por resultado de partida (place/kills).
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
        }

        // 2) XP da partida (accoladeXp) e XP das medalhas no XP de temporada, depois as estrelas
        //    do passe e as recompensas de tier.
        let seasonXp = 0;
        if (accoladeXp !== null && accoladeXp > 0) {
          const table = await loadBattlePassTable(season);
          if (table) {
            seasonXp += accoladeXp;
            const starsFromLevels = applySeasonXp(athena, accoladeXp, table, changes);
            applyBattleStars(athena, starsFromLevels, table, changes);
            const reconciled = reconcileBattlePassRewards(athena, currency, table, season);
            athena = reconciled.changedProfile;
            changes.push(...reconciled.athenaChanges);
          } else {
            console.log(`[match][xp] sem tabela do passe | season=${season} | accoladeXp nao aplicado | account=${accountId}`);
          }
        }

        bumpRevision(athena);
        await profiles.saveIfRevision(athena, (await profiles.load(accountId, "athena")).rvn);

        const after = athena.stats.attributes as Record<string, any>;
        answered.push({
          accountId,
          levelsGained: Math.max(0, Number(after.level ?? 1) - beforeLevel),
          bookLevelsGained: Math.max(0, Number(after.book_level ?? 1) - beforeBookLevel),
          totalSeasonXpGained: seasonXp,
          totalBookXpGained: Math.max(0, Number(after.book_xp ?? 0) - beforeStars),
          prePenaltySeasonXpGained: seasonXp,
          xpMultipliers: [],
          rewards: [],
        });

        console.log(
          `[match][xp] account=${accountId} | playlist=${playlistId} | place=${place ?? "-"} | kills=${kills ?? "-"} | accoladeXp=${accoladeXp ?? 0} | accolades=${accolades.length} | seasonXp=${seasonXp} | changes=${changes.length}`
        );
      }

      return res.json({ results: answered });
    } catch (error) {
      console.log(`[match][xp] erro: ${(error as Error).message}`);
      return next(error);
    }
  }
);
