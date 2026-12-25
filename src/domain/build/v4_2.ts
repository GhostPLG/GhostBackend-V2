import type { BuildAdapter } from "./adapter";

/**
 * Fortnite 4.2 (Chapter 1 Season 4) — Release-4.2 CL-4072250 (UE 4.20).
 *
 * Valores conferidos nas referências:
 *  - build/CL: CoreV2 e Core-Backend (tabela de versões: 4.2 = Release-4.2 CL-4072250).
 *  - lobbyEvent: Core-Backend src/events/season4flags.js — "EventFlag.LobbySeason4"
 *    (Frontend_Lobby_Season4), válido para a faixa de builds que inclui a 4.2.
 *  - seasonBegin: 01/05/2018 (início da Season 4); fim 12/07/2018.
 *  - Battle Pass: LawinServer responses/Athena/BattlePass/Season4.json
 *    (offerIds, paidRewards e freeRewards) + Config/battlepass_season4.json.
 *  - Quests diárias: LawinServer responses/Athena/quests.json, bloco "Daily"
 *    (lido sem variação por season) + Config/daily_quests_season4.json.
 *  - Reroll diário: LawinServer src/profile/operations/FortRerollDailyQuest.js e
 *    Core-Backend src/profiles/dailies.js (1 reroll por dia, sem restrição de build).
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
  supportsBattlePass: true,
  supportsDailyQuests: true,
  supportsDailyQuestReroll: true,
  unifyRevisions: () => true,
  supportsLockerVariants: () => false,
  catalogTransform: (catalog) => catalog,
};
