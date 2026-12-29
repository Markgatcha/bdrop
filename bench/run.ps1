<#
bdrop benchmark harness (seam S7).

Builds the release binary (unless -Bdrop is given), starts a loopback daemon
per measurement, runs `bdrop send`, verifies the received bytes with an
independent BLAKE3 implementation (Python `blake3`), and writes
bench/results.json.

Measurements:
  * 1 GiB loopback send, --streams 1 / 4 (default) / 8, TLS on (default) and
    --no-tls, repeated -Runs times each;
  * resume after interrupt: kill the client mid-send, re-send, assert the
    resumed run skips the chunks the server already held and the received
    file matches;
  * dedup: re-send a completed 1 GiB file, assert the dedup short-circuit;
  * zstd: 32 MiB log-like text with --compress zstd, wire bytes vs original;
  * JPEG XL: a real JPEG with --compress auto, wire bytes vs original and a
    bit-exact received JPEG (manifest compression == jxl).

All test data, daemon state and receive dirs live under -WorkDir (default
%TEMP%\bdrop-bench, i.e. on C: on this laptop; D: is a slow USB drive). The
work dir is removed at the end unless -KeepWork is passed.

Usage (from the repo root):
  powershell -NoProfile -ExecutionPolicy Bypass -File bench\run.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File bench\run.ps1 -Runs 3 -Jpeg C:\path\photo.jpg
#>
param(
    [string]$Bdrop = "",
    [string]$WorkDir = "",
    [string]$ResultsPath = "",
    [int]$Runs = 3,
    [int]$BasePort = 17781,
    [string]$Jpeg = "",
    [switch]$KeepWork
)

$ErrorActionPreference = "Stop"
$script:RepoRoot = Split-Path -Parent $PSScriptRoot
if (-not $WorkDir) { $WorkDir = Join-Path $env:TEMP "bdrop-bench" }
$WorkDir = [System.IO.Path]::GetFullPath($WorkDir)
if (-not $ResultsPath) { $ResultsPath = Join-Path $PSScriptRoot "results.json" }
$ResultsPath = [System.IO.Path]::GetFullPath($ResultsPath)
$script:FilesDir = Join-Path $WorkDir "files"
$script:LogsDir = Join-Path $WorkDir "logs"
$script:StateDir = Join-Path $WorkDir "state"
$script:RecvDir = Join-Path $WorkDir "recv"
$script:NextPort = $BasePort
$script:Results = New-Object System.Collections.ArrayList
$script:Failures = New-Object System.Collections.ArrayList

New-Item -ItemType Directory -Force -Path $WorkDir, $script:FilesDir, $script:LogsDir | Out-Null

function Quote-Arg {
    param([string]$a)
    if ($a -match '[\s"]') {
        return '"' + ($a -replace '"', '\"') + '"'
    }
    return $a
}

function Invoke-Exe {
    param(
        [string]$Exe,
        [string[]]$ArgList,
        [int]$TimeoutMs = 0,
        [string]$WorkingDir = ""
    )
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $Exe
    $psi.Arguments = (($ArgList | ForEach-Object { Quote-Arg $_ }) -join ' ')
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    if ($WorkingDir -ne "") { $psi.WorkingDirectory = $WorkingDir }
    $p = New-Object System.Diagnostics.Process
    $p.StartInfo = $psi
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    [void]$p.Start()
    $outTask = $p.StandardOutput.ReadToEndAsync()
    $errTask = $p.StandardError.ReadToEndAsync()
    if ($TimeoutMs -gt 0) {
        if (-not $p.WaitForExit($TimeoutMs)) {
            try { $p.Kill() } catch { }
            throw "timeout after $TimeoutMs ms: $Exe $($psi.Arguments)"
        }
    } else {
        $p.WaitForExit()
    }
    $sw.Stop()
    $out = $outTask.Result
    $err = $errTask.Result
    return [pscustomobject]@{
        ExitCode = $p.ExitCode
        StdOut   = $out
        StdErr   = $err
        WallMs   = [int]$sw.ElapsedMilliseconds
    }
}

function Reset-Dir {
    param([string]$Path)
    for ($i = 0; $i -lt 30; $i++) {
        if (-not (Test-Path $Path)) { break }
        try {
            Remove-Item -Recurse -Force -ErrorAction Stop $Path
            break
        } catch {
            Start-Sleep -Milliseconds 150
        }
    }
    if (Test-Path $Path) { Remove-Item -Recurse -Force $Path }
    New-Item -ItemType Directory -Force -Path $Path | Out-Null
}

function Remove-FileRetry {
    param([string]$Path)
    if (-not (Test-Path $Path)) { return }
    for ($i = 0; $i -lt 30; $i++) {
        try {
            Remove-Item -Force -ErrorAction Stop $Path
            return
        } catch {
            Start-Sleep -Milliseconds 150
        }
    }
    Remove-Item -Force -ErrorAction SilentlyContinue $Path
}

function Start-BdropDaemon {
    param(
        [int]$Port,
        [string]$StateDir,
        [string]$RecvDir,
        [bool]$Tls,
        [string]$Tag
    )
    $argList = @("serve", "--host", "127.0.0.1", "--port", "$Port", "--state", $StateDir, "--dir", $RecvDir, "--no-mdns")
    if (-not $Tls) { $argList += "--no-tls" }
    $outLog = Join-Path $script:LogsDir "$Tag-serve.out.log"
    $errLog = Join-Path $script:LogsDir "$Tag-serve.err.log"
    $argStr = (($argList | ForEach-Object { Quote-Arg $_ }) -join ' ')
    $proc = Start-Process -FilePath $script:BdropExe -ArgumentList $argStr -PassThru -WindowStyle Hidden -RedirectStandardOutput $outLog -RedirectStandardError $errLog
    $deadline = (Get-Date).AddSeconds(20)
    $ready = $false
    while ((Get-Date) -lt $deadline) {
        if ($proc.HasExited) {
            $errText = ""
            if (Test-Path $errLog) { $errText = Get-Content -Raw $errLog }
            throw "daemon exited early (port $Port): $errText"
        }
        $r = Invoke-Exe -Exe $script:BdropExe -ArgList @("info", "127.0.0.1:$Port", "--state", $StateDir) -TimeoutMs 5000
        if ($r.ExitCode -eq 0) { $ready = $true; break }
        Start-Sleep -Milliseconds 100
    }
    if (-not $ready) {
        try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch { }
        throw "daemon did not become ready on port $Port"
    }
    $pairing = Get-Content -Raw (Join-Path $StateDir "pairing.json") | ConvertFrom-Json
    return [pscustomobject]@{
        Proc     = $proc
        Port     = $Port
        StateDir = $StateDir
        RecvDir  = $RecvDir
        Token    = [string]$pairing.token
        OutLog   = $outLog
        ErrLog   = $errLog
    }
}

