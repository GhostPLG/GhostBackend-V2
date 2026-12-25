import sys

path = "src/domain/profile/commands.ts"
src = open(path, encoding="utf-8").read()
changed = 0

# 1) updateDailyQuestProgress: aceita objetivo cujo atributo ainda nao existe (perfis antigos)
old1 = (
    "    !definition?.objectives.includes(objective) ||\n"
    "    !Object.prototype.hasOwnProperty.call(\n"
    "      quest.attributes,\n"
    "      progressAttribute\n"
    "    )\n"
    "  ) {\n"
    "    return null;\n"
    "  }\n"
    "\n"
    "  const currentProgress = quest.attributes[progressAttribute];"
)
new1 = (
    "    !definition?.objectives.includes(objective)\n"
    "  ) {\n"
    "    return null;\n"
    "  }\n"
    "\n"
    "  const currentProgress =\n"
    "    quest.attributes[progressAttribute] === undefined\n"
    "      ? 0\n"
    "      : quest.attributes[progressAttribute];"
)
if old1 in src:
    src = src.replace(old1, new1, 1)
    changed += 1

# 2) ensureDailyQuests: cria os atributos faltantes para as quests ativas
old2 = (
    "      if (!definition) continue;\n"
    "\n"
    "      const objectives = definition.objectives.map((objective) => ({"
)
new2 = (
    "      if (!definition) continue;\n"
    "\n"
    "      for (const objective of definition.objectives) {\n"
    "        const attr = `completion_${objective}`;\n"
    "        if (item.attributes[attr] === undefined) {\n"
    "          item.attributes[attr] = 0;\n"
    "          profileChanges.push({\n"
    "            changeType: \"itemAttrChanged\",\n"
    "            itemId,\n"
    "            attributeName: attr,\n"
    "            attributeValue: 0,\n"
    "          });\n"
    "        }\n"
    "      }\n"
    "\n"
    "      const objectives = definition.objectives.map((objective) => ({"
)
if old2 in src:
    src = src.replace(old2, new2, 1)
    changed += 1

if changed == 0:
    print("nenhuma substituicao encontrada")
    sys.exit(1)

open(path, "w", encoding="utf-8").write(src)
print("commands.ts atualizado (%d blocos)" % changed)
