# Shared helpers for Meridian vision Windows scripts.
# This file is dot-sourced by setup-env.ps1 and start-meridian.ps1.

$script:VisionPythonSpec = '3.12'
$script:VisionTorchSpec = '2.9.1'
$script:VisionTorchvisionSpec = '0.24.1'
$script:VisionUltralyticsSpec = '8.4.267'
$script:VisionRapidOcrSpec = '1.4.4'
$script:VisionMarkerName = '.meridian-vision-env.json'
$script:VisionEnvKind = 'meridian-vision-python-env'

function Get-VisionRepoRoot {
    return [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
}

function Get-VisionRequirementsPath {
    return Join-Path (Get-VisionRepoRoot) 'tools\vision\requirements.txt'
}

function Resolve-VisionDirectoryPath {
    param([Parameter(Mandatory = $true)][string]$Path)

    if ([string]::IsNullOrWhiteSpace($Path)) {
        throw 'An environment directory path is required.'
    }
    $expanded = $Path
    if (-not [System.IO.Path]::IsPathRooted($expanded)) {
        $expanded = Join-Path (Get-Location).ProviderPath $expanded
    }
    $full = [System.IO.Path]::GetFullPath($expanded)
    $root = [System.IO.Path]::GetPathRoot($full)
    if ($full.TrimEnd('\', '/') -ieq $root.TrimEnd('\', '/')) {
        throw "Refusing to use a filesystem root as the environment directory: $full"
    }
    return $full
}

function Resolve-VisionFilePath {
    param([Parameter(Mandatory = $true)][string]$Path)

    if ([string]::IsNullOrWhiteSpace($Path)) {
        throw 'A file path is required.'
    }
    $expanded = $Path
    if (-not [System.IO.Path]::IsPathRooted($expanded)) {
        $expanded = Join-Path (Get-Location).ProviderPath $expanded
    }
    return [System.IO.Path]::GetFullPath($expanded)
}

function Get-VisionJsonProperty {
    param(
        $Object,
        [Parameter(Mandatory = $true)][string]$Name
    )

    if ($null -eq $Object) {
        return $null
    }
    $property = $Object.PSObject.Properties[$Name]
    if ($null -eq $property) {
        return $null
    }
    return $property.Value
}

function Get-VisionTorchIndexUrl {
    param([Parameter(Mandatory = $true)][string]$Accelerator)

    if ($Accelerator -ieq 'cuda128') {
        return 'https://download.pytorch.org/whl/cu128'
    }
    if ($Accelerator -ieq 'cpu') {
        return 'https://download.pytorch.org/whl/cpu'
    }
    throw "Unsupported accelerator '$Accelerator'. Use cpu or cuda128."
}

function Get-VisionExpectedPackageSpecs {
    param([Parameter(Mandatory = $true)][string]$Accelerator)

    if ($Accelerator -notin @('cpu', 'cuda128')) {
        throw "Unsupported accelerator '$Accelerator'. Use cpu or cuda128."
    }
    return [ordered]@{
        torch = $script:VisionTorchSpec
        torchvision = $script:VisionTorchvisionSpec
        ultralytics = $script:VisionUltralyticsSpec
        'rapidocr-onnxruntime' = $script:VisionRapidOcrSpec
    }
}

function Invoke-VisionTool {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$Arguments = @(),
        [switch]$CaptureOutput
    )

    $previousPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        if ($CaptureOutput) {
            $output = & $FilePath @Arguments 2>$null
            $exitCode = $LASTEXITCODE
            return [pscustomobject]@{
                ExitCode = $exitCode
                Output = (@($output) -join "`n")
            }
        }

        & $FilePath @Arguments
        $exitCode = $LASTEXITCODE
        if ($exitCode -ne 0) {
            throw "Command failed with exit code ${exitCode}: $FilePath $($Arguments -join ' ')"
        }
    }
    finally {
        $ErrorActionPreference = $previousPreference
    }
}

function Get-VisionPythonProbeCode {
    return @'
import json
import sys
print(json.dumps({
    'executable': sys.executable,
    'prefix': sys.prefix,
    'major': sys.version_info.major,
    'minor': sys.version_info.minor,
    'micro': sys.version_info.micro,
}, ensure_ascii=True))
'@
}

function Get-VisionRuntimeProbeCode {
    return @'
import importlib.metadata as metadata
import json
import sys
names = ['torch', 'torchvision', 'ultralytics', 'rapidocr-onnxruntime']
packages = {}
for name in names:
    try:
        packages[name] = metadata.version(name)
    except metadata.PackageNotFoundError:
        packages[name] = None
print(json.dumps({
    'executable': sys.executable,
    'prefix': sys.prefix,
    'major': sys.version_info.major,
    'minor': sys.version_info.minor,
    'micro': sys.version_info.micro,
    'packages': packages,
}, ensure_ascii=True))
'@
}

