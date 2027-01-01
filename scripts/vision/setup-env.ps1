#Requires -Version 5.1
<#
.SYNOPSIS
Creates or verifies an isolated Python 3.12 environment for Meridian vision.

.DESCRIPTION
Only run this script when you explicitly want to create the environment. It
installs packages into the directory passed with -EnvDir and nowhere else. An
existing environment is verified and never overwritten or repaired. Model
weights are never downloaded.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$EnvDir,

    [ValidateSet('cpu', 'cuda128')]
    [string]$Accelerator = 'cpu',

    [string]$Python = '',

    [switch]$WithOnnx,

    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') {
    throw 'Use this script on Windows.'
}

. (Join-Path $PSScriptRoot 'common.ps1')

$Accelerator = $Accelerator.ToLowerInvariant()
$envFull = Resolve-VisionDirectoryPath -Path $EnvDir
$requirementsPath = Get-VisionRequirementsPath
$onnxRequirements = Join-Path (Split-Path -Parent $requirementsPath) 'requirements-onnx.txt'
$markerPath = Join-Path $envFull $script:VisionMarkerName

function Assert-VisionOnnxExport {
    param([string]$Interpreter)
    if (-not $WithOnnx) { return }
    Invoke-VisionTool -FilePath $Interpreter -Arguments @(
        '-I', '-B', '-c',
        "import onnx, sys; sys.exit(0 if onnx.__version__ == '1.18.0' else 'Expected onnx==1.18.0 for offline export')"
    )
    Write-Host '  Offline ONNX export   : onnx 1.18.0'
}

function Show-VisionSetupPlan {
    param(
        [string]$PythonDisplay,
        [bool]$RequirementsPresent
    )

    $torchIndex = Get-VisionTorchIndexUrl -Accelerator $Accelerator
    $requirementsState = if ($RequirementsPresent) { 'present' } else { 'missing (required before a real run)' }
    Write-Host 'Dry run only: nothing will be created, installed, downloaded, or modified.'
    Write-Host "  Environment directory : $envFull"
    Write-Host "  Accelerator           : $Accelerator"
    Write-Host "  PyTorch wheel index   : $torchIndex"
    Write-Host "  Python 3.12           : $PythonDisplay"
    Write-Host "  Requirements file     : $requirementsPath [$requirementsState]"
    if ($WithOnnx) { Write-Host "  Export requirements   : $onnxRequirements" }
    Write-Host "  Identity marker       : $markerPath"
    Write-Host ''
    Write-Host 'Planned commands:'
    Write-Host "  1. <python-3.12> -B -m venv `"$envFull`""
    Write-Host "  2. `"$envFull\Scripts\python.exe`" -m pip install --no-cache-dir --disable-pip-version-check --no-input --index-url $torchIndex torch==$script:VisionTorchSpec torchvision==$script:VisionTorchvisionSpec"
    Write-Host "  3. `"$envFull\Scripts\python.exe`" -m pip install --no-cache-dir --disable-pip-version-check --no-input -r `"$requirementsPath`" ultralytics==$script:VisionUltralyticsSpec rapidocr-onnxruntime==$script:VisionRapidOcrSpec"
    if ($WithOnnx) { Write-Host "     Install additional export dependencies from $onnxRequirements." }
    Write-Host '  4. Validate Python 3.12, package versions and accelerator identity; write the marker.'
    Write-Host ''
    Write-Host 'No model weights are downloaded. No global packages, registry keys, or PATH changes are made.'
}

$directoryExists = Test-Path -LiteralPath $envFull -PathType Container
$fileAtPath = Test-Path -LiteralPath $envFull -PathType Leaf
if ($fileAtPath) {
    throw "The requested environment path is a file, not a directory: $envFull"
}

if ($directoryExists) {
    if (Test-Path -LiteralPath $markerPath -PathType Leaf) {
        $marker = Read-VisionMarker -EnvDir $envFull
        if ([string]$marker.accelerator -ne $Accelerator) {
            throw "Existing environment uses accelerator '$($marker.accelerator)', not '$Accelerator'. Use a new -EnvDir instead of modifying this environment."
        }
        if ($DryRun) {
            $interpreterPath = Join-Path $envFull 'Scripts\python.exe'
            if (-not (Test-Path -LiteralPath $interpreterPath -PathType Leaf)) {
                throw "The recorded Python interpreter is missing: $interpreterPath"
            }
            Write-Host 'Dry run only: existing environment marker found; no files or packages will be changed.'
            Write-Host "  Environment directory : $envFull"
            Write-Host "  Accelerator           : $($marker.accelerator)"
            Write-Host "  Python                : $($marker.python)"
            Write-Host "  torch                 : $($script:VisionTorchSpec) ($($marker.accelerator))"
            Write-Host "  torchvision           : $($script:VisionTorchvisionSpec)"
            Write-Host "  ultralytics           : $($script:VisionUltralyticsSpec)"
            Write-Host "  rapidocr-onnxruntime  : $($script:VisionRapidOcrSpec)"
            Write-Host '  Real run behavior     : validate the installed interpreter and package metadata, then exit without installing.'
            exit 0
        }

        $verified = Assert-VisionEnvironment -EnvDir $envFull -ExpectedAccelerator $Accelerator
        Assert-VisionOnnxExport -Interpreter $verified.Interpreter
        Write-Host 'Existing vision environment verified; no packages were installed or changed.'
        Write-Host "  Environment directory : $($verified.EnvDir)"
        Write-Host "  Interpreter           : $($verified.Interpreter)"
        Write-Host "  Python                : $($verified.Probe.major).$($verified.Probe.minor).$($verified.Probe.micro)"
        Write-Host "  Accelerator           : $($verified.Accelerator)"
        Write-Host "  torch                 : $($verified.Packages.torch)"
        Write-Host "  torchvision           : $($verified.Packages.torchvision)"
        Write-Host "  ultralytics           : $($verified.Packages.ultralytics)"
        Write-Host "  rapidocr-onnxruntime  : $($verified.Packages.'rapidocr-onnxruntime')"
        exit 0
    }

    $firstEntry = @(Get-ChildItem -LiteralPath $envFull -Force -ErrorAction Stop | Select-Object -First 1)
    if ($firstEntry.Count -gt 0) {
        throw "The directory already contains files but has no valid Meridian vision marker: $envFull. Refusing to overwrite or reuse a user environment; choose a new -EnvDir."
    }
}

