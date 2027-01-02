# tools/patch-quests-season12.ps1
#
# Corrige o isDailyQuestTemplate do src/domain/profile/commands.ts.
#
# O config da season 12 (Config/daily_quests_season12.json) usa templateId
# "Quest:quest_s12_daily_*" e objetivo "quest_s12_daily_*". O isDailyQuestTemplate so
# reconhecia os prefixos "quest:athenadaily" e "quest:athena_battlepass_", entao
# updateDailyQuestProgress retornava null e o UpdateQuests da GS nao avancava nada
# (o log [diag] mostrava statName=Quest_S12_Daily_Damage_Shotgun e nenhum [gs][quests]).
#
# Uso, na raiz do GhostBackend-V2:
#   powershell -ExecutionPolicy Bypass -File tools\patch-quests-season12.ps1
#   git diff
#   git commit -am "fix(quests): isDailyQuestTemplate aceita quest:quest_s"
#
# Para desfazer: git checkout -- src\domain\profile\commands.ts

$ErrorActionPreference = "Stop"

$rel = "src\domain\profile\commands.ts"
$f = Join-Path (Get-Location) $rel

if (-not (Test-Path $f)) {
    Write-Host "nao encontrei $rel -- rode na raiz do GhostBackend-V2" -ForegroundColor Red
    exit 1
}

$text = Get-Content -Raw $f

$old = "normalizedTemplateId.startsWith(BATTLE_PASS_DAILY_QUEST_PREFIX)"
$new = "normalizedTemplateId.startsWith(BATTLE_PASS_DAILY_QUEST_PREFIX) ||`r`n    normalizedTemplateId.startsWith(SEASON_DAILY_QUEST_PREFIX)"

if ($text.IndexOf($old) -lt 0) {
    Write-Host "nada a fazer: o trecho do isDailyQuestTemplate ja foi alterado (ou mudou)" -ForegroundColor Yellow
    exit 0
}

if ($text.IndexOf("SEASON_DAILY_QUEST_PREFIX") -lt 0) {
    $constAnchor = 'const BATTLE_PASS_DAILY_QUEST_PREFIX = "quest:athena_battlepass_";'
    $constNew = $constAnchor + "`r`n// Season 12 (12.41): as diarias do config vem como Quest:quest_s12_daily_*`nconst SEASON_DAILY_QUEST_PREFIX = `"quest:quest_s`";"
    if ($text.IndexOf($constAnchor) -lt 0) {
        Write-Host "nao achei a declaracao do BATTLE_PASS_DAILY_QUEST_PREFIX -- abortando" -ForegroundColor Red
        exit 1
    }
    $text = $text.Replace($constAnchor, $constNew)
}

$text = $text.Replace($old, $new)
Set-Content -Path $f -Value $text -NoNewline -Encoding UTF8

Write-Host "patch aplicado em $rel" -ForegroundColor Green
Write-Host "compile (npm run build), reinicie o backend e jogue uma partida."
Write-Host "No log deve aparecer: [gs][quests] account=... | advances=1 | changes=..."
