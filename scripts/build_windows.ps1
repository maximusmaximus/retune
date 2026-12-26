<#
.SYNOPSIS
  Set up a clean local Python virtual environment for retune on Windows (no admin needed).
#>
param(
  [switch]$IncludeLive,
  [switch]$LaunchStudio
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

if (-not (Test-Path ".venv")) {
  py -3 -m venv .venv
}

$Py = Join-Path $RepoRoot ".venv\Scripts\python.exe"
& $Py -m pip install --upgrade pip
if ($IncludeLive) {
  & $Py -m pip install -e ".[live,dev]"
} else {
  & $Py -m pip install -e ".[dev]"
}

Write-Host "`nRunning retune doctor..." -ForegroundColor Cyan
& $Py -m retune.cli doctor

if ($LaunchStudio) {
  & $Py -m retune.cli serve --open
}
