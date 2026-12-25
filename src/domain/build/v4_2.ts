import type { BuildAdapter } from "./adapter";

/**
 * Fortnite 4.2 (Chapter 1 Season 4) — Release-4.2 CL-4072250 (UE 4.20).
 *
 * Valores conferidos nas referências:
 *  - build/CL: CoreV2 e Core-Backend (tabela de versões: 4.2 = Release-4.2 CL-4072250).
 *  - lobbyEvent: Core-Backend src/events/season4flags.js — "EventFlag.LobbySeason4"
 *    (Frontend_Lobby_Season4), válido para a faixa de builds que inclui a 4.2.
 *  - seasonBegin: 01/05/2018 (início da Season 4).
 */
export const v4Adapter: BuildAdapter = {
  build: 402,
  cl: "CL-4072250",
  season: 4,
  seasonBegin: "2018-05-01T00:00:00.000Z",
  seasonTemplateId: "AthenaSeason:athenaseason4",
  seasonStorefront: "BRSeason4",
  lobbyEvent: "EventFlag.LobbySeason4",
  backgroundStage: "Frontend_Lobby_Season4",
  supportsItemShop: true,
  // Ainda sem a tabela do Battle Pass da season 4 (offerIds, XP por nível,
  // recompensas). Desligado até os dados virem das referências.
  supportsBattlePass: false,
  // Sem as definições das daily quests da season 4 (Config/daily_quests_season4.json).
  supportsDailyQuests: false,
  supportsDailyQuestReroll: false,
  unifyRevisions: () => true,
  supportsLockerVariants: () => false,
  catalogTransform: (catalog) => catalog,
};
