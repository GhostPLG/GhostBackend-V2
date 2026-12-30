import type { BuildAdapter } from "./adapter";

/**
 * Fortnite 7.40 (Chapter 1 Season 7) — Release-7.40 CL-5046157 (UE 4.22).
 *
 * Valores conferidos nas referências:
 *  - build/CL: CoreV2 e Core-Backend (tabela de versões: 7.40 = Release-7.40 CL-5046157).
 *  - lobbyEvent: Core-Backend src/events/events.js — "EventFlag.LobbySeason7"
 *    (LobbyBG_Season7, LobbyBackgroundTakeoverEvent de prioridade 3).
 *  - backgroundStage: Frontend_Lobby_Winter_BR (Maps/UI/Frontend_Lobby_Winter_BR),
 *    o lobby de Battle Royale da Season 7 (Core-Backend src/events/events.js).
 *  - seasonBegin: 06/12/2018 (início da Season 7).
 *
 * Battle Pass e quests diárias ficam DESLIGADOS até existirem os dados reais da S7
 * (Config/battlepass_season7.json e Config/daily_quests_season7.json); sem eles
 * getBattlePassRewardTable/getDailyQuests lançam erro e derrubam o QueryProfile.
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
  supportsBattlePass: false,
  supportsDailyQuests: false,
  supportsDailyQuestReroll: false,
  unifyRevisions: () => true,
  supportsLockerVariants: () => false,
  catalogTransform: (catalog) => catalog,
};
