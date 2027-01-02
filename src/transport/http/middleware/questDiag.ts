import { Request, Response, NextFunction } from "express";

/**
 * Diagnóstico temporário: mostra o que a GS manda nas rotas de progresso de quest.
 *
 * O log `[gs][quests]` do handler só aparece quando há advance válido; para saber se o corpo
 * chega vazio (ou com outro nome de campo), esta linha loga sempre o formato recebido.
 */
const summarizeAdvance = (value: unknown): string => {
  if (!Array.isArray(value)) return "none";
  if (value.length === 0) return "empty";
  return `${value.length} primeiro=${JSON.stringify(value[0])}`;
};

export const questDiagMiddleware = (req: Request, _res: Response, next: NextFunction): void => {
  if (req.method === "POST") {
    const path = req.path;
    if (path.endsWith("/UpdateQuests") || path.endsWith("/UpdateQuestClientObjectives")) {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const route = path.slice(path.lastIndexOf("/") + 1);
      console.log(
        `[diag] ${route} | profileId=${String(req.query.profileId ?? "-")} | keys=${Object.keys(body).join(",")} | advance=${summarizeAdvance(body.advance)}`
      );
    }
  }
  next();
};
