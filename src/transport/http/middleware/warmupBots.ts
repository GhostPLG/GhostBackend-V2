import { Request, Response, NextFunction } from "express";

/**
 * Força o bloco `bots` da resposta do warmup do matchmaking.
 *
 * No CoreV2 (FCoreAthenaBotManager) o bloco `bots` do warmup é o que liga
 * "Force player AIs": `{count, level, health, shield, quests, fights, teams,
 * noFill}`, ou **null** quando está desligado (comentário de
 * FCoreAthenaBotSettings: "or null when 'Force player AIs' and 'Fill players'
 * teams with bots' are off"). O matchmaking.ts guarda o valor no import
 * (BOT_COUNT = env ?? 100), então o env mexido depois não adianta — aqui o
 * bloco é reescrito a cada resposta.
 */

export const warmupBotsMiddleware = (
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  if (!req.path.toLowerCase().includes("matchmakingservice/warmup")) {
    next();
    return;
  }

  const originalJson = res.json.bind(res);
  res.json = (body: any) => {
    try {
      const configured = Number(process.env.CORE_BOT_COUNT ?? 0);
      const count =
        Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 0;
      if (body && typeof body === "object") {
        const before = body?.bots ?? null;
        if (count === 0) {
          // null é a forma que o CoreV2 lê como desligado; um objeto com count 0
          // ainda é "há bots" para quem testa só a presença do bloco.
          body.bots = null;
          body.botsMode = null;
        } else if (body.bots && typeof body.bots === "object") {
          body.bots.count = count;
        } else {
          body.bots = { count, level: 8, health: 100, shield: 0, quests: true, fights: 90, teams: false, noFill: [] };
        }
        console.log(
          `[mm][bots] warmup | antes=${JSON.stringify(before)} | depois=${JSON.stringify(body.bots)} | CORE_BOT_COUNT=${process.env.CORE_BOT_COUNT ?? "(unset)"}`
        );
      }
    } catch {
      // nunca derruba a resposta
    }
    return originalJson(body);
  };
  next();
};
