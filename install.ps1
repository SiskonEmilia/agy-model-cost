<#
.SYNOPSIS
  Install or uninstall the agy-model-cost plugin in Antigravity (~/.gemini/config/plugins/agy-model-cost).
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
    Remove-Item -Path $Target -Force
    Write-Host "Removed $Target"
  } else {
    Write-Host "Not installed at $Target"
  }
  exit 0
}

if (-not (Test-Path (Join-Path $PluginRoot 'dist\index.html'))) {
  Write-Host 'Building MCP App UI...'
  npm --prefix $PluginRoot run build:ui
}

New-Item -ItemType Directory -Force -Path $PluginsDir | Out-Null
if (Test-Path $Target) {
  $item = Get-Item $Target -Force
  if ($item.LinkType -eq 'Junction') {
    Write-Host "Junction already exists: $Target -> $($item.Target)"
    exit 0
  }
  throw "Target already exists and is not a junction: $Target"
}

New-Item -ItemType Junction -Path $Target -Target $PluginRoot | Out-Null
Write-Host "Installed agy-model-cost -> $Target"