function Stop-BdropDaemon {
    param($Daemon)
    if ($null -eq $Daemon -or $null -eq $Daemon.Proc) { return }
    try {
        if (-not $Daemon.Proc.HasExited) {
            Stop-Process -Id $Daemon.Proc.Id -Force -ErrorAction SilentlyContinue
            [void]$Daemon.Proc.WaitForExit(5000)
        }
    } catch { }
}

function Get-Transfers {
    param([string]$StateDir)
    $path = Join-Path $StateDir "transfers.json"
    if (-not (Test-Path $path)) { return @() }
    try {
        $doc = Get-Content -Raw $path | ConvertFrom-Json
        return @($doc.transfers)
    } catch {
        return @()
    }
}

function Get-Blake3Hex {
    param([string]$Path)
    $r = Invoke-Exe -Exe $script:PyExe -ArgList @($script:Blake3Script, $Path) -TimeoutMs 300000
    if ($r.ExitCode -ne 0) { throw "blake3 failed for $Path`: $($r.StdErr)" }
    return $r.StdOut.Trim()
}

function Invoke-Send {
    param(
        [string]$File,
        [int]$Port,
        [string]$StateDir,
        [string]$Token,
        [int]$Streams = 0,
        [string]$Compress = "",
        [int]$TimeoutMs = 600000,
        [int]$MaxRetries = 2
    )
    $argList = @("send", $File, "127.0.0.1:$Port", "--state", $StateDir, "--token", $Token)
    if ($Streams -gt 0) { $argList += @("--streams", "$Streams") }
    if ($Compress -ne "") { $argList += @("--compress", $Compress) }
    $attempt = 0
    $totalMs = [int64]0
    $totalWall = [int64]0
    $notes = @()
    while ($true) {
        $r = Invoke-Exe -Exe $script:BdropExe -ArgList $argList -TimeoutMs $TimeoutMs
        $text = ($r.StdOut + "`n" + $r.StdErr)
        $parsed = [ordered]@{
            ExitCode      = $r.ExitCode
            WallMs        = $r.WallMs
            Raw           = $text.Trim()
            Ms            = $null
            Size          = $null
            Chunks        = $null
            Url           = ""
            Id            = ""
            Blake3        = ""
            Compression   = ""
            WireBytes     = $null
            OriginalBytes = $null
            Dedup         = $false
            ResumedChunks = 0
            Retries       = 0
            RetryNote     = ""
        }
        $m = [regex]::Match($text, 'sent .*? \((\d+) bytes, (\d+) chunks\) to (\S+) in (\d+) ms(.*)')
        if ($m.Success) {
            $parsed.Size = [int64]$m.Groups[1].Value
            $parsed.Chunks = [int64]$m.Groups[2].Value
            $parsed.Url = $m.Groups[3].Value
            $parsed.Ms = [int64]$m.Groups[4].Value
            $tail = $m.Groups[5].Value
            if ($tail -match '\[dedup: already on server\]') { $parsed.Dedup = $true }
            $rm = [regex]::Match($tail, '\[resumed: (\d+) chunks already present\]')
            if ($rm.Success) { $parsed.ResumedChunks = [int64]$rm.Groups[1].Value }
        }
        $im = [regex]::Match($text, 'id:\s+([0-9a-f]+)')
        if ($im.Success) { $parsed.Id = $im.Groups[1].Value }
        $bm = [regex]::Match($text, 'blake3:\s+([0-9a-f]{64})')
        if ($bm.Success) { $parsed.Blake3 = $bm.Groups[1].Value }
        $cm = [regex]::Match($text, 'compression: (none|zstd|jxl)(?: \(([^)]*)\))?')
        if ($cm.Success) {
            $parsed.Compression = $cm.Groups[1].Value
            $detail = $cm.Groups[2].Value
            if ($detail -ne "") {
                $dm = [regex]::Match($detail, '^(\d+) bytes(?: JPEG)? -> (\d+) (?:wire bytes|bytes JXL)$')
                if ($dm.Success) {
                    $parsed.OriginalBytes = [int64]$dm.Groups[1].Value
                    $parsed.WireBytes = [int64]$dm.Groups[2].Value
                }
            }
        }
        $totalWall += [int64]$r.WallMs
        if ($null -ne $parsed.Ms) { $totalMs += [int64]$parsed.Ms } else { $totalMs += [int64]$r.WallMs }
        $isTransportError = ($parsed.ExitCode -ne 0) -and ($parsed.Raw -match 'cannot reach')
        if (-not $isTransportError -or $attempt -ge $MaxRetries) {
            $parsed.WallMs = $totalWall
            if ($attempt -gt 0 -and $parsed.ExitCode -eq 0) { $parsed.Ms = $totalMs }
            $parsed.Retries = $attempt
            $parsed.RetryNote = ($notes -join '; ')
            return [pscustomobject]$parsed
        }
        $notes += "attempt $($attempt + 1) failed after $($r.WallMs) ms: $($parsed.Raw)"
        $attempt += 1
        Start-Sleep -Milliseconds 300
    }
}

