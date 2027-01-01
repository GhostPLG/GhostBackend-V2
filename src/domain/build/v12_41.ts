import type { BuildAdapter } from "./adapter";

/**
 * Fortnite 12.41 (Chapter 2 Season 2) — Release-12.41 CL-12905909 (UE 4.25).
 *
 * Confirmado nas referências:
 *  - Core-Backend/src/builds/detect.js: buildVersions[12905909] = "12.41"; season 12
 *    começou em 12.00 (CL-11556442, 20/02/2020).
 *  - Core-Backend/src/events/season12.js: desde 12.21 (CL-12353830) o flag de lobby é
 *    EventFlag.LobbySeason12.
 *  - Core-Backend/gamedata/12905909/athena.json (objeto season): seasonNumber 12,
 *    storefront "BRSeason12", numBookLevels 100, numSeasonLevels 1000, xpOnlySeason true,
 *    battlePassOfferId "89DED540434B169187E1D6A5C2086AA2",
 *    battlePassLevelOfferId "350050574100C333CB9ACA8D1CEF9BF6".
 *
 * Ainda não confirmado no build:
 *  - seasonTemplateId ("AthenaSeason:athenaseason12") — padrão do AthenaSeason<N>.
 *  - backgroundStage — asset do lobby do próprio build 12.41.
 */

/**
 * ATENÇÃO: não confirmado. A 7.40 usa "Frontend_Lobby_Winter_BR". O asset de lobby da
 * 12.41 tem de sair do próprio build (mapa Frontend / FortPlayerControllerAthena).
 * Deixado vazio de propósito: melhor o cliente cair no fundo padrão do que apontar
 * para um asset de outra season e quebrar o lobby.
 */
const BACKGROUND_STAGE = "";

export const v12Adapter: BuildAdapter = {
  build: 1241,
  cl: "CL-12905909",
  season: 12,
  seasonBegin: "2020-02-20T00:00:00.000Z",
  seasonTemplateId: "AthenaSeason:athenaseason12",
  seasonStorefront: "BRSeason12",
  lobbyEvent: "EventFlag.LobbySeason12",
  backgroundStage: BACKGROUND_STAGE,
  supportsItemShop: true,
  supportsBattlePass: true,
  supportsDailyQuests: true,
  supportsDailyQuestReroll: true,
  // O adapter.ts registra que a divergência de revisão (fullProfileUpdate) muda a
  // partir da 12.20, então a 12.41 não unifica revisões como a 6.31.
  unifyRevisions: () => false,
  // Variantes de cosmético existem desde a 8.x.
  supportsLockerVariants: () => true,
  catalogTransform: (catalog) => catalog,
};
