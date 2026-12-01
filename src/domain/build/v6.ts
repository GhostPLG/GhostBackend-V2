import type { BuildAdapter } from "./adapter";

export const v6Adapter: BuildAdapter = {
  build: 631,
  cl: "CL-4068866",
  season: 6,
  seasonBegin: "2018-09-27T00:00:00.000Z",
  seasonTemplateId: "AthenaSeason:athenaseason6",
  seasonStorefront: "BRSeason6",
  lobbyEvent: "EventFlag.LobbyWinterDecor",
  backgroundStage: "fortnitemares",
  supportsItemShop: true,
  supportsBattlePass: true,
  supportsDailyQuests: true,
  supportsDailyQuestReroll: true,
  unifyRevisions: () => true,
  supportsLockerVariants: () => true,
  catalogTransform: (catalog) => catalog,
};