function ConvertFrom-VisionProbeOutput {
    param(
        [Parameter(Mandatory = $true)]$Result,
        [Parameter(Mandatory = $true)][string]$Context
    )

    if ($Result.ExitCode -ne 0) {
        throw "$Context failed with exit code $($Result.ExitCode)."
    }
    try {
        $jsonLine = @($Result.Output -split "`r?`n" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -Last 1)
        if ($jsonLine.Count -eq 0) {
            throw 'No JSON output was returned.'
        }
        return ($jsonLine[0] | ConvertFrom-Json)
    }
    catch {
        throw "$Context returned unreadable JSON: $($_.Exception.Message)"
    }
}

function Invoke-VisionPythonInfoProbe {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$LeadingArguments = @(),
        [string]$Context = 'Python version probe'
    )

    $arguments = @()
    $arguments += $LeadingArguments
    $arguments += @('-I', '-B', '-X', 'utf8', '-c', (Get-VisionPythonProbeCode))
    $result = Invoke-VisionTool -FilePath $FilePath -Arguments $arguments -CaptureOutput
    return ConvertFrom-VisionProbeOutput -Result $result -Context $Context
}

function Test-VisionPython312Info {
    param($Info)

    if ($null -eq $Info) {
        return $false
    }
    $major = Get-VisionJsonProperty $Info 'major'
    $minor = Get-VisionJsonProperty $Info 'minor'
    return ([int]$major -eq 3 -and [int]$minor -eq 12)
}

function Find-VisionPython312 {
    param([string]$ExplicitPath = '')

    if (-not [string]::IsNullOrWhiteSpace($ExplicitPath)) {
        $resolved = $null
        if (Test-Path -LiteralPath $ExplicitPath -PathType Leaf) {
            $resolved = Resolve-VisionFilePath $ExplicitPath
        }
        else {
            $command = Get-Command -Name $ExplicitPath -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($null -ne $command) {
                $resolved = $command.Source
            }
        }
        if ([string]::IsNullOrWhiteSpace($resolved)) {
            throw "The requested Python executable was not found: $ExplicitPath"
        }
        $info = Invoke-VisionPythonInfoProbe -FilePath $resolved -Context "Python check for $resolved"
        if (-not (Test-VisionPython312Info $info)) {
            $actual = "$($info.major).$($info.minor).$($info.micro)"
            throw "Python $actual was found at $resolved, but Python 3.12 is required."
        }
        return [pscustomobject]@{
            Executable = [string]$info.executable
            Version = "$($info.major).$($info.minor).$($info.micro)"
        }
    }

    $candidates = New-Object System.Collections.ArrayList
    $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)

    $addCandidate = {
        param([string]$FilePath, [string[]]$LeadingArguments)
        if ([string]::IsNullOrWhiteSpace($FilePath)) {
            return
        }
        $key = $FilePath + '|' + ($LeadingArguments -join ' ')
        if ($seen.Add($key)) {
            [void]$candidates.Add([pscustomobject]@{
                FilePath = $FilePath
                LeadingArguments = @($LeadingArguments)
            })
        }
    }

    $pyLauncher = Get-Command -Name 'py.exe' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $pyLauncher) {
        & $addCandidate $pyLauncher.Source @('-3.12')
    }
    foreach ($name in @('python.exe', 'python3.12.exe')) {
        $commands = @(Get-Command -Name $name -CommandType Application -ErrorAction SilentlyContinue)
        foreach ($command in $commands) {
            & $addCandidate $command.Source @()
        }
    }

    $fixedPaths = @()
    if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        $fixedPaths += (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python312\python.exe')
        $fixedPaths += (Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\python3.12.exe')
    }
    if (-not [string]::IsNullOrWhiteSpace($env:ProgramFiles)) {
        $fixedPaths += (Join-Path $env:ProgramFiles 'Python312\python.exe')
    }
    if (-not [string]::IsNullOrWhiteSpace(${env:ProgramFiles(x86)})) {
        $fixedPaths += (Join-Path ${env:ProgramFiles(x86)} 'Python312\python.exe')
    }
    $fixedPaths += 'C:\Python312\python.exe'
    if (-not [string]::IsNullOrWhiteSpace($env:APPDATA)) {
        $uvRoot = Join-Path $env:APPDATA 'uv\python'
        if (Test-Path -LiteralPath $uvRoot -PathType Container) {
            $uvDirs = @(Get-ChildItem -LiteralPath $uvRoot -Directory -ErrorAction SilentlyContinue |
                Where-Object { $_.Name -like 'cpython-3.12-*' } |
                Sort-Object Name -Descending)
            foreach ($uvDir in $uvDirs) {
                $fixedPaths += (Join-Path $uvDir.FullName 'python.exe')
            }
        }
    }
    foreach ($path in $fixedPaths) {
        if (Test-Path -LiteralPath $path -PathType Leaf) {
            & $addCandidate (Resolve-VisionFilePath $path) @()
        }
    }

    foreach ($candidate in $candidates) {
        try {
            $info = Invoke-VisionPythonInfoProbe -FilePath $candidate.FilePath -LeadingArguments $candidate.LeadingArguments -Context "Python check for $($candidate.FilePath)"
            if (Test-VisionPython312Info $info) {
                return [pscustomobject]@{
                    Executable = [string]$info.executable
                    Version = "$($info.major).$($info.minor).$($info.micro)"
                }
            }
        }
        catch {
            continue
        }
    }

    throw 'Python 3.12 was not found. Install Python 3.12 yourself or pass -Python with the full path to python.exe. This script does not install Python or modify PATH.'
}

