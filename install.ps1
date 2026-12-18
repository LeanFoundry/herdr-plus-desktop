# Install herdr-plus-desktop into the Herdr desktop app (Windows).
#
#   powershell -ExecutionPolicy Bypass -File install.ps1
#   powershell -ExecutionPolicy Bypass -File install.ps1 -Remove
#
# Mods go to $env:HERDR_APP_HOME\mods, else $env:XDG_CONFIG_HOME\herdr-app\mods,
# else %USERPROFILE%\.config\herdr-app\mods: where the app reads them from.
# The app reloads mods live. Saved tunnels and folders live in the app's data\
# folder and survive updates.

param([switch]$Remove)
$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
if ($env:HERDR_APP_HOME) { $appHome = $env:HERDR_APP_HOME }
elseif ($env:XDG_CONFIG_HOME) { $appHome = Join-Path $env:XDG_CONFIG_HOME 'herdr-app' }
else { $appHome = Join-Path $env:USERPROFILE '.config\herdr-app' }
$mods = Join-Path $appHome 'mods'
$names = @('remote')

if ($Remove) {
  foreach ($name in $names) {
    $dest = Join-Path $mods $name
    if (Test-Path $dest) { Remove-Item -Recurse -Force $dest; "removed $dest" }
  }
  'Tunnels you switched on keep running until you stop them: hc ls, then hc kill <id>.'
  exit 0
}

foreach ($tool in 'ssh', 'sftp') {
  if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
    "note: '$tool' is not on PATH; SFTP and port forwarding need OpenSSH (Settings > Optional features > OpenSSH Client)."
  }
}

New-Item -ItemType Directory -Force -Path $mods | Out-Null
foreach ($name in $names) {
  # Copy to a temporary folder first, so the app never loads half a mod.
  $tmp = Join-Path $mods ".$name.installing"
  $dest = Join-Path $mods $name
  if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
  Copy-Item -Recurse (Join-Path $here $name) $tmp
  if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
  Move-Item $tmp $dest
  "installed $dest"
}

if (Get-Command herdr-app -ErrorAction SilentlyContinue) {
  & herdr-app check (Join-Path $mods 'remote') *> $null
  if ($LASTEXITCODE -eq 0) { 'check passed' } else { "note: 'herdr-app check' reported a problem; run it to see what." }
}

@'

In Herdr, open the command palette (Ctrl+Shift+P) and type:
  SFTP              two file panels: drag between them to copy
  Port forwarding   tunnels with on/off switches
On the SFTP page, "Add shortcuts" binds Ctrl+Shift+S and Ctrl+Shift+G.
'@
