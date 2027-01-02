# tools/patch-punchcard.ps1
#
# O punch card diario (MedalsPunchCard:dailypunchcard) estava sendo criado so no recordresults, depois
# da partida. O HUD de medalhas do cliente coloca as medalhas num item que ja existe quando a
# partida comeca; sem ele, as medalhas nao aparecem na tela (o backend grava os furos, mas a tela
# fica vazia). Alem disso a lista de furos nunca zerava por dia.
#
# Este script adiciona no ensureDailyQuests (chamado pelo ClientQuestLogin, no lobby) a criacao do
# punch card quando falta e o reset diario de medal_punch_list (atributo punch_card_day).
#
# Uso, na raiz do GhostBackend-V2:
#   git pull
#   powershell -ExecutionPolicy Bypass -File tools\patch-punchcard.ps1
#   git diff
#   npm run build

$ErrorActionPreference = "Stop"

$rel = "src\domain\profile\commands.ts"
$f = Join-Path (Get-Location) $rel

if (-not (Test-Path $f)) {
    Write-Host "nao encontrei $rel -- rode na raiz do GhostBackend-V2" -ForegroundColor Red
    exit 1
}

$text = Get-Content -Raw $f

if ($text.IndexOf("medalspunchcard:dailypunchcard") -ge 0) {
    Write-Host "ensureDailyQuests ja cria o punch card" -ForegroundColor Yellow
    exit 0
}

$anchor = "  for (const [itemId, item] of dailyQuestItems) {"
if ($text.IndexOf($anchor) -lt 0) {
    Write-Host "nao achei o laco dailyQuestItems no ensureDailyQuests" -ForegroundColor Red
    exit 1
}

$insert = @'
  // Punch card diario: precisa existir antes da partida (o HUD de medalhas do cliente coloca as
  // medalhas nesse item). Se o perfil nao tem, cria; e a lista de furos zera quando o dia muda.
  {
    const punchTemplate = "medalspunchcard:dailypunchcard";
    let punchId = Object.keys(updated.items).find(
      (id) => updated.items[id]?.templateId?.toLowerCase() === punchTemplate
    );
    if (!punchId) {
      punchId = uuid().replace(/-/g, "");
      const card = {
        templateId: "MedalsPunchCard:dailypunchcard",
        attributes: {
          medal_punch_list: Array(10).fill(""),
          punch_card_day: today,
          level: 1,
          item_seen: true,
          xp: 0,
          favorite: false,
        },
        quantity: 1,
      };
      updated.items[punchId] = card;
      profileChanges.push({ changeType: "itemAdded", itemId: punchId, item: card });
    } else {
      const card = updated.items[punchId];
      if (card.attributes.punch_card_day !== today) {
        card.attributes.medal_punch_list = Array(10).fill("");
        card.attributes.punch_card_day = today;
        profileChanges.push({
          changeType: "itemAttrChanged",
          itemId: punchId,
          attributeName: "medal_punch_list",
          attributeValue: card.attributes.medal_punch_list,
        });
        profileChanges.push({
          changeType: "itemAttrChanged",
          itemId: punchId,
          attributeName: "punch_card_day",
          attributeValue: today,
        });
      }
    }
  }

'@

$text = $text.Replace($anchor, $insert + $anchor)
Set-Content -Path $f -Value $text -NoNewline -Encoding UTF8

Write-Host "patch aplicado em $rel" -ForegroundColor Green
Write-Host "npm run build e reinicie. O punch card deve aparecer no primeiro ClientQuestLogin do lobby."
