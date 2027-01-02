# tools/patch-quests-elim.ps1
#
# A daily generica de eliminacao da season 12 (Quest:quest_s12_daily_elim, objetivo
# "quest_s12_daily_elim", alvo 5) nao e enviada no dedicated_server/UpdateQuests: a GS so manda o
# que nao e contado por resultado de partida (o FortQuestManager.cpp:1823 diz que colocacao e
# kills sao contados pelo backend no battleroyale/recordresults).
#
# No commands.ts, o getProgressDelta do updateDailyQuestsFromMatchResult so mapeia os nomes
# antigos (athena_daily_kill_players_v2 etc.); "quest_s12_daily_elim" cai no default (0) e a
# missao nunca anda ao sair da partida.
#
# Este script:
#  1. mapeia "quest_s12_daily_elim" -> result.kills no getProgressDelta;
#  2. add "quest_s12_daily_elim" ao set matchResultObjectives (para o advanceDailyQuestObjectives
#     pular se a GS algum dia mandar).
#
# Uso, na raiz do GhostBackend-V2:
#   git pull
#   powershell -ExecutionPolicy Bypass -File tools\patch-quests-elim.ps1
#   git diff
#   npm run build
#
# Para desfazer: git checkout -- src\domain\profile\commands.ts

$ErrorActionPreference = "Stop"

$rel = "src\domain\profile\commands.ts"
$f = Join-Path (Get-Location) $rel

if (-not (Test-Path $f)) {
    Write-Host "nao encontrei $rel -- rode na raiz do GhostBackendV2" -ForegroundColor Red
    exit 1
}

$text = Get-Content -Raw $f

# --- 1) getProgressDelta: quest_s12_daily_elim -> kills ---
if ($text -match 'case "quest_s12_daily_elim"') {
    Write-Host "getProgressDelta ja tem quest_s12_daily_elim" -ForegroundColor Yellow
} else {
    $anchor = 'case "athena_daily_kill_players_v2":'
    if ($text.IndexOf($anchor) -lt 0) {
        Write-Host "nao achei o case athena_daily_kill_players_v2 no getProgressDelta" -ForegroundColor Red
        exit 1
    }
    $replacement = $anchor + "`r`n" + '      case "quest_s12_daily_elim":'
    $text = $text.Replace($anchor, $replacement)
    Write-Host "getProgressDelta: quest_s12_daily_elim -> result.kills" -ForegroundColor Green
}

# --- 2) matchResultObjectives: incluir quest_s12_daily_elim ---
if ($text -match '"quest_s12_daily_elim",') {
    Write-Host "matchResultObjectives ja tem quest_s12_daily_elim" -ForegroundColor Yellow
} else {
    $setAnchor = '"athena_daily_kill_players_v2",'
    $idx = $text.IndexOf($setAnchor)
    if ($idx -lt 0) {
        # pode haver mais de um; o do set usa virgula e e seguido de ])
        Write-Host "nao achei a entrada athena_daily_kill_players_v2 com virgula" -ForegroundColor Red
        exit 1
    }
    $insertAt = $idx + $setAnchor.Length
    $text = $text.Insert($insertAt, "`r`n  `"quest_s12_daily_elim`",")
    Write-Host "matchResultObjectives: + quest_s12_daily_elim" -ForegroundColor Green
}

Set-Content -Path $f -Value $text -NoNewline -Encoding UTF8

Write-Host "patch aplicado em $rel" -ForegroundColor Green
Write-Host "npm run build, reinicie o backend e jogue uma partida com kills."
Write-Host "Esperado no log: [match][xp] ... | quests=... (e o claim se completar) e [gs][quests] claim depois."
