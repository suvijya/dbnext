# Schema history screenshots: bundles history-fixture.ts into .tmp and shoots each view in dark and light.
# Usage: .\history-shots.ps1 [-Views timeline,snapshot] [-Themes dark,light] [-Dump]   (run `npm run build` first)
param([string[]]$Views = @('timeline', 'snapshot', 'changed', 'removed', 'tooltip'), [string[]]$Themes = @('dark', 'light'), [switch]$Dump)
$repo = Resolve-Path "$PSScriptRoot\..\.."
$bundle = Join-Path $repo ".tmp\history-fixture.js"
& (Join-Path $repo "node_modules\.bin\esbuild.cmd") (Join-Path $PSScriptRoot "history-fixture.ts") --bundle --format=iife --log-level=warning "--outfile=$bundle"
if ($LASTEXITCODE) { exit $LASTEXITCODE }
foreach ($theme in $Themes) {
  foreach ($view in $Views) {
    $query = "case=basic&theme=$theme&hist=$view&script=../../.tmp/history-fixture.js"
    if ($Dump) { "$theme/$view " + (& "$PSScriptRoot\shot.ps1" -Name "history-$view-$theme" -Query $query -Budget 12000 -Dump) }
    else { & "$PSScriptRoot\shot.ps1" -Name "history-$view-$theme" -Query $query -Budget 12000 }
  }
}
