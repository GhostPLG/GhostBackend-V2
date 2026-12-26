import sys

changed = 0

# 1) commands.ts: desativa a concessao da missao extra do battle pass
p = "src/domain/profile/commands.ts"
src = open(p, encoding="utf-8").read()
old = (
    "  const ownsBattlePass =\n"
    "    attributes.book_purchased === true &&\n"
    "    battlePassDailyQuestDefinitions.length > 0;"
)
new = "  // missoes extras do battle pass nao sao mais concedidas\n  const ownsBattlePass = false;"
if old in src:
    src = src.replace(old, new, 1)
    open(p, "w", encoding="utf-8").write(src)
    changed += 1
else:
    print("WARN: ownsBattlePass nao encontrado")

# 2) mcp.ts: questClaim usa o campo loot (o cliente le loot, nao lootResult)
p2 = "src/transport/http/routes/mcp.ts"
src2 = open(p2, encoding="utf-8").read()
if "lootResult: { items: result.lootItems }" in src2:
    src2 = src2.replace(
        "lootResult: { items: result.lootItems }",
        "loot: { items: result.lootItems }",
    )
    changed += 1
if "lootResult: { items: [] }" in src2:
    src2 = src2.replace("lootResult: { items: [] }", "loot: { items: [] }")
    changed += 1
open(p2, "w", encoding="utf-8").write(src2)

if changed == 0:
    print("nada alterado")
    sys.exit(1)
print("patches aplicados:", changed)
