import type { BuildAdapter } from "./adapter";

export const v1Adapter: BuildAdapter = {
  build: 111,
  cl: "CL-3807424",
  season: 2,
  seasonBegin: "2017-12-14T00:00:00.000Z",
  seasonTemplateId: "AthenaSeason:athenaseason2",
  seasonStorefront: "BRSeason2",
  lobbyEvent: "EventFlag.LobbyWinterDecor",
  backgroundStage: "LobbyWinterDecor",
  supportsItemShop: true,
  supportsBattlePass: true,
  supportsDailyQuests: true,
  supportsDailyQuestReroll: false,
  unifyRevisions: () => true,
  supportsLockerVariants: () => false,
  catalogTransform: (catalog) => catalog,
};
