# Marketplace screenshots on the storefront fixture (./storefront, 20 PostgreSQL tables).
# Usage: .\storefront-shots.ps1 [-Shots doctor,path,impact,history,html] [-Themes dark,light] [-Size 1400,900] [-Dump]
#        [-HistoryState '{"sidePanelOpen":false}']   (initial UI state of the history shot, see sanitizeUiState in src/webview/types.ts)
#        [-HtmlTable payments]                       (table the exported HTML page opens on, default orders)
# Run `npm run build` first. PNGs go to <repo>/.tmp/shots (storefront-<shot>-<theme>.png).
param([string[]]$Shots = @('doctor', 'path', 'impact', 'history', 'html'), [string[]]$Themes = @('dark'), [string]$Size = "1400,900", [switch]$Dump,
  [string]$HistoryState = '{"sidePanelOpen":false,"columnMode":"keys","columnModeChosen":true}', [string]$HtmlTable = 'orders')
$repo = Resolve-Path "$PSScriptRoot\..\.."
$tmp = Join-Path $repo ".tmp"
$bundle = Join-Path $tmp "storefront-fixture.js"
& (Join-Path $repo "node_modules\.bin\esbuild.cmd") (Join-Path $PSScriptRoot "storefront-fixture.ts") --bundle --format=iife --log-level=warning "--loader:.sql=text" "--outfile=$bundle"
if ($LASTEXITCODE) { exit $LASTEXITCODE }
foreach ($theme in $Themes) {
  foreach ($shot in $Shots) {
    $name = "storefront-$shot-$theme"
    if ($shot -eq 'html') {
      # The page written by `dbnext scan --format html`, opened on one table (-HtmlTable).
      $page = Join-Path $tmp "storefront.html"
      Push-Location (Join-Path $PSScriptRoot "storefront")
      node (Join-Path $repo "dist\cli.js") scan . --format html --no-workspace-settings --source-link-base "https://github.com/example/storefront/blob/main" --out $page 2>$null
      Pop-Location
      $edge = "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
      $prof = Join-Path $tmp "edge-profile"
      $png = Join-Path $tmp "shots\$name.png"
      $url = "file:///" + ($page -replace '\\', '/') + "#table=$HtmlTable&theme=$theme"
      & $edge --headless=new --disable-gpu --hide-scrollbars --no-first-run "--user-data-dir=$prof" "--window-size=$Size" --virtual-time-budget=8000 "--screenshot=$png" $url 2>$null | Out-Null
      $png
      continue
    }
    $query = "case=basic&theme=$theme&shot=$shot&script=../../.tmp/storefront-fixture.js"
    # By default the timeline gets the whole width (the side panel would only show the overview) and
    # cards show key columns only, so the whole 20-table map stays readable above the timeline.
    if ($shot -eq 'history' -and $HistoryState) { $query += "&state=" + [uri]::EscapeDataString($HistoryState) }
    if ($Dump) { "$theme/$shot " + (& "$PSScriptRoot\shot.ps1" -Name $name -Query $query -Size $Size -Budget 12000 -Dump) }
    else { & "$PSScriptRoot\shot.ps1" -Name $name -Query $query -Size $Size -Budget 12000 }
  }
}
