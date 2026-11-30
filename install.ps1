<#
.SYNOPSIS
  Build (if needed) and install or uninstall the agy-model-cost plugin in Antigravity (~/.gemini/config/plugins/agy-model-cost).
  Note: Antigravity's Windows plugin scanner skips directory junctions/symlinks, so this script copies a real directory.
#>
param(
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$PluginRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$PluginsDir = Join-Path $env:USERPROFILE '.gemini\config\plugins'
$Target = Join-Path $PluginsDir 'agy-model-cost'

if ($Uninstall) {
  if (Test-Path $Target) {
    $item = Get-Item $Target -Force
    if ($item.LinkType -eq 'Junction') {
      cmd /c rmdir "`"$Target`""
    } else {
      Remove-Item -Path $Target -Recurse -Force
    }
    Write-Host "Removed $Target"
  } else {
    Write-Host "Not installed at $Target"
  }
  exit 0
}

if (-not (Test-Path (Join-Path $PluginRoot 'node_modules'))) {
  if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
    throw 'Node.js and npm are required. Please install Node.js first.'
  }
  Write-Host 'Installing dependencies...'
  if (Test-Path (Join-Path $PluginRoot 'package-lock.json')) {
    npm --prefix $PluginRoot ci
  } else {
    npm --prefix $PluginRoot install
  }
  if ($LASTEXITCODE -ne 0) {
    throw "npm install failed with exit code $LASTEXITCODE"
  }
}

if (-not (Test-Path (Join-Path $PluginRoot 'dist\index.html'))) {
  if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
    throw 'Node.js and npm are required. Please install Node.js first.'
  }
  Write-Host 'Building MCP App UI...'
  npm --prefix $PluginRoot run build:ui
  if ($LASTEXITCODE -ne 0) {
    throw "npm run build:ui failed with exit code $LASTEXITCODE"
  }
}

New-Item -ItemType Directory -Force -Path $PluginsDir | Out-Null
if (Test-Path $Target) {
  $item = Get-Item $Target -Force
  if ($item.LinkType -eq 'Junction') {
    cmd /c rmdir "`"$Target`""
  }
}

robocopy $PluginRoot $Target /E /MIR /XD .git ui test tmp /NFL /NDL /NJH /NJS | Out-Null
if ($LASTEXITCODE -ge 8) {
  throw "robocopy failed with exit code $LASTEXITCODE"
}
$global:LASTEXITCODE = 0
Write-Host "Installed agy-model-cost -> $Target"
