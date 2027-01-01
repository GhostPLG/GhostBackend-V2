import { Request, Response, NextFunction } from "express";

/**
 * Força o bloco `bots` da resposta do warmup do matchmaking.
 *
 * A GS (CoreAthenaBotManager) lê `{count, level, health, shield, quests, fights,
 * teams, noFill}` dessa resposta; `count > 0` liga "Force player AIs". O
 * matchmaking.ts guarda o valor no import (BOT_COUNT = env ?? 100), então o
 * env mexido depois não adianta. Aqui o count é recalculado a cada requisição
 * a partir de CORE_BOT_COUNT (0 quando ausente) e o valor original vai para o log.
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
      const count = Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 0;
      if (body && typeof body === "object") {
        const before = body?.bots?.count ?? null;
        if (body.bots && typeof body.bots === "object") {
          body.bots.count = count;
          if (count === 0) body.botsMode = null;
        } else if (count === 0) {
          body.bots = null;
          body.botsMode = null;
        }
        console.log(
          `[mm][bots] warmup | count ${before} -> ${count} | CORE_BOT_COUNT=${process.env.CORE_BOT_COUNT ?? "(unset)"}`
        );
      }
    } catch {
      // nunca derruba a resposta
    }
    return originalJson(body);
  };
  next();
};
