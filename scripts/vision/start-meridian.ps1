#Requires -Version 5.1
<#
.SYNOPSIS
Starts a user-supplied Meridian executable with an explicit vision interpreter.

.DESCRIPTION
This script never installs packages and never discovers or starts an existing
Meridian installation. It validates the isolated -EnvDir, sets
MERIDIAN_VISION_PYTHON only in the child process, and launches exactly the
-Meridian path supplied by the user.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$EnvDir,

    [Parameter(Mandatory = $true)]
    [string]$Meridian,

    [Parameter(Position = 2, ValueFromRemainingArguments = $true)]
    [string[]]$MeridianArgs = @(),

    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') {
    throw 'Use this script on Windows.'
}

. (Join-Path $PSScriptRoot 'common.ps1')

function Resolve-VisionMeridianExecutable {
    param([Parameter(Mandatory = $true)][string]$Path)

    $full = Resolve-VisionFilePath -Path $Path
    if (Test-Path -LiteralPath $full -PathType Container) {
        $desktop = Join-Path $full 'meridian-desktop.exe'
        $server = Join-Path $full 'meridian-server.exe'
        $matches = @()
        if (Test-Path -LiteralPath $desktop -PathType Leaf) {
            $matches += $desktop
        }
        if (Test-Path -LiteralPath $server -PathType Leaf) {
            $matches += $server
        }
        if ($matches.Count -eq 0) {
            throw "No meridian-desktop.exe or meridian-server.exe was found directly inside: $full"
        }
        if ($matches.Count -gt 1) {
            throw "Both Meridian executables exist in '$full'. Pass the executable file explicitly with -Meridian."
        }
        $full = $matches[0]
    }
    elseif (-not (Test-Path -LiteralPath $full -PathType Leaf)) {
        throw "The specified Meridian executable does not exist: $full"
    }

    if ([System.IO.Path]::GetExtension($full) -ine '.exe') {
        throw "Meridian must be a Windows .exe file: $full"
    }
    return [System.IO.Path]::GetFullPath($full)
}

function Get-VisionArgumentsForDisplay {
    param([AllowEmptyCollection()][string[]]$Arguments)

    $display = New-Object System.Collections.ArrayList
    $hideNext = $false
    foreach ($argument in @($Arguments)) {
        if ($hideNext) {
            [void]$display.Add('<redacted>')
            $hideNext = $false
            continue
        }
        if ($argument -match '^--?(?:token|secret|password|api[-_]?key)$') {
            [void]$display.Add($argument)
            $hideNext = $true
            continue
        }
        if ($argument -match '^(--?(?:token|secret|password|api[-_]?key)=).+$') {
            [void]$display.Add($Matches[1] + '<redacted>')
            continue
        }
        [void]$display.Add($argument)
    }
    return @($display.ToArray())
}

$envFull = Resolve-VisionDirectoryPath -Path $EnvDir
$meridianExe = Resolve-VisionMeridianExecutable -Path $Meridian
$verified = Assert-VisionEnvironment -EnvDir $envFull

$forwardArgs = @()
if ($null -ne $MeridianArgs) {
    $forwardArgs += $MeridianArgs
}
if ($forwardArgs.Count -gt 0 -and $forwardArgs[0] -eq '--') {
    $forwardArgs = @($forwardArgs | Select-Object -Skip 1)
}

$quotedArguments = @()
foreach ($argument in $forwardArgs) {
    $quotedArguments += (ConvertTo-VisionWindowsArgument -Argument ([string]$argument))
}
$argumentLine = $quotedArguments -join ' '
$displayQuotedArguments = @()
foreach ($argument in @(Get-VisionArgumentsForDisplay -Arguments $forwardArgs)) {
    $displayQuotedArguments += (ConvertTo-VisionWindowsArgument -Argument ([string]$argument))
}
$displayArgumentLine = $displayQuotedArguments -join ' '
$workingDirectory = (Get-Location).ProviderPath

Write-Host 'Meridian vision environment verified.'
Write-Host "  Environment directory : $($verified.EnvDir)"
Write-Host "  Interpreter           : $($verified.Interpreter)"
Write-Host "  Python                : $($verified.Probe.major).$($verified.Probe.minor).$($verified.Probe.micro)"
Write-Host "  Accelerator           : $($verified.Accelerator)"
Write-Host "  torch                 : $($verified.Packages.torch)"
Write-Host "  torchvision           : $($verified.Packages.torchvision)"
Write-Host "  ultralytics           : $($verified.Packages.ultralytics)"
Write-Host "  rapidocr-onnxruntime  : $($verified.Packages.'rapidocr-onnxruntime')"
Write-Host "  Meridian executable   : $meridianExe"
Write-Host "  Working directory     : $workingDirectory"
Write-Host "  MERIDIAN_VISION_PYTHON: $($verified.Interpreter)"
if ($forwardArgs.Count -gt 0) {
    Write-Host "  Arguments             : $displayArgumentLine"
}

if ($DryRun) {
    Write-Host ''
    Write-Host 'Dry run only: Meridian was not launched. No package or model was downloaded.'
    $display = "`"$meridianExe`""
    if (-not [string]::IsNullOrWhiteSpace($displayArgumentLine)) {
        $display += " $displayArgumentLine"
    }
    Write-Host "  Command               : $display"
    exit 0
}

$startInfo = New-Object System.Diagnostics.ProcessStartInfo
$startInfo.FileName = $meridianExe
$startInfo.Arguments = $argumentLine
$startInfo.WorkingDirectory = $workingDirectory
$startInfo.UseShellExecute = $false
$startInfo.EnvironmentVariables['MERIDIAN_VISION_PYTHON'] = $verified.Interpreter

try {
    $process = [System.Diagnostics.Process]::Start($startInfo)
}
catch {
    throw "Could not start Meridian executable '$meridianExe': $($_.Exception.Message)"
}
if ($null -eq $process) {
    throw "Windows did not start the Meridian executable: $meridianExe"
}

Write-Host ''
Write-Host 'Meridian started. This launcher waits until it exits.'
try {
    $process.WaitForExit()
    $exitCode = $process.ExitCode
}
finally {
    $process.Dispose()
}
exit $exitCode