function New-Entry {
    param([string]$Name, [string]$Kind, [int64]$SizeBytes, [int64]$Chunks, [int]$Streams, [bool]$Tls, [string]$Compression, $Send, [bool]$Verified, [int]$Run = 0)
    $ms = [int64]$Send.Ms
    $mbps = 0.0
    if ($ms -gt 0) { $mbps = [math]::Round(($SizeBytes / ($ms / 1000.0)) / 1000000.0, 1) }
    $e = [ordered]@{
        date        = $script:Date
        platform    = $script:Platform
        name        = $Name
        kind        = $Kind
        size_bytes  = $SizeBytes
        chunks      = $Chunks
        mode        = "loopback"
        streams     = $Streams
        tls         = $Tls
        compression = $Compression
        ms          = $ms
        wall_ms     = [int64]$Send.WallMs
        mb_per_s    = $mbps
        verified    = $Verified
        id          = $Send.Id
    }
    if ($Run -gt 0) { $e["run"] = $Run }
    if ($Send.Retries -gt 0) {
        $e["retries"] = [int]$Send.Retries
        $e["retry_note"] = [string]$Send.RetryNote
    }
    return $e
}

function Add-Result {
    param($Entry)
    [void]$script:Results.Add($Entry)
    $status = "ok"
    if (-not $Entry["verified"]) { $status = "FAILED" }
    Write-Host ("  [{0}] {1}  {2} ms  {3} MB/s  verified={4}" -f $status, $Entry["name"], $Entry["ms"], $Entry["mb_per_s"], $Entry["verified"])
}

function Fail-Check {
    param([string]$Message)
    [void]$script:Failures.Add($Message)
    Write-Host "  CHECK FAILED: $Message"
}

function New-RandomFile {
    param([string]$Path, [int64]$SizeBytes)
    $fs = [System.IO.File]::Create($Path)
    try {
        $buf = New-Object byte[] (16MB)
        $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
        $written = [int64]0
        while ($written -lt $SizeBytes) {
            $rng.GetBytes($buf)
            $n = [int]$buf.Length
            if ($written + $n -gt $SizeBytes) { $n = [int]($SizeBytes - $written) }
            $fs.Write($buf, 0, $n)
            $written += $n
        }
    } finally {
        $fs.Close()
    }
}

function Ensure-ZstdInput {
    param([string]$Path, [int64]$SizeBytes)
    if ((Test-Path $Path) -and ((Get-Item $Path).Length -eq $SizeBytes)) { return }
    $py = @'
import random, sys
random.seed(1234)
n = int(sys.argv[2])
written = 0
i = 0
with open(sys.argv[1], "wb") as f:
    while written < n:
        line = ("2026-12-28T19:%02d:%02dZ INFO request id=%016x path=/api/transfers status=200 ms=%d bytes=%d device=Marks-laptop\n" % (
            i % 60, i % 60, random.getrandbits(64), random.randint(1, 500), random.randint(100, 999999))).encode("ascii")
        f.write(line)
        written += len(line)
        i += 1
    f.truncate(n)
'@
    $scriptPath = Join-Path $WorkDir "gen_zstd_input.py"
    [System.IO.File]::WriteAllText($scriptPath, $py, (New-Object System.Text.UTF8Encoding($false)))
    $r = Invoke-Exe -Exe $script:PyExe -ArgList @($scriptPath, $Path, "$SizeBytes") -TimeoutMs 120000
    if ($r.ExitCode -ne 0) { throw "zstd input generation failed: $($r.StdErr)" }
}

function Find-DefaultJpeg {
    $candidates = @()
    foreach ($dir in @((Join-Path $env:USERPROFILE "Downloads"), (Join-Path $env:USERPROFILE "Pictures"))) {
        if (Test-Path $dir) {
            $candidates += Get-ChildItem -Path $dir -Filter "*.jpg" -File -ErrorAction SilentlyContinue
            $candidates += Get-ChildItem -Path $dir -Filter "*.jpeg" -File -ErrorAction SilentlyContinue
        }
    }
    $best = $null
    foreach ($c in $candidates) {
        if ($c.Length -lt 65536) { continue }
        if ($null -eq $best -or $c.Length -gt $best.Length) { $best = $c }
    }
    if ($null -eq $best) { return "" }
    return $best.FullName
}

# ---------------------------------------------------------------------------
# Setup
# ---------------------------------------------------------------------------
$script:Date = (Get-Date).ToString("yyyy-MM-dd")
if ($env:OS -eq "Windows_NT") { $script:Platform = "windows-x86_64" } else { $script:Platform = "unknown" }

Write-Host "bdrop bench: repo=$($script:RepoRoot) work=$WorkDir results=$ResultsPath runs=$Runs"

$bloodVersion = ""
if (-not $Bdrop) {
    $bloodCmd = Get-Command blood -ErrorAction SilentlyContinue
    if ($bloodCmd) {
        $bloodExe = $bloodCmd.Source
    } else {
        $cand = Join-Path $env:USERPROFILE ".capy\work\blood-dl\bin\blood.exe"
        if (Test-Path $cand) { $bloodExe = $cand } else { throw "blood not found on PATH (or at $cand)" }
    }
    $Bdrop = Join-Path $WorkDir "bdrop.exe"
    Write-Host "building release binary: $bloodExe build bdrop.main --release --lto full -o $Bdrop"
    $br = Invoke-Exe -Exe $bloodExe -ArgList @("build", "bdrop.main", "--release", "--lto", "full", "-o", $Bdrop) -TimeoutMs 900000 -WorkingDir $script:RepoRoot
    if ($br.ExitCode -ne 0) { throw "blood build failed ($($br.ExitCode)): $($br.StdOut) $($br.StdErr)" }
    $bv = Invoke-Exe -Exe $bloodExe -ArgList @("--version") -TimeoutMs 30000
    if ($bv.ExitCode -eq 0) { $bloodVersion = $bv.StdOut.Trim() }
}
$script:BdropExe = [System.IO.Path]::GetFullPath($Bdrop)
if (-not (Test-Path $script:BdropExe)) { throw "bdrop binary not found: $($script:BdropExe)" }
$ver = Invoke-Exe -Exe $script:BdropExe -ArgList @("--version") -TimeoutMs 30000
if ($ver.ExitCode -ne 0) { throw "bdrop --version failed: $($ver.StdErr)" }
$bdropVersion = $ver.StdOut.Trim()
Write-Host "binary: $($script:BdropExe) ($((Get-Item $script:BdropExe).Length) bytes) -> $bdropVersion"