function Get-VisionRuntimeProbe {
    param([Parameter(Mandatory = $true)][string]$Interpreter)

    $arguments = @('-I', '-B', '-X', 'utf8', '-c', (Get-VisionRuntimeProbeCode))
    $result = Invoke-VisionTool -FilePath $Interpreter -Arguments $arguments -CaptureOutput
    return ConvertFrom-VisionProbeOutput -Result $result -Context "Package probe via $Interpreter"
}

function Assert-VisionProbeIdentity {
    param(
        [Parameter(Mandatory = $true)]$Probe,
        [Parameter(Mandatory = $true)][string]$Accelerator,
        [string]$ExpectedPrefix = '',
        [string]$Context = 'Vision Python environment'
    )

    if (-not (Test-VisionPython312Info $Probe)) {
        $actual = "$($Probe.major).$($Probe.minor).$($Probe.micro)"
        throw "$Context uses Python $actual; Python 3.12 is required."
    }

    if (-not [string]::IsNullOrWhiteSpace($ExpectedPrefix)) {
        $expected = [System.IO.Path]::GetFullPath($ExpectedPrefix).TrimEnd('\', '/')
        $actualPrefix = [string]$Probe.prefix
        if ([string]::IsNullOrWhiteSpace($actualPrefix)) {
            throw "$Context did not report a Python prefix."
        }
        $actual = [System.IO.Path]::GetFullPath($actualPrefix).TrimEnd('\', '/')
        if (-not [string]::Equals($expected, $actual, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "$Context interpreter belongs to '$actualPrefix', not '$ExpectedPrefix'."
        }
    }

    $packages = Get-VisionJsonProperty $Probe 'packages'
    $expectedPackages = Get-VisionExpectedPackageSpecs -Accelerator $Accelerator
    foreach ($name in $expectedPackages.Keys) {
        $expectedVersion = [string]$expectedPackages[$name]
        $actualVersion = [string](Get-VisionJsonProperty $packages $name)
        if ([string]::IsNullOrWhiteSpace($actualVersion)) {
            throw "$Context is missing package '$name==$expectedVersion'."
        }
        $parts = @($actualVersion -split '\+', 2)
        if ($parts[0] -ne $expectedVersion) {
            throw "$Context has $name==$actualVersion; expected $name==$expectedVersion."
        }
        if ($name -in @('torch', 'torchvision')) {
            $localTag = ''
            if ($parts.Count -gt 1) {
                $localTag = $parts[1]
            }
            if ($Accelerator -eq 'cuda128' -and $localTag -ne 'cu128') {
                throw "$Context has $name==$actualVersion; a cu128 build is required."
            }
            if ($Accelerator -eq 'cpu' -and $localTag.Length -gt 0 -and $localTag -ne 'cpu') {
                throw "$Context has $name==$actualVersion; a CPU build is required."
            }
        }
        elseif ($actualVersion -ne $expectedVersion) {
            throw "$Context has $name==$actualVersion; expected $name==$expectedVersion."
        }
    }
}

function Read-VisionMarker {
    param([Parameter(Mandatory = $true)][string]$EnvDir)

    $markerPath = Join-Path $EnvDir $script:VisionMarkerName
    if (-not (Test-Path -LiteralPath $markerPath -PathType Leaf)) {
        return $null
    }
    try {
        $raw = [System.IO.File]::ReadAllText($markerPath, [System.Text.Encoding]::UTF8)
        $marker = $raw | ConvertFrom-Json
    }
    catch {
        throw "Environment marker is unreadable: $markerPath ($($_.Exception.Message))"
    }
    if ($null -eq $marker) {
        throw "Environment marker is empty or invalid: $markerPath"
    }
    if ([int](Get-VisionJsonProperty $marker 'schema') -ne 1) {
        throw "Environment marker schema is not supported: $markerPath"
    }
    if ([string](Get-VisionJsonProperty $marker 'kind') -ne $script:VisionEnvKind) {
        throw "Environment marker does not identify a Meridian vision environment: $markerPath"
    }
    if ([string](Get-VisionJsonProperty $marker 'python') -ne $script:VisionPythonSpec) {
        throw "Environment marker Python version is not $($script:VisionPythonSpec): $markerPath"
    }
    $accelerator = [string](Get-VisionJsonProperty $marker 'accelerator')
    if ($accelerator -notin @('cpu', 'cuda128')) {
        throw "Environment marker has an unsupported accelerator: $markerPath"
    }
    if ([string](Get-VisionJsonProperty $marker 'interpreter') -ne 'Scripts/python.exe') {
        throw "Environment marker has an unexpected interpreter path: $markerPath"
    }
    $packages = Get-VisionJsonProperty $marker 'packages'
    $expectedPackages = Get-VisionExpectedPackageSpecs -Accelerator $accelerator
    foreach ($name in $expectedPackages.Keys) {
        $recorded = [string](Get-VisionJsonProperty $packages $name)
        if ($recorded -ne [string]$expectedPackages[$name]) {
            throw "Environment marker package identity mismatch for $name`: $markerPath"
        }
    }
    return $marker
}

function Assert-VisionEnvironment {
    param(
        [Parameter(Mandatory = $true)][string]$EnvDir,
        [string]$ExpectedAccelerator = ''
    )

    if (-not (Test-Path -LiteralPath $EnvDir -PathType Container)) {
        throw "The vision environment directory does not exist: $EnvDir"
    }
    $marker = Read-VisionMarker -EnvDir $EnvDir
    if ($null -eq $marker) {
        throw "The vision environment marker is missing in '$EnvDir'. Refusing to use or modify a directory not created by setup-env.ps1."
    }
    $accelerator = [string]$marker.accelerator
    if (-not [string]::IsNullOrWhiteSpace($ExpectedAccelerator) -and $accelerator -ne $ExpectedAccelerator) {
        throw "Existing environment uses accelerator '$accelerator', not '$ExpectedAccelerator'. Use a new -EnvDir instead of modifying this environment."
    }

    $interpreter = Join-Path $EnvDir 'Scripts\python.exe'
    if (-not (Test-Path -LiteralPath $interpreter -PathType Leaf)) {
        throw "The recorded Python interpreter is missing: $interpreter"
    }
    $interpreter = Resolve-VisionFilePath $interpreter
    $probe = Get-VisionRuntimeProbe -Interpreter $interpreter
    Assert-VisionProbeIdentity -Probe $probe -Accelerator $accelerator -ExpectedPrefix $EnvDir -Context "Vision environment at $EnvDir"

    return [pscustomobject]@{
        EnvDir = $EnvDir
        Interpreter = $interpreter
        Accelerator = $accelerator
        Marker = $marker
        Probe = $probe
        Packages = $probe.packages
    }
}

function Write-VisionMarker {
    param(
        [Parameter(Mandatory = $true)][string]$EnvDir,
        [Parameter(Mandatory = $true)][string]$Accelerator
    )

    $marker = [ordered]@{
        schema = 1
        kind = $script:VisionEnvKind
        python = $script:VisionPythonSpec
        accelerator = $Accelerator
        interpreter = 'Scripts/python.exe'
        requirements = 'tools/vision/requirements.txt'
        packages = [ordered]@{
            torch = $script:VisionTorchSpec
            torchvision = $script:VisionTorchvisionSpec
            ultralytics = $script:VisionUltralyticsSpec
            'rapidocr-onnxruntime' = $script:VisionRapidOcrSpec
        }
    }
    $json = $marker | ConvertTo-Json -Depth 5
    $markerPath = Join-Path $EnvDir $script:VisionMarkerName
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($markerPath, $json + "`n", $utf8NoBom)
}

function ConvertTo-VisionWindowsArgument {
    param([AllowEmptyString()][string]$Argument)

    if ($null -eq $Argument) {
        $Argument = ''
    }
    if ($Argument.Length -eq 0) {
        return '""'
    }
    if ($Argument -notmatch '[\s"]') {
        return $Argument
    }
    $builder = New-Object System.Text.StringBuilder
    [void]$builder.Append('"')
    $backslashes = 0
    foreach ($character in $Argument.ToCharArray()) {
        if ($character -eq '\') {
            $backslashes += 1
            continue
        }
        if ($character -eq '"') {
            [void]$builder.Append(('\' * ($backslashes * 2 + 1)))
            [void]$builder.Append('"')
            $backslashes = 0
            continue
        }
        if ($backslashes -gt 0) {
            [void]$builder.Append(('\' * $backslashes))
            $backslashes = 0
        }
        [void]$builder.Append($character)
    }
    if ($backslashes -gt 0) {
        [void]$builder.Append(('\' * ($backslashes * 2)))
    }
    [void]$builder.Append('"')
    return $builder.ToString()
}
