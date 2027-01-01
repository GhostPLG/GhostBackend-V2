import { Request, Response, NextFunction } from "express";
import { ProfileModel } from "../../../infrastructure/persistence/schemas/profile";
import { getBattlePassRewardTable } from "../../../infrastructure/catalog/BattlePassRewards";

/**
 * Chapter 2 (12.x, `xpOnlySeason: true`): não existe Battle Star — o tier do passe
 * É o nível de season. Comprar tier grava `book_level` no comando, mas o nível só
 * era sincronizado depois, no save do perfil. O handler devolve
 * `result.athenaChanges` no `multiUpdate`, e esse array não tinha
 * `level`/`accountLevel`/`xp`: aqui eles entram na resposta.
 *
 * Também:
 *  - grava as chaves faltantes de `battle_pass_rewards_granted` dos tiers já
 *    superados (senão o reconcile re-concede o tier e o gift box repete itens);
 *  - normaliza o corpo do RemoveGiftBox: o cliente 12.41 manda `giftBoxItemIds`
 *    (array), e o comando só lê `giftBoxItemId` (string). Sem isso a caixa nunca
 *    é removida (rvn não sobe) e o jogo volta a mostrar a mesma caixa.
 */

const STAT = "statModified";
const REWARD_CLAIMS_ATTRIBUTE = "battle_pass_rewards_granted";

const hasStat = (changes: Array<Record<string, unknown>>, name: string): boolean =>
  changes.some((change) => change?.changeType === STAT && change?.name === name);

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

/**
 * O cliente 12.41 manda `{ giftBoxItemIds: ["id", ...] }` (e em versões antigas
 * `{ giftBoxItemId: "id" }`). O comando removeGiftBox só conhece a forma string,
 * então copiamos o primeiro id para `giftBoxItemId`. Quando vêm vários ids, os
 * demais são removidos aqui mesmo do perfil depois da resposta do handler.
 */
const normalizeRemoveGiftBoxBody = (req: Request): string[] => {
  const body = req.body;
  if (!isRecord(body)) return [];
  const ids = Array.isArray(body.giftBoxItemIds)
    ? body.giftBoxItemIds.filter(
        (id: unknown): id is string => typeof id === "string" && id.length > 0
      )
    : [];
  if (typeof body.giftBoxItemId !== "string" && ids.length > 0) {
    body.giftBoxItemId = ids[0];
  }
  return ids;
};

export const chapter2LevelDeltaMiddleware = (
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  const path = req.path.toLowerCase();

  if (path.includes("removegiftbox")) {
    try {
      normalizeRemoveGiftBoxBody(req);
    } catch {
      // nunca derruba a requisição
    }
    next();
    return;
  }

  if (!path.includes("/profile/") || !path.includes("purchasecatalogentry")) {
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
      if (!Array.isArray(changes)) {
        return originalJson(body);
      }

      const bookLevelChange = changes.find(
        (change) => change?.changeType === STAT && change?.name === "book_level"
      );
      const bookLevel = Number(bookLevelChange?.value);
      const claimsChange = changes.find(
        (change) => change?.changeType === STAT && change?.name === REWARD_CLAIMS_ATTRIBUTE
      );
      const lootItems = Array.isArray(body?.notifications?.[0]?.lootResult?.items)
        ? body.notifications[0].lootResult.items
        : [];
      const lootTemplates = lootItems
        .map((item: any) => String(item?.itemType ?? ""))
        .filter(Boolean);

      console.log(
        `[ch2][purchase] offer=${req.body?.offerId ?? ""} | book_level=${bookLevelChange?.value ?? "-"}` +
          ` | claimsInDelta=${Array.isArray(claimsChange?.value) ? claimsChange.value.length : 0}` +
          ` | loot=${lootTemplates.join(",") || "-"}`
      );

      const accountId = String(req.params?.accountId ?? "");
      const applyLevelAndClaims = (): void => {
        ProfileModel.findOne({ accountId, profileId: "athena" })
          .lean()
          .then((doc) => {
            const data = isRecord(doc?.data) ? (doc!.data as any) : null;
            const attributes = data?.stats?.attributes;
            if (!isRecord(attributes)) {
              if (Number.isSafeInteger(bookLevel) && bookLevel >= 1) {
                pushStat(changes, "level", bookLevel);
                pushStat(changes, "xp", 0);
                pushStat(changes, "accountLevel", bookLevel);
              }
              return originalJson(body);
            }

            if (!hasStat(changes, "level")) {
              const level = Number(attributes.level);
              const accountLevel = Number(attributes.accountLevel);
              const xp = Number(attributes.xp ?? 0);
              if (Number.isSafeInteger(level) && level >= 1) {
                pushStat(changes, "level", level);
                pushStat(changes, "xp", Number.isSafeInteger(xp) && xp >= 0 ? xp : 0);
                pushStat(
                  changes,
                  "accountLevel",
                  Number.isSafeInteger(accountLevel) ? accountLevel : level
                );
              } else if (Number.isSafeInteger(bookLevel) && bookLevel >= 1) {
                pushStat(changes, "level", bookLevel);
                pushStat(changes, "xp", 0);
                pushStat(changes, "accountLevel", bookLevel);
              }
            }

            try {
              const season = Number(attributes.season_num);
              const tier = Number(attributes.book_level);
              if (
                Number.isSafeInteger(season) &&
                season >= 1 &&
                Number.isSafeInteger(tier) &&
                tier > 1
              ) {
                const table = getBattlePassRewardTable(season) as ReturnType<
                  typeof getBattlePassRewardTable
                > & { xpOnlySeason?: boolean };
                if (table.xpOnlySeason === true) {
                  const raw = attributes[REWARD_CLAIMS_ATTRIBUTE];
                  const claims: string[] = Array.isArray(raw)
                    ? raw.filter(
                        (claim): claim is string => typeof claim === "string"
                      )
                    : [];
                  const claimed = new Set(claims);
                  const tracks: Array<"free" | "paid"> = ["free"];
                  if (attributes.book_purchased === true) tracks.push("paid");
                  let added = 0;
                  for (const track of tracks) {
                    for (let level = 1; level < tier; level += 1) {
                      const key = `${season}:${track}:${level}`;
                      if (claimed.has(key)) continue;
                      claims.push(key);
                      claimed.add(key);
                      added += 1;
                    }
                  }
                  if (added > 0) {
                    attributes[REWARD_CLAIMS_ATTRIBUTE] = claims;
                    pushStat(changes, REWARD_CLAIMS_ATTRIBUTE, claims);
                    ProfileModel.findOneAndUpdate(
                      { accountId, profileId: "athena" },
                      { $set: { data } }
                    ).lean().catch(() => undefined);
                    console.log(
                      `[ch2][claims] ${added} chave(s) adicionadas | account=${accountId} | tier=${tier} | total=${claims.length}`
                    );
                  }
                }
              }
            } catch {
              // nunca derruba a resposta
            }

            originalJson(body);
          })
          .catch(() => {
            if (Number.isSafeInteger(bookLevel) && bookLevel >= 1) {
              pushStat(changes, "level", bookLevel);
              pushStat(changes, "xp", 0);
              pushStat(changes, "accountLevel", bookLevel);
            }
            originalJson(body);
          });
      };

      applyLevelAndClaims();
    } catch {
      return originalJson(body);
    }
    return res;
  };

  next();
};