$pyCmd = Get-Command python -ErrorAction SilentlyContinue
if (-not $pyCmd) { throw "python not found on PATH (needed for BLAKE3 verification)" }
$script:PyExe = $pyCmd.Source
$chk = Invoke-Exe -Exe $script:PyExe -ArgList @("-c", "import blake3; print(blake3.blake3(b'x').hexdigest())") -TimeoutMs 30000
if ($chk.ExitCode -ne 0) { throw "python blake3 module missing (pip install blake3): $($chk.StdErr)" }
$script:Blake3Script = Join-Path $WorkDir "blake3_file.py"
$blake3Py = @'
import sys, blake3
h = blake3.blake3()
with open(sys.argv[1], "rb") as f:
    while True:
        b = f.read(16 * 1024 * 1024)
        if not b:
            break
        h.update(b)
print(h.hexdigest())
'@
[System.IO.File]::WriteAllText($script:Blake3Script, $blake3Py, (New-Object System.Text.UTF8Encoding($false)))

# Test files
$bigSize = [int64]1073741824
$bigChunks = [int64]256
$bigFile = Join-Path $script:FilesDir "big.bin"
if (-not (Test-Path $bigFile) -or ((Get-Item $bigFile).Length -ne $bigSize)) {
    Write-Host "generating 1 GiB random test file: $bigFile"
    New-RandomFile -Path $bigFile -SizeBytes $bigSize
}
$bigHash = Get-Blake3Hex $bigFile
Write-Host "big.bin blake3=$bigHash"

$zstdSize = [int64]33554432
$zstdChunks = [int64]8
$zstdFile = Join-Path $script:FilesDir "zstd-input.bin"
Ensure-ZstdInput -Path $zstdFile -SizeBytes $zstdSize
$zstdHash = Get-Blake3Hex $zstdFile
Write-Host "zstd-input.bin blake3=$zstdHash"

$jpegSrc = $Jpeg
if (-not $jpegSrc) { $jpegSrc = Find-DefaultJpeg }
if (-not $jpegSrc -or -not (Test-Path $jpegSrc)) {
    throw "no real JPEG found for the JXL test: pass -Jpeg <path> (a .jpg/.jpeg > 64 KiB)"
}
$photoFile = Join-Path $script:FilesDir "photo.jpg"
Copy-Item -Force $jpegSrc $photoFile
$jpgSize = (Get-Item $photoFile).Length
$jpgHash = Get-Blake3Hex $photoFile
Write-Host "photo.jpg from $jpegSrc ($jpgSize bytes) blake3=$jpgHash"

# ---------------------------------------------------------------------------
# A. 1 GiB loopback sweep: streams 1 / 4 (default) / 8 x TLS on / --no-tls
# ---------------------------------------------------------------------------
Write-Host ""
Write-Host "== A. 1 GiB loopback sweep (streams 1/4/8, TLS on/off, $Runs runs each) =="
$sweep = @(
    @{ Name = "loopback-1g-tls-streams1";   Tls = $true;  Streams = 1; StreamsArg = 1 },
    @{ Name = "loopback-1g-tls-streams4";   Tls = $true;  Streams = 4; StreamsArg = 0 },
    @{ Name = "loopback-1g-tls-streams8";   Tls = $true;  Streams = 8; StreamsArg = 8 },
    @{ Name = "loopback-1g-notls-streams1"; Tls = $false; Streams = 1; StreamsArg = 1 },
    @{ Name = "loopback-1g-notls-streams4"; Tls = $false; Streams = 4; StreamsArg = 0 },
    @{ Name = "loopback-1g-notls-streams8"; Tls = $false; Streams = 8; StreamsArg = 8 }
)
foreach ($cfg in $sweep) {
    for ($run = 1; $run -le $Runs; $run++) {
        Reset-Dir $script:StateDir
        Reset-Dir $script:RecvDir
        $port = $script:NextPort
        $script:NextPort++
        $tag = "$($cfg.Name)-r$run"
        $d = $null
        try {
            $d = Start-BdropDaemon -Port $port -StateDir $script:StateDir -RecvDir $script:RecvDir -Tls $cfg.Tls -Tag $tag
            $s = Invoke-Send -File $bigFile -Port $port -StateDir $script:StateDir -Token $d.Token -Streams $cfg.StreamsArg -TimeoutMs 600000
            $ok = $true
            if ($s.ExitCode -ne 0) { $ok = $false; Fail-Check "$tag exit=$($s.ExitCode): $($s.Raw)" }
            if ($null -eq $s.Ms) { $ok = $false; Fail-Check "$tag could not parse send output: $($s.Raw)" }
            if ($s.Size -ne $bigSize) { $ok = $false; Fail-Check "$tag size=$($s.Size) expected $bigSize" }
            if ($s.Chunks -ne $bigChunks) { $ok = $false; Fail-Check "$tag chunks=$($s.Chunks) expected $bigChunks" }
            if ($s.Blake3 -ne $bigHash) { $ok = $false; Fail-Check "$tag sender blake3=$($s.Blake3) expected $bigHash" }
            if ($s.Compression -ne "none") { $ok = $false; Fail-Check "$tag compression=$($s.Compression) expected none" }
            if ($s.Dedup) { $ok = $false; Fail-Check "$tag unexpected dedup" }
            if ($s.ResumedChunks -ne 0 -and $s.Retries -eq 0) { $ok = $false; Fail-Check "$tag unexpected resume ($($s.ResumedChunks))" }
            $recvPath = Join-Path $script:RecvDir "big.bin"
            if (-not (Test-Path $recvPath)) {
                $ok = $false; Fail-Check "$tag received file missing: $recvPath"
            } else {
                if ((Get-Item $recvPath).Length -ne $bigSize) { $ok = $false; Fail-Check "$tag received size mismatch" }
                $rh = Get-Blake3Hex $recvPath
                if ($rh -ne $bigHash) { $ok = $false; Fail-Check "$tag received blake3=$rh expected $bigHash" }
            }
            $trs = @(Get-Transfers $script:StateDir)
            if ($trs.Count -ne 1) {
                $ok = $false; Fail-Check "$tag transfers.json has $($trs.Count) transfers"
            } else {
                $t = $trs[0]
                if ($t.status -ne "complete") { $ok = $false; Fail-Check "$tag status=$($t.status)" }
                if ($t.manifest.hash -ne $bigHash) { $ok = $false; Fail-Check "$tag manifest hash mismatch" }
                if ([int64]$t.manifest.chunks -ne $bigChunks) { $ok = $false; Fail-Check "$tag manifest chunks=$($t.manifest.chunks)" }
                if ([int64]$t.manifest.size -ne $bigSize) { $ok = $false; Fail-Check "$tag manifest size=$($t.manifest.size)" }
            }
            $entry = New-Entry -Name $cfg.Name -Kind "loopback" -SizeBytes $bigSize -Chunks $bigChunks -Streams $cfg.Streams -Tls $cfg.Tls -Compression $s.Compression -Send $s -Verified $ok -Run $run
            Add-Result $entry
            Remove-FileRetry $recvPath
        } finally {
            Stop-BdropDaemon $d
        }
    }
}

