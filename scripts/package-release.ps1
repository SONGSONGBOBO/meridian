#Requires -Version 5.1
# Compatibility entry point. See: pnpm package:release --help
[CmdletBinding()]
param(
    [string]$Features = "full",
    [string]$Targets = "full",
    [switch]$NoYtDlp,
    [switch]$SkipInstall,
    [switch]$SkipServer,
    [switch]$SkipDesktop,
    [switch]$RunTests,
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"
if ($env:OS -ne "Windows_NT") { throw "Use this script on Windows." }
$options = @("--features", $Features, "--targets", $Targets)
if ($NoYtDlp) { $options += "--no-ytdlp" }
if ($SkipInstall) { $options += "--skip-install" }
if ($SkipServer) { $options += "--skip-server" }
if ($SkipDesktop) { $options += "--skip-desktop" }
if ($RunTests) { $options += "--run-tests" }
if ($DryRun) { $options += "--dry-run" }
& node (Join-Path $PSScriptRoot "package-release.mjs") @options
exit $LASTEXITCODE
