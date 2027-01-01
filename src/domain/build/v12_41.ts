import type { BuildAdapter } from "./adapter";

/**
 * Fortnite 12.41 (Chapter 2 Season 2) — Release-12.41 CL-12905909 (UE 4.25).
 *
 * Confirmado nas referências (Core-Backend):
 *  - src/builds/detect.js: "12.41 (++Fortnite+Release-12.41, CL-12905909, Update v12.41,
 *    21 April 2020)" e buildVersions[12905909] = "12.41".
 *  - src/builds/detect.js: "Chapter 2 Season 2 (Season 12, 'Top Secret') began with 12.00
 *    (++Fortnite+Release-12.00, CL-11556442, Update v12.00, 20 February 2020)".
 *  - src/events/season12.js: desde a 12.21 (CL-12353830) o cliente troca
 *    EventFlag.Season12 por EventFlag.LobbySeason12; a 12.41 usa o flag de lobby.
 *
 * Inferido pelo padrão da 7.40 e AINDA NÃO confirmado no gamedata/12905909:
 *  - seasonTemplateId ("AthenaSeason:athenaseason12")
 *  - seasonStorefront ("BRSeason12")
 *  - backgroundStage (ver BACKGROUND_STAGE abaixo)
 *  - supportsDailyQuestReroll e supportsLockerVariants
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
