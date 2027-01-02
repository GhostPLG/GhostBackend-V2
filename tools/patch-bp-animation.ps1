# tools/patch-bp-animation.ps1
#
# A animação de compra do passe de batalha é disparada pelo giftbox que a compra cria.
#
# Core-Backend (src/services/mcp/commands/PurchaseCatalogEntry.js):
#   // 3.0's purchase screen: a GiftBox:GB_BattlePass of what the purchase gave;
#   // from 5.0 the pass's own purchase is a GiftBox:GB_BattlePassPurchased, whose
#   // animation plays first (#326).
#
# No GhostBackend, purchaseCatalogOffer cria "Giftbox:GB_BattlePass" tanto na compra do passe quanto
# na compra de tiers. Só o de tiers é esse template; o do passe (offer.type === "battle_pass") tem
# que ser "Giftbox:GB_BattlePassPurchased" — é o que o cliente 12.41 procura para tocar a animação.
#
# Este script troca apenas o giftbox do ramo battle_pass (o que usa lootList: paidLoot).
#
# Uso, na raiz do GhostBackend-V2:
#   git pull
#   powershell -ExecutionPolicy Bypass -File tools\patch-bp-animation.ps1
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

if ($text -match 'Giftbox:GB_BattlePassPurchased') {
    Write-Host "o passe ja usa Giftbox:GB_BattlePassPurchased" -ForegroundColor Yellow
    exit 0
}

$src = $text
$evaluator = {
    param($m)
    $slice = $src.Substring($m.Index, [Math]::Min(500, $src.Length - $m.Index))
    if ($slice -match 'lootList:\s*paidLoot') {
        return 'Giftbox:GB_BattlePassPurchased'
    }
    return 'Giftbox:GB_BattlePass'
}

$new = [regex]::Replace($text, 'Giftbox:GB_BattlePass', $evaluator)

if ($new -notmatch 'Giftbox:GB_BattlePassPurchased') {
    Write-Host "nao achei o ramo battle_pass (lootList: paidLoot) -- abortando" -ForegroundColor Red
    exit 1
}

Set-Content -Path $f -Value $new -NoNewline -Encoding UTF8

Write-Host "patch aplicado em $rel" -ForegroundColor Green
Write-Host "npm run build, reinicie o backend e compre o passe de novo."
Write-Host "Esperado no log: [ch2][purchase] ... e o giftbox do passe com templateId Giftbox:GB_BattlePassPurchased."
