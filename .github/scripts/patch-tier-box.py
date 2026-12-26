import sys

path = "src/domain/profile/commands.ts"
src = open(path, encoding="utf-8").read()

anchor = "  lootItems.push(...tierRewards.lootResult);"
if anchor not in src:
    print("ancora nao encontrada")
    sys.exit(1)
if "Giftbox:GB_BattlePass" in src and "giftBoxId" in src:
    print("ja aplicado")
    sys.exit(0)

block = anchor + '''
  if (tierRewards.lootResult.length > 0) {
    const giftBoxId = uuid().replace(/-/g, "");
    const giftBox = {
      templateId: "Giftbox:GB_BattlePass",
      attributes: {
        max_level_bonus: 0,
        fromAccountId: "",
        lootList: tierRewards.lootResult,
        giftedOn: new Date().toISOString(),
        params: {},
      },
      quantity: 1,
    };
    updatedCurrencyProfile.items[giftBoxId] = giftBox;
    currencyProfileChanges.push({
      changeType: "itemAdded",
      itemId: giftBoxId,
      item: giftBox,
    });
  }'''

src = src.replace(anchor, block, 1)
open(path, "w", encoding="utf-8").write(src)
print("commands.ts atualizado com gift box no resgate")
