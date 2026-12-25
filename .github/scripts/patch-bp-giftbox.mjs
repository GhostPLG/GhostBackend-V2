import fs from "node:fs";

const filePath = "src/domain/profile/commands.ts";
let content = fs.readFileSync(filePath, "utf8");
const original = content;

// 1) o loot da compra do passe passa a ser o loot completo do reconcile
content = content.replace(
  /(paidLoopt = rewardResult\.paidLoopt;)(\r?\n\s*)lootResult = paidLoopt;/,
  "$1$2lootResult = rewardResult.lootResult;"
);

// 2) o gift box do passe usa o mesmo template da compra de tier
content = content.replace("Giftbox:GB_BattlePassPurchased", "Giftbox:GB_BattlePass");

// 3) o gift box do passe carrega o loot completo
content = content.replace(/lootList: paidLoopt,/, "lootList: lootResult,");

if (content === original) {
  console.error("nada alterado em commands.ts");
  process.exit(1);
}

fs.writeFileSync(filePath, content);
console.log("commands.ts atualizado: gift box e loot da compra do passe");