$requirementsPresent = Test-Path -LiteralPath $requirementsPath -PathType Leaf

if ($DryRun) {
    $pythonDisplay = 'not resolved'
    try {
        $candidatePython = Find-VisionPython312 -ExplicitPath $Python
        $pythonDisplay = "$($candidatePython.Executable) (Python $($candidatePython.Version))"
    }
    catch {
        $pythonDisplay = "not resolved ($($_.Exception.Message))"
    }
    Show-VisionSetupPlan -PythonDisplay $pythonDisplay -RequirementsPresent $requirementsPresent
    exit 0
}

if ($WithOnnx -and -not (Test-Path -LiteralPath $onnxRequirements -PathType Leaf)) {
    throw "Missing ONNX export requirements: $onnxRequirements"
}
if (-not $requirementsPresent) {
    throw "Missing runtime requirements file: $requirementsPath. This file is required before creating the isolated environment."
}

$basePython = Find-VisionPython312 -ExplicitPath $Python
$torchIndex = Get-VisionTorchIndexUrl -Accelerator $Accelerator

if (-not $directoryExists) {
    [void][System.IO.Directory]::CreateDirectory($envFull)
}

Write-Host "Creating isolated vision environment in: $envFull"
Write-Host "Base Python: $($basePython.Executable) (Python $($basePython.Version))"
Write-Host "Accelerator: $Accelerator ($torchIndex)"
try {
    Invoke-VisionTool -FilePath $basePython.Executable -Arguments @('-B', '-m', 'venv', $envFull)
}
catch {
    throw "Could not create the isolated environment in '$envFull'. The directory was left untouched apart from venv output. Choose a new -EnvDir after resolving the error. $($_.Exception.Message)"
}

$envPython = Join-Path $envFull 'Scripts\python.exe'
if (-not (Test-Path -LiteralPath $envPython -PathType Leaf)) {
    throw "Environment creation did not produce the expected interpreter: $envPython"
}

Write-Host 'Installing pinned PyTorch wheels into the isolated environment...'
try {
    Invoke-VisionTool -FilePath $envPython -Arguments @(
        '-I', '-B', '-m', 'pip', 'install',
        '--no-cache-dir', '--disable-pip-version-check', '--no-input',
        '--index-url', $torchIndex,
        "torch==$($script:VisionTorchSpec)",
        "torchvision==$($script:VisionTorchvisionSpec)"
    )

    Write-Host 'Installing the vision runtime requirements into the isolated environment...'
    Invoke-VisionTool -FilePath $envPython -Arguments @(
        '-I', '-B', '-m', 'pip', 'install',
        '--no-cache-dir', '--disable-pip-version-check', '--no-input',
        '-r', $requirementsPath,
        "ultralytics==$($script:VisionUltralyticsSpec)",
        "rapidocr-onnxruntime==$($script:VisionRapidOcrSpec)"
    )
    if ($WithOnnx) {
        Invoke-VisionTool -FilePath $envPython -Arguments @(
            '-I', '-B', '-m', 'pip', 'install',
            '--no-cache-dir', '--disable-pip-version-check', '--no-input',
            '-r', $onnxRequirements
        )
        Assert-VisionOnnxExport -Interpreter $envPython
    }
}
catch {
    throw "Package installation failed. The incomplete environment has no identity marker and will never be overwritten automatically; choose a new -EnvDir or remove it yourself after inspection. $($_.Exception.Message)"
}

Write-Host 'Validating the installed environment identity...'
$probe = Get-VisionRuntimeProbe -Interpreter $envPython
Assert-VisionProbeIdentity -Probe $probe -Accelerator $Accelerator -ExpectedPrefix $envFull -Context "New vision environment at $envFull"
Write-VisionMarker -EnvDir $envFull -Accelerator $Accelerator

Write-Host ''
Write-Host 'Isolated vision environment is ready.'
Write-Host "  Environment directory : $envFull"
Write-Host "  Interpreter           : $envPython"
Write-Host "  torch                 : $($probe.packages.torch)"
Write-Host "  torchvision           : $($probe.packages.torchvision)"
Write-Host "  ultralytics           : $($probe.packages.ultralytics)"
Write-Host "  rapidocr-onnxruntime  : $($probe.packages.'rapidocr-onnxruntime')"
Write-Host ''
Write-Host 'Start a vision-enabled Meridian build explicitly with:'
Write-Host "  powershell -NoProfile -ExecutionPolicy Bypass -File `"$PSScriptRoot\start-meridian.ps1`" -EnvDir `"$envFull`" -Meridian `"<path-to-new-Meridian.exe>`""
