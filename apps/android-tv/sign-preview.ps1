# Sign a local sideload build. Private material stays in this Windows profile.
param(
    [string]$Output = (Join-Path $PSScriptRoot 'app\build\outputs\apk\release\Meridian-TV.apk')
)
$ErrorActionPreference = 'Stop'
$inputApk = Join-Path $PSScriptRoot 'app\build\outputs\apk\release\app-release-unsigned.apk'
if (!(Test-Path -LiteralPath $inputApk)) { throw 'Build :app:assembleRelease first.' }
if (Test-Path -LiteralPath $Output) { throw 'Choose a new output file.' }
$tools = Join-Path $env:ANDROID_HOME 'build-tools\35.0.0'
$signer = Join-Path $tools 'apksigner.bat'
$keytool = Join-Path $env:JAVA_HOME 'bin\keytool.exe'
if (!(Test-Path -LiteralPath $signer) -or !(Test-Path -LiteralPath $keytool)) {
    throw 'Set ANDROID_HOME and JAVA_HOME first.'
}
$dir = Join-Path $env:LOCALAPPDATA 'MeridianBuild\signing'
$key = Join-Path $dir 'tv-preview.p12'
$credential = Join-Path $dir 'tv-preview.dpapi'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
if ((Test-Path -LiteralPath $key) -and !(Test-Path -LiteralPath $credential)) {
    throw 'The matching signing credential is missing. Restore it before continuing.'
}
if (!(Test-Path -LiteralPath $credential)) {
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    $secret = ConvertTo-SecureString ([Convert]::ToBase64String($bytes)) -AsPlainText -Force
    ConvertFrom-SecureString $secret | Set-Content -LiteralPath $credential -Encoding ascii -NoNewline
}
$secret = ConvertTo-SecureString (Get-Content -LiteralPath $credential -Raw)
try {
    $env:MERIDIAN_SIGN_TEMP = [Net.NetworkCredential]::new('', $secret).Password
    if (!(Test-Path -LiteralPath $key)) {
        & $keytool -genkeypair -keystore $key -storetype PKCS12 -alias meridian-tv-preview -keyalg RSA -keysize 3072 -validity 10000 -dname 'CN=Meridian TV Local Preview' -storepass:env MERIDIAN_SIGN_TEMP
        if ($LASTEXITCODE) { throw 'Local keystore initialization failed.' }
    }
    & $signer sign --ks $key --ks-key-alias meridian-tv-preview --ks-pass env:MERIDIAN_SIGN_TEMP --out $Output $inputApk
    if ($LASTEXITCODE) { throw 'Signing failed.' }
} finally {
    Remove-Item Env:MERIDIAN_SIGN_TEMP -ErrorAction SilentlyContinue
}
& $signer verify --verbose $Output
if ($LASTEXITCODE) { throw 'APK verification failed.' }
