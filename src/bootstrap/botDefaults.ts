// Defaults dos bots do matchmaking (warmup do /fortnite/api/game/v2/matchmakingservice/warmup).
//
// O matchmaking.ts lê process.env.CORE_BOT_* (CORE_BOT_COUNT ?? 100, CORE_BOT_FIGHTS ?? 90)
// no momento do import. Este módulo precisa ser avaliado ANTES dele, por isso é
// importado no server.ts depois do env (que carrega o .env) e antes das rotas.
//
// Com 100 bots, cada BehaviorTree deles falhava em NavData (navegação não cookada) e
// custava ~42–53 ms por tick no servidor (LIGHTWEIGHT_TIME_GUARD no log da GS), o que
// travava o tick e subia o ping para ~170ms. O default vai a 0 e pode ser sobrescrito
// pelo .env (CORE_BOT_COUNT=20, etc.) ou pelo ambiente do processo.

if (process.env.CORE_BOT_COUNT === undefined) {
  process.env.CORE_BOT_COUNT = "0";
}

if (process.env.CORE_BOT_FIGHTS === undefined) {
  process.env.CORE_BOT_FIGHTS = "90";
}

export {};
