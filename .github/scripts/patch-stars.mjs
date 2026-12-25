import fs from "node:fs";

const filePath = "src/domain/profile/commands.ts";
const before = fs.readFileSync(filePath, "utf8");

const pattern =
  /const levelsGained = level - currentLevel;[\s\S]*?return levelsGained \+ fifthLevelsGained \* 4;/;

if (!pattern.test(before)) {
  console.error("Padrao de estrelas nao encontrado; nada alterado.");
  process.exit(1);
}

const replacement = `const levelsGained = level - currentLevel;
  const fifthLevelsGained =
    Math.floor((level + 5) / 10) - Math.floor((currentLevel + 5) / 10);
  const tenthLevelsGained =
    Math.floor(level / 10) - Math.floor(currentLevel / 10);
  return levelsGained * 2 + fifthLevelsGained * 3 + tenthLevelsGained * 8;`;

const after = before.replace(pattern, replacement);

if (after === before) {
  console.error("Nenhuma alteracao aplicada.");
  process.exit(1);
}

fs.writeFileSync(filePath, after);
console.log("commands.ts atualizado com a nova regra de estrelas.");
