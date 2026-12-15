# Regression checks for history / query modes / exports in the DB Map webview (see history-regressions.ts).
# Usage: .\history-regressions.ps1 [-Checks race,colmode] [-Shots]   (run `npm run build` first)
# Prints one JSON line per check and exits 1 when one fails. -Shots also saves a screenshot per check.
param([string[]]$Checks = @('race', 'colmode', 'direction', 'pending', 'doctor', 'impact', 'exports', 'badges', 'diffkey'), [switch]$Shots)
$repo = Resolve-Path "$PSScriptRoot\..\.."
$bundle = Join-Path $repo ".tmp\history-regressions.js"
& (Join-Path $repo "node_modules\.bin\esbuild.cmd") (Join-Path $PSScriptRoot "history-regressions.ts") --bundle --format=iife --log-level=warning "--outfile=$bundle"
if ($LASTEXITCODE) { exit $LASTEXITCODE }
$failed = 0
foreach ($check in $Checks) {
  $query = "case=basic&check=$check&script=../../.tmp/history-regressions.js"
  $line = (& "$PSScriptRoot\shot.ps1" -Name "regression-$check" -Query $query -Budget 20000 -Dump | Out-String).Trim()
  $line
  if ($line -notmatch '"pass":true') { $failed++ }
  if ($Shots) { & "$PSScriptRoot\shot.ps1" -Name "regression-$check" -Query $query -Budget 20000 | Out-Null }
}
if ($failed) { "$failed check(s) failed"; exit 1 }
"all $($Checks.Count) checks passed"
