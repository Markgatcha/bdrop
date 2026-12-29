# bdrop benchmarks (seam S7)

This directory holds the repeatable benchmark harness (`bench/run.ps1`) and the
recorded measurements from this laptop (`bench/results.json`).

## Running the harness

From the repository root (Windows PowerShell 5.1 or PowerShell 7):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File bench\run.ps1
```

The harness:

1. builds the release binary
   (`blood build bdrop.main --release --lto full -o <work>\bdrop.exe`) unless
   `-Bdrop <path>` is passed;
2. generates its test data under `-WorkDir` (default `%TEMP%\bdrop-bench`, i.e.
   on `C:` on this laptop — do not put it on a slow USB drive);
3. starts a fresh loopback daemon (`bdrop serve --host 127.0.0.1 --no-mdns`,
   TLS on or `--no-tls`) with fresh state/receive directories for each
   measurement, so dedup state never leaks between runs;
4. runs `bdrop send`, verifies the received file with an independent BLAKE3
   implementation (Python `blake3`) and checks the manifest in
   `<state>/transfers.json`;
5. writes `bench/results.json` and removes the work directory (pass `-KeepWork`
   to keep it; it is kept on failure for debugging).

Requirements:

- `blood` on `PATH` (or at `%USERPROFILE%\.capy\work\blood-dl\bin\blood.exe`);
- Python 3 with the `blake3` module (`pip install blake3`) for verification;
- `cjxl` / `djxl` (libjxl 0.13.0) on `PATH` or via `BDROP_CJXL` / `BDROP_DJXL`
  for the JPEG XL run;
- a real JPEG for the JPEG XL run (default: the largest `.jpg`/`.jpeg` over
  64 KiB in `Downloads` or `Pictures`, or pass `-Jpeg <path>`).

Parameters: `-Bdrop`, `-WorkDir`, `-ResultsPath`, `-Runs` (default `3`),
`-BasePort` (default `17781`), `-Jpeg`, `-KeepWork`.

## What it measures

| Group | Setup | Recorded |
|---|---|---|
| A. loopback sweep | 1 GiB random file, `--streams 1`, `4` (default, no flag), `8`, TLS on (default) and `--no-tls`, `-Runs` runs each | client-reported `ms`, external `wall_ms`, MB/s, `verified` |
| B. resume | 1 GiB, TLS, streams 4: kill the client after ≥16 chunks, re-send | chunks held before the kill, skipped chunks, uploaded bytes, `ms` of the resumed send over the uploaded bytes, `verified` |
| C. dedup | 1 GiB, TLS, streams 4: send once, re-send | dedup `ms`, `prime_ms`, same id, no new file, `verified` |
| D. zstd | 32 MiB log-like text, `--compress zstd`, TLS, streams 4 | original vs `wire_bytes`, ratio, `ms`, `verified` |
| E. JPEG XL | real JPEG, `--compress auto`, TLS, streams 4 | JPEG vs JXL `wire_bytes`, ratio, `ms`, manifest `compression: jxl`, bit-exact received JPEG |

If a send hits a transient `cannot reach … while uploading chunk N` transport
error, the harness retries the same send (which resumes from the chunks already
on the server, up to 2 retries) and records `retries` / `retry_note`; `ms` then
covers all attempts.

## results.json schema

Top level:

```json
{
  "version": 1,
  "environment": { "date": "YYYY-MM-DD", "platform": "windows-x86_64", "host": "…",
                   "os": "…", "cpu": "…", "cores": 8, "logical_processors": 12,
                   "ram_gb": 31.7, "bdrop_version": "bdrop 0.1.0 (protocol 1)",
                   "blood": "blood 0.0.22 …", "python": "Python 3.14.10",
                   "runs_per_config": 3, "work_dir": "…" },
  "notes": "…",
  "runs": [ … ],
  "summary": [ { "name": "…", "runs": 3, "min_ms": 0, "median_ms": 0, "max_ms": 0,
                 "best_mb_per_s": 0, "median_mb_per_s": 0, "all_verified": true } ]
}
```

Each `runs` entry has the fields defined by the v0.1.0 skeleton schema plus
run metadata:

| Field | Meaning |
|---|---|
| `date`, `platform` | Run date (`YYYY-MM-DD`) and platform (`windows-x86_64`). |
| `name`, `kind` | Group name (`loopback-1g-tls-streams4`, `resume-1g-tls-streams4`, `dedup-1g-tls-streams4`, `zstd-32m-tls-streams4`, `jxl-photo-auto-tls-streams4`, …) and kind (`loopback`, `resume`, `dedup`, `zstd`, `jxl`). |
| `size_bytes`, `chunks` | Original file size and manifest chunk count (`256` for 1 GiB, `8` for the 32 MiB zstd input; for `jxl`, `chunks` is the JXL manifest's chunk count). |
| `mode` | `loopback`. |
| `ms` | Client-reported time from `bdrop send` (excludes process startup). |
| `wall_ms` | External stopwatch around the `bdrop send` process. |
| `mb_per_s` | `size_bytes / (ms / 1000) / 1e6` (decimal MB/s). For `resume`, computed over `uploaded_bytes`; for `dedup`, the logical rate of the dedup check; for `zstd`/`jxl`, over the original size. |
| `verified` | `true` when the received file's BLAKE3 equals the source BLAKE3 and the manifest/store checks passed. |
| `streams`, `tls`, `compression`, `id`, `run` | Configuration and run index. |
| `retries`, `retry_note` | Present only if a transient transport error forced a resume retry. |
| `skipped_chunks`, `received_before_kill`, `uploaded_chunks`, `uploaded_bytes` | Resume runs only. |
| `prime_ms`, `note` | Dedup runs only. |
| `wire_bytes`, `ratio` | `zstd` / `jxl` runs: bytes sent on the wire and `wire_bytes / size_bytes`. |
| `jpeg_source` | `jxl` runs: file name of the JPEG that was sent. |

## Recorded results (2026-12-29, Marks-laptop)

Environment: Windows 11 (Insiders), 13th Gen Intel Core i5-13420H (8 cores /
12 logical processors), 31.7 GB RAM, `bdrop 0.1.0 (protocol 1)` built with
Blood 0.0.22 (`--release --lto full`), Python 3.14.10.

1 GiB loopback sweep (3 runs per config, fresh daemon state per run, all 22
recorded runs verified):

| Config | Runs | Median ms | Median MB/s | Best MB/s | ms range |
|---|---:|---:|---:|---:|---|
| TLS on, `--streams 1` | 3 | 15491 | 69.3 | 110.5 | 9720–15512 |
| TLS on, default (`--streams 4`) | 3 | 8239 | 130.3 | 130.7 | 8215–8272 |
| TLS on, `--streams 8` | 3 | 16579 | 64.8 | 69.3 | 15488–16685 |
| `--no-tls`, `--streams 1` | 3 | 11180 | 96.0 | 98.9 | 10859–12122 |
| `--no-tls`, default (`--streams 4`) | 3 | 11106 | 96.7 | 112.3 | 9565–14549 |
| `--no-tls`, `--streams 8` | 3 | 9892 | 108.5 | 109.0 | 9855–10042 |

Other measurements:

| Measurement | Result |
|---|---|
| Resume after interrupt (1 GiB, TLS, 4 streams) | client killed at 19/256 chunks; resumed send skipped 19 chunks and uploaded 237 chunks (994,050,048 bytes) in 13,080 ms (76.0 MB/s over uploaded bytes); received BLAKE3 match |
| Dedup (1 GiB, TLS, 4 streams) | re-send of a completed file: 2,451 ms (438.1 MB/s logical; read + BLAKE3 + offer only), same id, no new file, BLAKE3 match; priming send 15,157 ms |
| zstd (32 MiB log-like text, `--compress zstd`, TLS, 4 streams) | 33,554,432 → 5,399,990 wire bytes (ratio 0.1609, 6.2× smaller), 420 ms, received file bit-exact |
| JPEG XL (6,952,044-byte real JPEG, `--compress auto`, TLS, 4 streams) | 6,952,044 → 5,475,611 JXL bytes (ratio 0.7876, 21.2% smaller), 2,068 ms (includes `cjxl`/`djxl` process time), manifest `compression: jxl`, received JPEG bit-exact |

The spread is machine variance on this laptop (disk write-back of the received
1 GiB file while reading the source, plus thermal/CPU scheduling): the default
4-stream TLS config was stable at 8.2–8.3 s (129.8–130.7 MB/s) in this session,
while 1-stream and 8-stream TLS runs varied between 64 and 110 MB/s. Re-run
`bench/run.ps1` to refresh `bench/results.json` on your own machine.