# ---------------------------------------------------------------------------
# B. Resume after interrupt (kill the client mid-send, restart)
# ---------------------------------------------------------------------------
Write-Host ""
Write-Host "== B. Resume after interrupt (1 GiB, TLS, streams 4) =="
Reset-Dir $script:StateDir
Reset-Dir $script:RecvDir
$port = $script:NextPort
$script:NextPort++
$d = $null
try {
    $d = Start-BdropDaemon -Port $port -StateDir $script:StateDir -RecvDir $script:RecvDir -Tls $true -Tag "resume"
    $clientOut = Join-Path $script:LogsDir "resume-client.out.log"
    $clientErr = Join-Path $script:LogsDir "resume-client.err.log"
    $argList = @("send", $bigFile, "127.0.0.1:$port", "--state", $script:StateDir, "--token", $d.Token, "--streams", "4")
    $argStr = (($argList | ForEach-Object { Quote-Arg $_ }) -join ' ')
    $cp = Start-Process -FilePath $script:BdropExe -ArgumentList $argStr -PassThru -WindowStyle Hidden -RedirectStandardOutput $clientOut -RedirectStandardError $clientErr
    $deadline = (Get-Date).AddSeconds(45)
    $receivedBefore = 0
    $statusBefore = ""
    $idBefore = ""
    while ((Get-Date) -lt $deadline) {
        $trs = @(Get-Transfers $script:StateDir)
        if ($trs.Count -ge 1) {
            $t = $trs[0]
            $receivedBefore = @($t.received).Count
            $statusBefore = [string]$t.status
            $idBefore = [string]$t.id
            if ($receivedBefore -ge 16) { break }
        }
        if ($cp.HasExited) { break }
        Start-Sleep -Milliseconds 100
    }
    if ($cp.HasExited) {
        $co = ""
        if (Test-Path $clientOut) { $co = Get-Content -Raw $clientOut }
        Fail-Check "resume: client exited before interrupt (status=$statusBefore received=$receivedBefore): $co"
    } else {
        Stop-Process -Id $cp.Id -Force -ErrorAction SilentlyContinue
        [void]$cp.WaitForExit(5000)
    }
    Start-Sleep -Milliseconds 400
    $trs = @(Get-Transfers $script:StateDir)
    if ($trs.Count -ge 1) {
        $t = $trs[0]
        $receivedBefore = @($t.received).Count
        $statusBefore = [string]$t.status
        $idBefore = [string]$t.id
    }
    Write-Host "  interrupted at $receivedBefore/$bigChunks chunks (status=$statusBefore id=$idBefore)"
    $s = Invoke-Send -File $bigFile -Port $port -StateDir $script:StateDir -Token $d.Token -Streams 4 -TimeoutMs 600000
    $ok = $true
    if ($s.ExitCode -ne 0) { $ok = $false; Fail-Check "resume exit=$($s.ExitCode): $($s.Raw)" }
    if ($s.Dedup) { $ok = $false; Fail-Check "resume: unexpected dedup" }
    if ($s.ResumedChunks -le 0) { $ok = $false; Fail-Check "resume: no chunks skipped ($($s.ResumedChunks))" }
    if ($s.ResumedChunks -ge $bigChunks) { $ok = $false; Fail-Check "resume: all chunks skipped ($($s.ResumedChunks))" }
    if ($s.ResumedChunks -lt $receivedBefore) { $ok = $false; Fail-Check "resume: skipped $($s.ResumedChunks) < received_before_kill $receivedBefore" }
    if ($s.Id -ne $idBefore) { $ok = $false; Fail-Check "resume: id changed $idBefore -> $($s.Id)" }
    if ($s.Blake3 -ne $bigHash) { $ok = $false; Fail-Check "resume: sender blake3 mismatch" }
    $recvPath = Join-Path $script:RecvDir "big.bin"
    if (-not (Test-Path $recvPath)) {
        $ok = $false; Fail-Check "resume: received file missing"
    } else {
        if ((Get-Item $recvPath).Length -ne $bigSize) { $ok = $false; Fail-Check "resume: received size mismatch" }
        $rh = Get-Blake3Hex $recvPath
        if ($rh -ne $bigHash) { $ok = $false; Fail-Check "resume: received blake3=$rh expected $bigHash" }
    }
    $trs = @(Get-Transfers $script:StateDir)
    if ($trs.Count -ne 1) {
        $ok = $false; Fail-Check "resume: transfers.json has $($trs.Count) transfers"
    } else {
        $t = $trs[0]
        if ($t.status -ne "complete") { $ok = $false; Fail-Check "resume: final status=$($t.status)" }
        if (@($t.received).Count -ne $bigChunks) { $ok = $false; Fail-Check "resume: final received=$(@($t.received).Count)" }
    }
    $entry = New-Entry -Name "resume-1g-tls-streams4" -Kind "resume" -SizeBytes $bigSize -Chunks $bigChunks -Streams 4 -Tls $true -Compression $s.Compression -Send $s -Verified $ok
    $skipped = [int64]$s.ResumedChunks
    $uploadedChunks = $bigChunks - $skipped
    $uploadedBytes = $uploadedChunks * 4194304
    $entry["skipped_chunks"] = $skipped
    $entry["received_before_kill"] = [int64]$receivedBefore
    $entry["uploaded_chunks"] = $uploadedChunks
    $entry["uploaded_bytes"] = $uploadedBytes
    if ($s.Ms -gt 0) { $entry["mb_per_s"] = [math]::Round(($uploadedBytes / ($s.Ms / 1000.0)) / 1000000.0, 1) }
    Add-Result $entry
    Remove-FileRetry $recvPath
} finally {
    Stop-BdropDaemon $d
}

