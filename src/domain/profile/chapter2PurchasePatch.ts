import * as commandsModule from "./commands";
import { syncSeasonLevelWithTier } from "./seasonLevelSync";

/**
 * Chapter 2 (12.x): comprar tier (ou o Battle Bundle, que dá 25 tiers) grava
 * `book_level` no comando, mas o nível de season só era sincronizado depois, no
 * save do perfil — fora do array `athenaChanges` que o mcp devolve no
 * `multiUpdate`. Resultado: o banco ficava certo e o cliente continuava no
 * nível antigo (o delta não trazia `level`/`accountLevel`).
 *
 * Aqui o retorno de `purchaseCatalogOffer` é envolvido para acrescentar essas
 * mudanças ao próprio `athenaChanges`, antes de o handler montar a resposta.
 * Não altera a lógica de compra: só chama o original e completa o delta.
 */

type PurchaseFn = typeof commandsModule.purchaseCatalogOffer;

const mutableCommands = commandsModule as unknown as Record<string, unknown>;

if (mutableCommands.__chapter2PurchasePatched !== true) {
  mutableCommands.__chapter2PurchasePatched = true;
  const originalPurchase = commandsModule.purchaseCatalogOffer as PurchaseFn;

  mutableCommands.purchaseCatalogOffer = (
    ...args: Parameters<PurchaseFn>
  ): ReturnType<PurchaseFn> => {
    const result = originalPurchase(...args);
    if (!result.ok) return result;

    const [, , offer, , rewardTable] = args;
    if (!offer || offer.type === "item") return result;

    try {
      syncSeasonLevelWithTier(
        result.athenaProfile.stats.attributes,
        result.athenaChanges,
        rewardTable
      );
    } catch {
      // nunca derruba a compra por causa do sync de nível
    }
    return result;
  };
}

export {};
