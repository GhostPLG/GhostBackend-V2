import type { ProfileChange } from "./Profile";
import type { BattlePassRewardTable } from "./commands";

/**
 * Chapter 2 (12.x, `xpOnlySeason: true`): não existe Battle Star — o tier do passe
 * É o nível de season. Comprar tier (ou o Battle Bundle, que concede 25 tiers) grava
 * `book_level` acima do nível, então o nível precisa subir junto.
 *
 * Chamado de dentro de purchaseCatalogOffer, DEPOIS do `book_level` ser definido e
 * ANTES do reconcile, para as mudanças entrarem no `athenaChanges` e chegarem ao
 * cliente na própria resposta da compra (o mcp devolve `result.athenaChanges` no
 * multiUpdate; mudanças feitas só no repositório não aparecem no delta).
 *
 * Só sobe o nível — nunca desce (nível de season pode passar de 100, o tier não).
 */
export const syncSeasonLevelWithTier = (
  attributes: Record<string, unknown>,
  changes: ProfileChange[],
  table?: BattlePassRewardTable
): void => {
  if (!table) return;
  const config = table as BattlePassRewardTable & {
    xpOnlySeason?: boolean;
    numSeasonLevels?: number;
  };
  if (config.xpOnlySeason !== true) return;

  const bookLevel = attributes.book_level;
  if (typeof bookLevel !== "number" || !Number.isSafeInteger(bookLevel)) return;

  const maxLevel =
    typeof config.numSeasonLevels === "number" &&
    Number.isSafeInteger(config.numSeasonLevels) &&
    config.numSeasonLevels > 0
      ? config.numSeasonLevels
      : 1000;
  const targetLevel = Math.min(bookLevel, maxLevel);

  const currentLevel = Number(attributes.level ?? 1);
  if (!Number.isSafeInteger(currentLevel) || targetLevel <= currentLevel) {
    return;
  }

  const currentAccountLevel = Number(attributes.accountLevel ?? currentLevel);
  const accountLevel = Number.isSafeInteger(currentAccountLevel)
    ? Math.max(currentAccountLevel, targetLevel)
    : targetLevel;

  attributes.level = targetLevel;
  attributes.xp = 0;
  attributes.accountLevel = accountLevel;

  const set = (name: string, value: unknown): void => {
    const existing = changes.find(
      (change) => change.changeType === "statModified" && change.name === name
    );
    if (existing) {
      existing.value = value;
      return;
    }
    changes.push({ changeType: "statModified", name, value });
  };
  set("level", targetLevel);
  set("xp", 0);
  set("accountLevel", accountLevel);
};
