#Requires -Version 5.1
<#
.SYNOPSIS
    Meridian Windows release 打包脚本。

.DESCRIPTION
    1. 先结束正在运行的 Meridian 进程（meridian-desktop / meridian-server / meridian*），
       避免 release 可执行文件被占用导致链接失败。
    2. 构建前端（tsc + vite build）、服务端 release 可执行文件与桌面端（Tauri NSIS 安装包）。
    3. 汇集产物到 dist\Meridian-<version>-windows-<arch>\，生成 SHA256SUMS.txt 与 zip 包。

.PARAMETER SkipInstall
    跳过 `pnpm install --frozen-lockfile`。

.PARAMETER SkipServer
    跳过独立的 `meridian-server.exe` 构建与打包（只打桌面端）。

.PARAMETER SkipDesktop
    跳过桌面端 `pnpm build:desktop` 与安装包打包（只打服务端）。

.PARAMETER RunTests
    构建前运行 Rust 测试（workspace + 桌面端）。默认不跑以加快打包。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package-release.ps1

.EXAMPLE
    pnpm package:release
#>
[CmdletBinding()]
param(
    [switch]$SkipInstall,
    [switch]$SkipServer,
    [switch]$SkipDesktop,
    [switch]$RunTests
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$DistRoot = Join-Path $RepoRoot 'dist'

function Write-Step {
    param([string]$Message)
    Write-Host ""
    Write-Host "==> $Message" -ForegroundColor Cyan
}

function Stop-MeridianProcesses {
    Write-Step '结束正在运行的 Meridian 进程'
    $stopped = 0
    $targets = Get-Process -ErrorAction SilentlyContinue | Where-Object {
        $_.ProcessName -like 'meridian*'
    }
    foreach ($proc in @($targets)) {
        if ($null -eq $proc) { continue }
        $name = $proc.ProcessName
        $id = $proc.Id
        Write-Host "  结束进程 $name (PID $id) ..."
        try {
            $proc.Refresh()
            if ($proc.HasExited) { continue }
        } catch {
            continue
        }
        & taskkill.exe /PID $id /T /F *> $null
        if ($LASTEXITCODE -ne 0) {
            Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
        }
        $stopped += 1
    }

    if ($stopped -gt 0) {
        for ($i = 0; $i -lt 15; $i++) {
            $remaining = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
                $_.ProcessName -like 'meridian*'
            })
            if ($remaining.Count -eq 0) { break }
            Start-Sleep -Milliseconds 300
        }
    }

    $remaining = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
        $_.ProcessName -like 'meridian*'
    })
    if ($remaining.Count -gt 0) {
        $names = ($remaining | ForEach-Object { "$($_.ProcessName) (PID $($_.Id))" }) -join ', '
        throw "以下 Meridian 进程仍在运行，无法继续打包：$names"
    }
    if ($stopped -eq 0) {
        Write-Host '  没有发现运行中的 Meridian 进程。'
    } else {
        Write-Host "  已结束 $stopped 个进程。"
    }
}

function Invoke-Checked {
    param(
        [string]$Label,
        [scriptblock]$Action
    )
    Write-Step $Label
    $global:LASTEXITCODE = 0
    & $Action
    if ($LASTEXITCODE -ne 0) {
        throw "$Label 失败（退出码 $LASTEXITCODE）"
    }
}

function Find-RequiredFile {
    param(
        [string]$Path,
        [string]$Label
    )
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "找不到$Label：$Path"
    }
    return $Path
}

$isWindows = ($env:OS -eq 'Windows_NT')
if (-not $isWindows) {
    throw '此打包脚本当前仅支持 Windows（NSIS 安装包与 .exe 产物）。'
}

foreach ($tool in @('pnpm', 'cargo')) {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
        throw "找不到构建工具 $tool，请先安装并加入 PATH。"
    }
}

$tauriConfigPath = Join-Path $RepoRoot 'apps\desktop\src-tauri\tauri.conf.json'
$packageJsonPath = Join-Path $RepoRoot 'package.json'
$version = '0.0.0'
if (Test-Path -LiteralPath $tauriConfigPath) {
    $tauriConfigText = [System.IO.File]::ReadAllText($tauriConfigPath, [System.Text.Encoding]::UTF8)
    $tauriConfig = $tauriConfigText | ConvertFrom-Json
    if ($null -ne $tauriConfig.version -and "$($tauriConfig.version)" -ne '') {
        $version = "$($tauriConfig.version)"
    }
} elseif (Test-Path -LiteralPath $packageJsonPath) {
    $packageJsonText = [System.IO.File]::ReadAllText($packageJsonPath, [System.Text.Encoding]::UTF8)
    $packageJson = $packageJsonText | ConvertFrom-Json
    if ($null -ne $packageJson.version -and "$($packageJson.version)" -ne '') {
        $version = "$($packageJson.version)"
    }
}