# ---------------------------------------------------------------------------
# C. Dedup (re-send a completed 1 GiB file)
# ---------------------------------------------------------------------------
Write-Host ""
Write-Host "== C. Dedup (re-send a completed 1 GiB file, TLS, streams 4) =="
Reset-Dir $script:StateDir
Reset-Dir $script:RecvDir
$port = $script:NextPort
$script:NextPort++
$d = $null
try {
    $d = Start-BdropDaemon -Port $port -StateDir $script:StateDir -RecvDir $script:RecvDir -Tls $true -Tag "dedup"
    $prime = Invoke-Send -File $bigFile -Port $port -StateDir $script:StateDir -Token $d.Token -Streams 4 -TimeoutMs 600000
    $ok = $true
    if ($prime.ExitCode -ne 0 -or $prime.Dedup -or $prime.Blake3 -ne $bigHash) {
        $ok = $false; Fail-Check "dedup prime failed: $($prime.Raw)"
    }
    $recvPath = Join-Path $script:RecvDir "big.bin"
    if (-not (Test-Path $recvPath)) { $ok = $false; Fail-Check "dedup: prime received file missing" }
    $s = Invoke-Send -File $bigFile -Port $port -StateDir $script:StateDir -Token $d.Token -Streams 4 -TimeoutMs 600000
    if ($s.ExitCode -ne 0) { $ok = $false; Fail-Check "dedup exit=$($s.ExitCode): $($s.Raw)" }
    if (-not $s.Dedup) { $ok = $false; Fail-Check "dedup: output did not report dedup: $($s.Raw)" }
    if ($s.Id -ne $prime.Id) { $ok = $false; Fail-Check "dedup: id changed $($prime.Id) -> $($s.Id)" }
    if ($s.Blake3 -ne $bigHash) { $ok = $false; Fail-Check "dedup: blake3 mismatch" }
    if ($s.ResumedChunks -ne 0) { $ok = $false; Fail-Check "dedup: unexpected resume" }
    $recvFiles = @(Get-ChildItem -File $script:RecvDir)
    if ($recvFiles.Count -ne 1) { $ok = $false; Fail-Check "dedup: recv dir has $($recvFiles.Count) files (expected 1)" }
    if (Test-Path $recvPath) {
        $rh = Get-Blake3Hex $recvPath
        if ($rh -ne $bigHash) { $ok = $false; Fail-Check "dedup: received blake3 mismatch" }
    } else {
        $ok = $false; Fail-Check "dedup: received file missing"
    }
    $trs = @(Get-Transfers $script:StateDir)
    if ($trs.Count -ne 1) { $ok = $false; Fail-Check "dedup: transfers.json has $($trs.Count) transfers" }
    $entry = New-Entry -Name "dedup-1g-tls-streams4" -Kind "dedup" -SizeBytes $bigSize -Chunks $bigChunks -Streams 4 -Tls $true -Compression $s.Compression -Send $s -Verified $ok
    $entry["prime_ms"] = [int64]$prime.Ms
    $entry["note"] = "dedup hit: read + BLAKE3 + offer only, no chunk upload"
    Add-Result $entry
    Remove-FileRetry $recvPath
} finally {
    Stop-BdropDaemon $d
}

