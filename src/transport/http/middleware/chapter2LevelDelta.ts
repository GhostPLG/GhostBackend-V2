import { Request, Response, NextFunction } from "express";
import { ProfileModel } from "../../../infrastructure/persistence/schemas/profile";

/**
 * Chapter 2 (12.x, `xpOnlySeason: true`): não existe Battle Star — o tier do passe
 * É o nível de season. Comprar tier (ou o Battle Bundle, que dá 25 tiers) grava
 * `book_level` no comando, mas o nível só era sincronizado depois, no save do
 * perfil (ProfileRepository.finalizeChapter2Profile). O banco ficava certo e o
 * cliente não: o handler devolve `result.athenaChanges` no `multiUpdate`, e esse
 * array não tinha `level`/`accountLevel`/`xp`.
 *
 * Este middleware corrige a RESPOSTA do PurchaseCatalogEntry: quando o multiUpdate
 * do athena já traz `book_level` novo mas não traz `level`, acrescenta as três
 * mudanças com os valores que ficaram gravados no perfil. Mesmo padrão do
 * battlePassXpLootMiddleware (intercepta res.json, nunca derruba a resposta).
 */

const STAT = "statModified";

const hasStat = (changes: Array<Record<string, unknown>>, name: string): boolean =>
  changes.some(
    (change) => change?.changeType === STAT && change?.name === name
  );

const pushStat = (
  changes: Array<Record<string, unknown>>,
  name: string,
  value: unknown
): void => {
  if (hasStat(changes, name)) return;
  changes.push({ changeType: STAT, name, value });
};

const isRecord = (value: unknown): value is Record<string, any> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const chapter2LevelDeltaMiddleware = (
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  if (!req.path.includes("/profile/") || !req.path.includes("PurchaseCatalogEntry")) {
    next();
    return;
  }

  const originalJson = res.json.bind(res);
  let handled = false;

  res.json = (body: any) => {
    if (handled) return originalJson(body);
    handled = true;

    try {
      const multiUpdate = Array.isArray(body?.multiUpdate) ? body.multiUpdate : null;
      const athena = multiUpdate?.find((entry: any) => entry?.profileId === "athena");
      const changes: Array<Record<string, unknown>> | undefined = athena?.profileChanges;
      if (!Array.isArray(changes) || hasStat(changes, "level")) {
        return originalJson(body);
      }

      const bookLevelChange = changes.find(
        (change) => change?.changeType === STAT && change?.name === "book_level"
      );
      const bookLevel = Number(bookLevelChange?.value);
      if (!Number.isSafeInteger(bookLevel) || bookLevel < 1) {
        return originalJson(body);
      }

      const accountId = String(req.params?.accountId ?? "");
      const finish = (level: number, accountLevel: number, xp: number): void => {
        pushStat(changes, "level", level);
        pushStat(changes, "xp", xp);
        pushStat(changes, "accountLevel", accountLevel);
        originalJson(body);
      };

      // O perfil já foi gravado com o nível sincronizado; lê os valores reais.
      ProfileModel.findOne({ accountId, profileId: "athena" })
        .lean()
        .then((doc) => {
          const attributes = isRecord(doc?.data)
            ? (doc!.data as any)?.stats?.attributes
            : undefined;
          const level = Number(attributes?.level);
          const accountLevel = Number(attributes?.accountLevel);
          const xp = Number(attributes?.xp ?? 0);
          if (Number.isSafeInteger(level) && level >= 1) {
            finish(
              level,
              Number.isSafeInteger(accountLevel) ? accountLevel : level,
              Number.isSafeInteger(xp) && xp >= 0 ? xp : 0
            );
            return;
          }
          finish(bookLevel, bookLevel, 0);
        })
        .catch(() => {
          // sem leitura do banco, o tier já é o nível (o save é síncrono antes da resposta)
          finish(bookLevel, bookLevel, 0);
        });
    } catch {
      return originalJson(body);
    }
    return res;
  };

  next();
};
