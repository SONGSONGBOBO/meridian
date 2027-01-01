#Requires -Version 5.1
# Compatibility wrapper. The Node entry owns the menu, defaults and legacy switches.
$ErrorActionPreference = "Stop"
if ($env:OS -ne "Windows_NT") { throw "Use this script on Windows." }
& node (Join-Path $PSScriptRoot "package-release.mjs") @args
exit $LASTEXITCODE