# ---------------------------------------------------------------------------
# D. zstd (--compress zstd on 32 MiB log-like text)
# ---------------------------------------------------------------------------
Write-Host ""
Write-Host "== D. zstd (--compress zstd, 32 MiB log-like text, TLS, streams 4) =="
Reset-Dir $script:StateDir
Reset-Dir $script:RecvDir
$port = $script:NextPort
$script:NextPort++
$d = $null
try {
    $d = Start-BdropDaemon -Port $port -StateDir $script:StateDir -RecvDir $script:RecvDir -Tls $true -Tag "zstd"
    $s = Invoke-Send -File $zstdFile -Port $port -StateDir $script:StateDir -Token $d.Token -Streams 4 -Compress "zstd" -TimeoutMs 300000
    $ok = $true
    if ($s.ExitCode -ne 0) { $ok = $false; Fail-Check "zstd exit=$($s.ExitCode): $($s.Raw)" }
    if ($s.Compression -ne "zstd") { $ok = $false; Fail-Check "zstd compression=$($s.Compression)" }
    if ($null -eq $s.WireBytes) { $ok = $false; Fail-Check "zstd: could not parse wire bytes: $($s.Raw)" }
    if ($s.Size -ne $zstdSize) { $ok = $false; Fail-Check "zstd size=$($s.Size) expected $zstdSize" }
    if ($null -ne $s.OriginalBytes -and $s.OriginalBytes -ne $zstdSize) { $ok = $false; Fail-Check "zstd original=$($s.OriginalBytes)" }
    if ($null -ne $s.WireBytes -and $s.WireBytes -ge $zstdSize) { $ok = $false; Fail-Check "zstd wire=$($s.WireBytes) not smaller than $zstdSize" }
    if ($s.Blake3 -ne $zstdHash) { $ok = $false; Fail-Check "zstd sender blake3 mismatch" }
    $recvPath = Join-Path $script:RecvDir "zstd-input.bin"
    if (-not (Test-Path $recvPath)) {
        $ok = $false; Fail-Check "zstd received file missing"
    } else {
        if ((Get-Item $recvPath).Length -ne $zstdSize) { $ok = $false; Fail-Check "zstd received size mismatch" }
        $rh = Get-Blake3Hex $recvPath
        if ($rh -ne $zstdHash) { $ok = $false; Fail-Check "zstd received blake3=$rh expected $zstdHash" }
    }
    $trs = @(Get-Transfers $script:StateDir)
    if ($trs.Count -ne 1) {
        $ok = $false; Fail-Check "zstd: transfers.json has $($trs.Count) transfers"
    } else {
        $t = $trs[0]
        if ($t.manifest.compression -ne "zstd") { $ok = $false; Fail-Check "zstd manifest compression=$($t.manifest.compression)" }
        if ([int64]$t.manifest.size -ne $zstdSize) { $ok = $false; Fail-Check "zstd manifest size=$($t.manifest.size)" }
        if ([int64]$t.manifest.original_size -ne $zstdSize) { $ok = $false; Fail-Check "zstd manifest original_size=$($t.manifest.original_size)" }
        if ([int64]$t.manifest.chunks -ne $zstdChunks) { $ok = $false; Fail-Check "zstd manifest chunks=$($t.manifest.chunks)" }
        if ($t.status -ne "complete") { $ok = $false; Fail-Check "zstd status=$($t.status)" }
    }
    $entry = New-Entry -Name "zstd-32m-tls-streams4" -Kind "zstd" -SizeBytes $zstdSize -Chunks $zstdChunks -Streams 4 -Tls $true -Compression "zstd" -Send $s -Verified $ok
    if ($null -ne $s.WireBytes) {
        $entry["wire_bytes"] = [int64]$s.WireBytes
        $entry["ratio"] = [math]::Round(([double]$s.WireBytes / [double]$zstdSize), 4)
    }
    Add-Result $entry
    Remove-FileRetry $recvPath
} finally {
    Stop-BdropDaemon $d
}

# ---------------------------------------------------------------------------
# E. JPEG XL (--compress auto on a real JPEG)
# ---------------------------------------------------------------------------
Write-Host ""
Write-Host "== E. JPEG XL (--compress auto on a real JPEG, TLS, streams 4) =="
Reset-Dir $script:StateDir
Reset-Dir $script:RecvDir
$port = $script:NextPort
$script:NextPort++
$d = $null
try {
    $d = Start-BdropDaemon -Port $port -StateDir $script:StateDir -RecvDir $script:RecvDir -Tls $true -Tag "jxl"
    $s = Invoke-Send -File $photoFile -Port $port -StateDir $script:StateDir -Token $d.Token -Streams 4 -Compress "auto" -TimeoutMs 300000
    $ok = $true
    if ($s.ExitCode -ne 0) { $ok = $false; Fail-Check "jxl exit=$($s.ExitCode): $($s.Raw)" }
    if ($s.Compression -ne "jxl") { $ok = $false; Fail-Check "jxl compression=$($s.Compression) (expected jxl; is cjxl/djxl installed?)" }
    if ($null -eq $s.WireBytes) { $ok = $false; Fail-Check "jxl: could not parse wire bytes: $($s.Raw)" }
    if ($null -ne $s.OriginalBytes -and $s.OriginalBytes -ne $jpgSize) { $ok = $false; Fail-Check "jxl original=$($s.OriginalBytes) expected $jpgSize" }
    if ($null -ne $s.WireBytes -and $s.WireBytes -ge $jpgSize) { $ok = $false; Fail-Check "jxl wire=$($s.WireBytes) not smaller than $jpgSize" }
    if ($s.Blake3 -ne $jpgHash) { $ok = $false; Fail-Check "jxl sender blake3 mismatch" }
    $recvPath = Join-Path $script:RecvDir "photo.jpg"
    if (-not (Test-Path $recvPath)) {
        $ok = $false; Fail-Check "jxl received file missing"
    } else {
        if ((Get-Item $recvPath).Length -ne $jpgSize) { $ok = $false; Fail-Check "jxl received size=$((Get-Item $recvPath).Length) expected $jpgSize" }
        $rh = Get-Blake3Hex $recvPath
        if ($rh -ne $jpgHash) { $ok = $false; Fail-Check "jxl received blake3=$rh expected $jpgHash (not bit-exact)" }
    }
    $manifestChunks = [int64]0
    $trs = @(Get-Transfers $script:StateDir)
    if ($trs.Count -ne 1) {
        $ok = $false; Fail-Check "jxl: transfers.json has $($trs.Count) transfers"
    } else {
        $t = $trs[0]
        if ($t.manifest.compression -ne "jxl") { $ok = $false; Fail-Check "jxl manifest compression=$($t.manifest.compression)" }
        if ([int64]$t.manifest.original_size -ne $jpgSize) { $ok = $false; Fail-Check "jxl manifest original_size=$($t.manifest.original_size)" }
        if ($null -ne $s.WireBytes -and [int64]$t.manifest.size -ne [int64]$s.WireBytes) { $ok = $false; Fail-Check "jxl manifest size=$($t.manifest.size) expected $($s.WireBytes)" }
        if ($t.manifest.hash -ne $jpgHash) { $ok = $false; Fail-Check "jxl manifest hash mismatch" }
        if ($t.status -ne "complete") { $ok = $false; Fail-Check "jxl status=$($t.status)" }
        $manifestChunks = [int64]$t.manifest.chunks
    }
    $entry = New-Entry -Name "jxl-photo-auto-tls-streams4" -Kind "jxl" -SizeBytes $jpgSize -Chunks $manifestChunks -Streams 4 -Tls $true -Compression "jxl" -Send $s -Verified $ok
    if ($null -ne $s.WireBytes) {
        $entry["wire_bytes"] = [int64]$s.WireBytes
        $entry["ratio"] = [math]::Round(([double]$s.WireBytes / [double]$jpgSize), 4)
    }
    $entry["jpeg_source"] = [System.IO.Path]::GetFileName($jpegSrc)
    Add-Result $entry
    Remove-FileRetry $recvPath
} finally {
    Stop-BdropDaemon $d
}

