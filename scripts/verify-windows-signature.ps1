$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$file = [string]$env:MERIDIAN_VERIFY_FILE
$expectedThumbprint = ([string]$env:MERIDIAN_WINDOWS_CERT_THUMBPRINT).Trim()
if ([string]::IsNullOrWhiteSpace($file) -or [string]::IsNullOrWhiteSpace($expectedThumbprint)) {
    throw 'Missing signature verification inputs.'
}

Add-Type -AssemblyName System.Security

$sha256Oid = '2.16.840.1.101.3.4.2.1'
$rfc3161Oid = '1.3.6.1.4.1.311.3.3.1'

function Read-Asn1Element([byte[]]$bytes, [int]$offset) {
    if ($offset + 2 -gt $bytes.Length) { throw 'Invalid DER data.' }
    $header = 2
    if (($bytes[$offset + 1] -band 0x80) -eq 0) {
        $length = [int]$bytes[$offset + 1]
    } else {
        $count = [int]($bytes[$offset + 1] -band 0x7F)
        if ($count -le 0 -or $count -gt 4 -or $offset + 2 + $count -gt $bytes.Length) {
            throw 'Invalid DER length.'
        }
        $length = 0
        for ($i = 0; $i -lt $count; $i++) {
            $length = ($length -shl 8) -bor [int]$bytes[$offset + 2 + $i]
        }
        $header += $count
    }
    $total = $header + $length
    if ($total -le $header -or $offset + $total -gt $bytes.Length) {
        throw 'Invalid DER element.'
    }
    $result = New-Object byte[] $total
    [Array]::Copy($bytes, $offset, $result, 0, $total)
    return ,$result
}

function Get-SignedCmsDigest([byte[]]$der) {
    $cms = New-Object Security.Cryptography.Pkcs.SignedCms
    $cms.Decode($der)
    if ($cms.SignerInfos.Count -ne 1) {
        throw 'Expected one signer.'
    }
    $signer = $cms.SignerInfos[0]
    $signerDigest = $signer.DigestAlgorithm.Value
    if ($signerDigest -ne $sha256Oid) {
        throw 'Signature digest is not SHA256.'
    }
    $timestampDigest = $null
    foreach ($attribute in $signer.UnsignedAttributes) {
        if ($attribute.Oid.Value -eq $rfc3161Oid -and $attribute.Values.Count -eq 1) {
            $tokenDer = $attribute.Values[0].RawData
            $timestampCms = New-Object Security.Cryptography.Pkcs.SignedCms
            $timestampCms.Decode($tokenDer)
            if ($timestampCms.SignerInfos.Count -ne 1) {
                throw 'Expected one timestamp signer.'
            }
            $timestampDigest = $timestampCms.SignerInfos[0].DigestAlgorithm.Value
        }
    }
    if ($timestampDigest -ne $sha256Oid) {
        throw 'Missing RFC3161 SHA256 timestamp.'
    }
    return [pscustomobject]@{
        digest = 'SHA256'
        timestampDigest = 'SHA256'
    }
}

function Test-AuthenticodeSha256([string]$path) {
    $signature = Get-AuthenticodeSignature -LiteralPath $path
    if ($signature.Status -ne [System.Management.Automation.SignatureStatus]::Valid) {
        throw 'Signature is not trusted and valid.'
    }
    if ($signature.SignatureType -ne [System.Management.Automation.SignatureType]::Authenticode) {
        throw 'Expected an embedded Authenticode signature.'
    }
    if ($null -eq $signature.SignerCertificate -or $null -eq $signature.TimeStamperCertificate) {
        throw 'Missing signer or timestamp certificate.'
    }
    if (-not [String]::Equals(
        $signature.SignerCertificate.Thumbprint,
        $expectedThumbprint,
        [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Signer certificate does not match.'
    }

    $bytes = [IO.File]::ReadAllBytes($path)
    if ($bytes.Length -lt 0x40 -or $bytes[0] -ne 0x4D -or $bytes[1] -ne 0x5A) {
        throw 'Not a PE file.'
    }
    $peOffset = [BitConverter]::ToInt32($bytes, 0x3C)
    if ($peOffset -lt 0 -or $peOffset + 24 + 96 -gt $bytes.Length) {
        throw 'Invalid PE header.'
    }
    if ($bytes[$peOffset] -ne 0x50 -or $bytes[$peOffset + 1] -ne 0x45) {
        throw 'Invalid PE signature.'
    }
    $optionalOffset = $peOffset + 24
    $magic = [BitConverter]::ToUInt16($bytes, $optionalOffset)
    if ($magic -eq 0x20B) {
        $dataDirectories = $optionalOffset + 112
    } elseif ($magic -eq 0x10B) {
        $dataDirectories = $optionalOffset + 96
    } else {
        throw 'Unsupported PE optional header.'
    }
    $securityEntry = $dataDirectories + 32
    if ($securityEntry + 8 -gt $bytes.Length) {
        throw 'Missing PE security directory.'
    }
    $securityOffset = [int64][BitConverter]::ToUInt32($bytes, $securityEntry)
    $securitySize = [int64][BitConverter]::ToUInt32($bytes, $securityEntry + 4)
    if ($securityOffset -le 0 -or $securitySize -lt 16 -or $securityOffset + $securitySize -gt $bytes.Length) {
        throw 'Invalid PE security directory.'
    }

    $cursor = $securityOffset
    $end = $securityOffset + $securitySize
    $verified = $false
    while ($cursor + 8 -le $end) {
        $length = [int64][BitConverter]::ToUInt32($bytes, [int]$cursor)
        $certificateType = [BitConverter]::ToUInt16($bytes, [int]$cursor + 6)
        if ($length -lt 8 -or $cursor + $length -gt $end) {
            throw 'Invalid WIN_CERTIFICATE entry.'
        }
        if ($certificateType -eq 2) {
            $raw = New-Object byte[] ($length - 8)
            [Array]::Copy($bytes, [int]$cursor + 8, $raw, 0, $raw.Length)
            $der = Read-Asn1Element $raw 0
            $digest = Get-SignedCmsDigest $der
            if ($digest.digest -eq 'SHA256' -and $digest.timestampDigest -eq 'SHA256') {
                $verified = $true
                break
            }
        }
        $step = ($length + 7) -band (-8)
        if ($step -le 0) { throw 'Invalid WIN_CERTIFICATE alignment.' }
        $cursor += $step
    }
    if (-not $verified) {
        throw 'No SHA256 Authenticode signature with a SHA256 timestamp was found.'
    }
}

Test-AuthenticodeSha256 $file
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
[Console]::Out.Write('{"valid":true,"digest":"SHA256","timestampDigest":"SHA256"}')
