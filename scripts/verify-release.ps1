#Requires -Version 5.1
# Read-only: only a complete, unchanged distribution may be replaced or retired.
[CmdletBinding()]
param([Parameter(Mandatory = $true)][string]$Package)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Assert-PlainReleaseItem([System.IO.FileSystemInfo]$Item) {
    if ($Item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Linked release path: $($Item.FullName)"
    }
}

function Get-DistributionDigest([System.IO.Stream]$Stream) {
    try {
        return [BitConverter]::ToString($sha.ComputeHash($Stream)).Replace('-', '').ToLowerInvariant()
    } finally {
        $Stream.Dispose()
    }
}

$directory = Get-Item -LiteralPath $Package -Force
if (-not $directory.PSIsContainer) { throw 'Package is not a directory' }
for ($ancestor = $directory; $ancestor; $ancestor = $ancestor.Parent) {
    Assert-PlainReleaseItem $ancestor
}
$archive = Get-Item -LiteralPath ($directory.FullName + '.zip') -Force
Assert-PlainReleaseItem $archive
$prefix = $directory.FullName + '\'

# Traverse the disk tree first. Never use a manifest or ZIP path to open files.
$files = @{}
function Read-DistributionTree([System.IO.DirectoryInfo]$Folder) {
    $children = $Folder.GetFileSystemInfos()
    if (-not $children.Length) { throw "Unexpected empty folder: $Folder" }
    foreach ($item in $children) {
        Assert-PlainReleaseItem $item
        if ($item -is [IO.DirectoryInfo]) {
            Read-DistributionTree $item
        } else {
            $relative = $item.FullName.Substring($prefix.Length).Replace('\', '/')
            $files.Add($relative, $item)
        }
    }
}
Read-DistributionTree $directory
if (-not $files.ContainsKey('release.json') -or -not $files.ContainsKey('SHA256SUMS.txt')) {
    throw 'Missing distribution metadata'
}
$metadata = [IO.File]::ReadAllText($files['release.json'].FullName) | ConvertFrom-Json
if ($metadata.name -cne $directory.Name -or -not $metadata.features -or -not $metadata.targets) {
    throw 'Distribution metadata mismatch'
}
$expected = @{}
foreach ($line in [IO.File]::ReadAllLines($files['SHA256SUMS.txt'].FullName)) {
    if ($line -cnotmatch '^([0-9a-f]{64})  (.+)$') { throw 'Malformed checksum list' }
    $expected.Add($Matches[2], $Matches[1])
}
$sha = [Security.Cryptography.SHA256]::Create()
try {
    $expected.Add('SHA256SUMS.txt', (Get-DistributionDigest ($files['SHA256SUMS.txt'].OpenRead())))
    if ($files.Count -ne $expected.Count) { throw 'Unexpected local files or missing distribution files' }
    $zip = [IO.Compression.ZipFile]::OpenRead($archive.FullName)
    try {
        $zipPrefix = $directory.Name + '/'
        foreach ($entry in $zip.Entries) {
            $key = $entry.FullName.Replace('\', '/')
            if (-not $key.StartsWith($zipPrefix, [StringComparison]::Ordinal)) { throw 'Unexpected ZIP root' }
            $key = $key.Substring($zipPrefix.Length)
            $file = $files[$key]
            if (-not $file -or $file.Length -ne $entry.Length -or -not $expected.ContainsKey($key)) {
                throw "Unexpected or changed archive entry: $key"
            }
            if ((Get-DistributionDigest ($file.OpenRead())) -cne $expected[$key] -or
                (Get-DistributionDigest ($entry.Open())) -cne $expected[$key]) {
                throw "Distribution checksum mismatch: $key"
            }
            $expected.Remove($key)
        }
        if ($expected.Count) { throw 'Incomplete distribution archive' }
    } finally {
        $zip.Dispose()
    }
} finally {
    $sha.Dispose()
}
# Let Node compare final paths, including executables launched through a junction.
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$running = foreach ($process in Get-Process -Name meridian-desktop,meridian-server,meridian-vision-burn -ErrorAction SilentlyContinue) {
    if ($process.Path) { $process.Path }
}
[Console]::Write((ConvertTo-Json -InputObject @($running) -Compress))
