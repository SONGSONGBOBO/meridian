param(
    [Parameter(Mandatory = $true)][int]$TargetPid,
    [int]$IntervalMs = 150,
    [Parameter(Mandatory = $true)][string]$OutFile
)

$sw = [System.Diagnostics.Stopwatch]::StartNew()
$writer = [System.IO.StreamWriter]::new($OutFile, $false, [System.Text.UTF8Encoding]::new($false))
$writer.AutoFlush = $true
$writer.WriteLine('elapsed_ms,working_set_bytes,private_bytes,cpu_seconds,threads,handles')
try {
    while ($true) {
        $p = Get-Process -Id $TargetPid -ErrorAction Stop
        $line = '{0},{1},{2},{3},{4},{5}' -f $sw.ElapsedMilliseconds, $p.WorkingSet64, $p.PrivateMemorySize64, $p.CPU, $p.Threads.Count, $p.HandleCount
        $writer.WriteLine($line)
        Start-Sleep -Milliseconds $IntervalMs
    }
} catch {
    # Target process exited.
} finally {
    $writer.Close()
}
