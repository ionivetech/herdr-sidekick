# Installs the layout and its mods into your Herdr config folder (Windows).
# Anything with the same name is moved to a timestamped backup folder first; nothing is deleted.
# Run:  powershell -ExecutionPolicy Bypass -File .\install.ps1
$ErrorActionPreference = "Stop"
$Dest = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $HOME ".config\herdr-app" }
if (-not (Test-Path (Join-Path $Dest "mods"))) {
  Write-Host "Herdr config folder not found: $Dest (start Herdr once, or set HERDR_APP_HOME)"; exit 1
}
$Here = $PSScriptRoot
$Backup = Join-Path $Dest (".backup-sidekick-" + (Get-Date -Format "yyyyMMdd-HHmmss"))

function Put($Src, $Dst) {
  if (Test-Path $Dst) {
    New-Item -ItemType Directory -Force $Backup | Out-Null
    Move-Item $Dst (Join-Path $Backup (Split-Path $Dst -Leaf))
    Write-Host "backed up $(Split-Path $Dst -Leaf)"
  }
  Copy-Item $Src $Dst -Recurse
}

Get-ChildItem (Join-Path $Here "mods") -Directory | ForEach-Object { Put $_.FullName (Join-Path $Dest "mods\$($_.Name)") }
New-Item -ItemType Directory -Force (Join-Path $Dest "layouts") | Out-Null
Get-ChildItem (Join-Path $Here "layouts") -Filter *.json | ForEach-Object { Put $_.FullName (Join-Path $Dest "layouts\$($_.Name)") }

# Shortcuts: ours go into keys.json; a key you already use stays yours.
$Keys = Join-Path $Dest "keys.json"
if (-not (Test-Path $Keys)) {
  Write-Host "keys.json not found: start Herdr once, then run install.ps1 again for the shortcuts."
} else {
  New-Item -ItemType Directory -Force $Backup | Out-Null
  Copy-Item $Keys (Join-Path $Backup "keys.json")
  $k = Get-Content $Keys -Raw | ConvertFrom-Json
  $ours = Get-Content (Join-Path $Here "extras\keys-windows-linux.json") -Raw | ConvertFrom-Json
  foreach ($section in $ours.PSObject.Properties) {
    if (-not $k.PSObject.Properties[$section.Name]) { $k | Add-Member -NotePropertyName $section.Name -NotePropertyValue ([pscustomobject]@{}) }
    $mine = $k.($section.Name)
    foreach ($p in $section.Value.PSObject.Properties) {
      $have = $mine.PSObject.Properties[$p.Name]
      if ($have -and $have.Value -ne $p.Value) { Write-Host "shortcut $($p.Name) kept as $($have.Value) (Sidekick would use it for $($p.Value))" }
      elseif (-not $have) { $mine | Add-Member -NotePropertyName $p.Name -NotePropertyValue $p.Value }
    }
  }
  # UTF-8 without a BOM, which a JSON reader may refuse
  [IO.File]::WriteAllText($Keys, ($k | ConvertTo-Json -Depth 20), (New-Object Text.UTF8Encoding $false))
  Write-Host "shortcuts added to keys.json"
}

Write-Host ""
Write-Host "Installed. Next:"
Write-Host "  1. In Herdr, open Settings and choose the layout 'sidekick'."
Write-Host "  2. Install Git for Windows (git and its sh are used), or use Herdr with WSL."
if ($Backup -and (Test-Path $Backup)) { Write-Host "Your previous files are in $Backup" }
