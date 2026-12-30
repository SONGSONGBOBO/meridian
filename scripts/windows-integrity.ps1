param(
    [Parameter(Mandatory = $true)]
    [string]$EncodedPathsB64
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class MeridianWindowsIntegrity
{
    private const int SE_FILE_OBJECT = 1;
    private const uint LABEL_SECURITY_INFORMATION = 0x10;
    private const uint SDDL_REVISION_1 = 1;

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    private static extern uint GetNamedSecurityInfoW(
        string pObjectName,
        int ObjectType,
        uint SecurityInfo,
        IntPtr ppsidOwner,
        IntPtr ppsidGroup,
        IntPtr ppdacl,
        IntPtr ppsacl,
        out IntPtr ppSecurityDescriptor);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool ConvertSecurityDescriptorToStringSecurityDescriptorW(
        IntPtr SecurityDescriptor,
        uint RequestedStringSDRevision,
        uint SecurityInformation,
        out IntPtr StringSecurityDescriptor,
        out uint StringSecurityDescriptorLen);

    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr hMem);

    public static string GetLabelSddl(string path)
    {
        IntPtr descriptor = IntPtr.Zero;
        uint error = GetNamedSecurityInfoW(
            path,
            SE_FILE_OBJECT,
            LABEL_SECURITY_INFORMATION,
            IntPtr.Zero,
            IntPtr.Zero,
            IntPtr.Zero,
            IntPtr.Zero,
            out descriptor);
        if (error != 0)
        {
            throw new Win32Exception((int)error);
        }

        IntPtr sddl = IntPtr.Zero;
        uint sddlLength = 0;
        try
        {
            if (!ConvertSecurityDescriptorToStringSecurityDescriptorW(
                descriptor,
                SDDL_REVISION_1,
                LABEL_SECURITY_INFORMATION,
                out sddl,
                out sddlLength))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            return Marshal.PtrToStringUni(sddl) ?? String.Empty;
        }
        finally
        {
            if (sddl != IntPtr.Zero)
            {
                LocalFree(sddl);
            }
            if (descriptor != IntPtr.Zero)
            {
                LocalFree(descriptor);
            }
        }
    }
}
'@

$json = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($EncodedPathsB64))
$paths = $json | ConvertFrom-Json
if ($null -eq $paths) {
    throw 'No paths supplied.'
}
$paths = @($paths)
if ($paths.Count -eq 0) {
    throw 'No paths supplied.'
}

$rows = foreach ($path in $paths) {
    [pscustomobject]@{
        sddl = [MeridianWindowsIntegrity]::GetLabelSddl([string]$path)
    }
}

[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
[Console]::Out.Write((@($rows) | ConvertTo-Json -Compress -Depth 3))