# ---------------------------------------------------------------------------
# Summary + results.json
# ---------------------------------------------------------------------------
$names = @()
foreach ($e in $script:Results) {
    if ($names -notcontains $e["name"]) { $names += $e["name"] }
}
$summary = New-Object System.Collections.ArrayList
foreach ($n in $names) {
    $group = @($script:Results | Where-Object { $_["name"] -eq $n })
    $msList = @($group | ForEach-Object { [double]$_["ms"] } | Sort-Object)
    $mbList = @($group | ForEach-Object { [double]$_["mb_per_s"] } | Sort-Object)
    $count = $msList.Count
    $median = $msList[[int][math]::Floor($count / 2)]
    if ($count % 2 -eq 0) { $median = ($msList[$count / 2 - 1] + $msList[$count / 2]) / 2.0 }
    $s = [ordered]@{
        name             = $n
        runs             = $count
        min_ms           = [int64]$msList[0]
        median_ms        = [int64][math]::Round($median)
        max_ms           = [int64]$msList[$count - 1]
        best_mb_per_s    = [math]::Round($mbList[$count - 1], 1)
        median_mb_per_s  = [math]::Round(($mbList[[int][math]::Floor($count / 2)]), 1)
        all_verified     = (@($group | Where-Object { -not $_["verified"] }).Count -eq 0)
    }
    [void]$summary.Add($s)
}

$cpuName = ""
$cores = 0
$logical = 0
try {
    $cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
    $cpuName = [string]$cpu.Name
    $cores = [int]$cpu.NumberOfCores
    $logical = [int]$cpu.NumberOfLogicalProcessors
} catch { }
$ramGb = 0.0
try {
    $ramGb = [math]::Round(((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB), 1)
} catch { }
$osName = ""
try { $osName = [string](Get-CimInstance Win32_OperatingSystem).Caption } catch { }

$envInfo = [ordered]@{
    date               = $script:Date
    platform           = $script:Platform
    host               = $env:COMPUTERNAME
    os                 = $osName
    cpu                = $cpuName
    cores              = $cores
    logical_processors = $logical
    ram_gb             = $ramGb
    bdrop_version      = $bdropVersion
    blood              = $bloodVersion
    python             = (& $script:PyExe --version 2>&1 | Out-String).Trim()
    runs_per_config    = $Runs
    work_dir           = $WorkDir
}

$notes = "Loopback sends on 127.0.0.1 with a fresh daemon state/receive dir per run (no dedup interference). " +
         "ms is the client-reported time from 'bdrop send' (excludes process startup); wall_ms is the external stopwatch. " +
         "mb_per_s = size_bytes / (ms / 1000) / 1e6 (decimal MB/s). " +
         "For kind=resume, mb_per_s is computed over the chunks actually uploaded (uploaded_bytes); skipped_chunks were already on the server. " +
         "For kind=dedup, mb_per_s is the logical rate of the dedup check (read + BLAKE3 + offer, no chunk upload). " +
         "For kind=zstd and kind=jxl, size_bytes is the original file size and wire_bytes is the bytes sent on the wire; mb_per_s uses size_bytes. " +
         "verified=true means the received file's BLAKE3 (independent Python blake3) equals the source BLAKE3 and the manifest/store checks passed. " +
         "If a send hits a transient 'cannot reach ... while uploading chunk N' transport error, the harness retries the same send (which resumes from the chunks already on the server, up to 2 retries) and records retries/retry_note; ms then covers all attempts."

$doc = [ordered]@{
    version     = 1
    environment = $envInfo
    notes       = $notes
    runs        = @($script:Results.ToArray())
    summary     = @($summary.ToArray())
}
$json = $doc | ConvertTo-Json -Depth 10
[System.IO.File]::WriteAllText($ResultsPath, $json + "`n", (New-Object System.Text.UTF8Encoding($false)))
Write-Host ""
Write-Host "wrote $ResultsPath ($($script:Results.Count) runs)"

if (-not $KeepWork -and $script:Failures.Count -eq 0) {
    try {
        Remove-Item -Recurse -Force $WorkDir -ErrorAction Stop
        Write-Host "removed work dir $WorkDir"
    } catch {
        Write-Host "warning: could not remove work dir $WorkDir`: $($_.Exception.Message)"
    }
} else {
    Write-Host "kept work dir $WorkDir"
}

if ($script:Failures.Count -gt 0) {
    Write-Host ""
    Write-Host "FAILURES ($($script:Failures.Count)):"
    foreach ($f in $script:Failures) { Write-Host "  - $f" }
    exit 1
}
Write-Host "all checks passed"
exit 0