$arch = switch ($env:PROCESSOR_ARCHITECTURE) {
    'ARM64' { 'arm64' }
    'x86'   { 'x86' }
    default { 'x64' }
}

$packageName = "Meridian-$version-windows-$arch"
$StageDir = Join-Path $DistRoot $packageName
$ZipPath = Join-Path $DistRoot "$packageName.zip"

Write-Host "Meridian release 打包" -ForegroundColor Green
Write-Host "  仓库目录 : $RepoRoot"
Write-Host "  版本     : $version"
Write-Host "  平台     : windows-$arch"

Push-Location $RepoRoot
try {
    # 必须在任何构建/复制之前停止正在运行的程序，否则 release exe 会被占用。
    Stop-MeridianProcesses

    if ($RunTests) {
        Invoke-Checked '运行 Rust workspace 测试' { & cargo test --workspace --exclude meridian-desktop }
        Invoke-Checked '运行桌面端测试' { & cargo test -p meridian-desktop }
    }

    if (-not $SkipInstall) {
        Invoke-Checked '安装前端依赖（pnpm install --frozen-lockfile）' {
            & pnpm install --frozen-lockfile
        }
    }

    Invoke-Checked '构建前端（typecheck + vite build）' {
        & pnpm build:web
    }

    $serverExe = Join-Path $RepoRoot 'target\release\meridian-server.exe'
    if (-not $SkipServer) {
        Invoke-Checked '构建服务端 release（meridian-server）' {
            & cargo build --release -p meridian-server
        }
        $serverExe = Find-RequiredFile $serverExe '服务端 release 产物'
    }

    $desktopExe = Join-Path $RepoRoot 'target\release\meridian-desktop.exe'
    $installer = $null
    if (-not $SkipDesktop) {
        Invoke-Checked '构建桌面端 release 与 NSIS 安装包（tauri build）' {
            & pnpm build:desktop
        }
        $desktopExe = Find-RequiredFile $desktopExe '桌面端 release 产物'
        $nsisDir = Join-Path $RepoRoot 'target\release\bundle\nsis'
        if (Test-Path -LiteralPath $nsisDir) {
            $installer = Get-ChildItem -LiteralPath $nsisDir -Filter '*setup.exe' -File -ErrorAction SilentlyContinue |
                Sort-Object LastWriteTime -Descending |
                Select-Object -First 1
        }
        if ($null -eq $installer) {
            throw "找不到 NSIS 安装包（$nsisDir\*setup.exe）。"
        }
        $installer = $installer.FullName
    }

    if ($SkipServer -and $SkipDesktop) {
        throw 'SkipServer 与 SkipDesktop 不能同时使用，否则没有可打包产物。'
    }

    Write-Step "汇集产物到 $StageDir"
    if (Test-Path -LiteralPath $StageDir) {
        Remove-Item -LiteralPath $StageDir -Recurse -Force
    }
    if (Test-Path -LiteralPath $ZipPath) {
        Remove-Item -LiteralPath $ZipPath -Force
    }
    New-Item -ItemType Directory -Path $StageDir -Force | Out-Null

    if (-not $SkipServer) {
        Copy-Item -LiteralPath $serverExe -Destination (Join-Path $StageDir 'meridian-server.exe') -Force
    }
    if (-not $SkipDesktop) {
        Copy-Item -LiteralPath $desktopExe -Destination (Join-Path $StageDir 'meridian-desktop.exe') -Force
        Copy-Item -LiteralPath $installer -Destination (Join-Path $StageDir (Split-Path $installer -Leaf)) -Force
    }

    $ytDlp = Join-Path $RepoRoot 'resources\bin\yt-dlp.exe'
    if (Test-Path -LiteralPath $ytDlp -PathType Leaf) {
        $binDir = Join-Path $StageDir 'resources\bin'
        New-Item -ItemType Directory -Path $binDir -Force | Out-Null
        Copy-Item -LiteralPath $ytDlp -Destination (Join-Path $binDir 'yt-dlp.exe') -Force
    }

    $readme = Join-Path $RepoRoot 'README.md'
    if (Test-Path -LiteralPath $readme -PathType Leaf) {
        Copy-Item -LiteralPath $readme -Destination (Join-Path $StageDir 'README.md') -Force
    }

    $usage = @"
Meridian $version · Windows $arch 发布包
==================================================

桌面端：
  1. 双击运行 meridian-desktop.exe；或运行安装程序 Meridian_${version}_${arch}-setup.exe 安装。
  2. 首次启动共享目录默认为 文档\Meridian Space；可在「设置与系统 → 共享空间」中更改共享目录。
     若检测到旧版 lan-files 数据，会首次自动迁移历史、档案与文件关联；旧下载文件所在磁盘根（如 E:\）会被自动采用为共享目录。
  3. 下载设置的「选择…」可直接选择本机任意文件夹：共享空间外的目录会自动设为新的共享目录并作为保存目录。
  4. 本机（loopback）可访问全部路径：文件页点击「位置」可浏览本机磁盘、根目录、个人目录与共享路径。
  5. 「设置与系统 → 共享空间」可配置「远程可访问路径」：其他网络环境只能访问主共享目录与这些额外路径；本机仍可访问全部路径。

服务端（Web / 局域网共享）：
  .\meridian-server.exe --root "D:\你的共享目录" --data-dir "D:\meridian-data"

  局域网访问（强烈建议设置访问令牌）：
  .\meridian-server.exe --root "D:\你的共享目录" --data-dir "D:\meridian-data" --host 0.0.0.0 --port 9001 --token "请换成一串足够长的随机令牌"

  - 数据目录必须位于共享目录之外；不存在的下载子目录会在下载时按需创建。
  - 本机 loopback 请求可访问全部路径；其他网络地址仅可访问主共享目录与设置中配置的远程可访问路径。
   - 桌面端可在「设置与系统 → 共享空间」一键开启网络共享（默认端口 9001），并在「授权设备」中按设备管理令牌与二维码（一设备一令牌，可刷新/吊销）。
   - resources\bin\yt-dlp.exe 已随服务端包附带（资源目录相对于工作目录或可执行文件祖先目录查找）。
   - 音视频合并与下载完整性校验需要 ffmpeg / ffprobe；缺失时可在「设置与系统 → 媒体工具」点击「下载缺失工具」自动下载到数据目录 tools\bin 并立即启用。
  - 资料库首页先按分类（全部/视频/图片/音频/其他）展示；旧数据首次启动自动迁移。
  - macOS 版本请在 macOS 主机执行 `pnpm package:release:mac`（scripts/package-release-macos.sh）生成 .app / .dmg 与 zip。
"@
    Set-Content -LiteralPath (Join-Path $StageDir '使用说明.txt') -Value $usage -Encoding UTF8

    Write-Step '生成 SHA256SUMS.txt'
    $hashFiles = Get-ChildItem -LiteralPath $StageDir -Recurse -File |
        Where-Object { $_.Name -ne 'SHA256SUMS.txt' } |
        Sort-Object FullName
    $hashLines = foreach ($file in $hashFiles) {
        $relative = $file.FullName.Substring($StageDir.Length + 1).Replace('\', '/')
        $hash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        "$hash  $relative"
    }
    $manifestPath = Join-Path $StageDir 'SHA256SUMS.txt'
    [System.IO.File]::WriteAllLines(
        $manifestPath,
        [string[]]@($hashLines),
        (New-Object System.Text.UTF8Encoding($false))
    )

    Write-Step '生成 zip 压缩包'
    Compress-Archive -Path $StageDir -DestinationPath $ZipPath -CompressionLevel Optimal -Force
    $zip = Find-RequiredFile $ZipPath 'zip 压缩包'

    Write-Host ""
    Write-Host "打包完成：" -ForegroundColor Green
    Write-Host "  目录：$StageDir"
    Write-Host "  压缩包：$zip（$([math]::Round((Get-Item -LiteralPath $zip).Length / 1MB, 2)) MiB）"
    Get-ChildItem -LiteralPath $StageDir -File | Sort-Object Name | ForEach-Object {
        Write-Host ("  - {0} ({1} bytes)" -f $_.Name, $_.Length)
    }
    if (Test-Path -LiteralPath (Join-Path $StageDir 'resources\bin\yt-dlp.exe')) {
        Write-Host '  - resources\bin\yt-dlp.exe'
    }
} finally {
    Pop-Location
}
