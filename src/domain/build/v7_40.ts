import type { BuildAdapter } from "./adapter";

/**
 * Fortnite 7.40 (Chapter 1 Season 7) — Release-7.40 CL-5046157 (UE 4.22).
 *
 * Valores conferidos nas referências:
 *  - build/CL: CoreV2 e Core-Backend (tabela de versões: 7.40 = Release-7.40 CL-5046157).
 *  - lobbyEvent: Core-Backend src/events/events.js — "EventFlag.LobbySeason7".
 *  - backgroundStage: Frontend_Lobby_Winter_BR, o lobby de Battle Royale da Season 7.
 *  - seasonBegin: 06/12/2018 (início da Season 7).
 *  - Battle Pass: Config/battlepass_season7.json (offerIds e recompensas do
 *    LawinServer responses/Athena/BattlePass/Season7.json; curva de XP e
 *    battleStarsPerTier da AthenaSeason7).
 *  - Quests diárias: Config/daily_quests_season7.json (o bloco "Daily" do
 *    LawinServer é lido sem variação por season; os templateIds/objetivos são os
 *    mesmos das seasons anteriores).
 */
export const v7Adapter: BuildAdapter = {
  build: 740,
  cl: "CL-5046157",
  season: 7,
  seasonBegin: "2018-12-06T00:00:00.000Z",
  seasonTemplateId: "AthenaSeason:athenaseason7",
  seasonStorefront: "BRSeason7",
  lobbyEvent: "EventFlag.LobbySeason7",
  backgroundStage: "Frontend_Lobby_Winter_BR",
  supportsItemShop: true,
  supportsBattlePass: true,
  supportsDailyQuests: true,
  supportsDailyQuestReroll: true,
  unifyRevisions: () => true,
  supportsLockerVariants: () => false,
  catalogTransform: (catalog) => catalog,
};
