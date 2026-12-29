# bdrop

Hyper-fast cross-platform file & image transfer in [Blood](https://github.com/anomalyco/blood): one-click send from a phone or any browser to your laptop and back, and between devices on the same network. Small native binary, BLAKE3-verified chunked transfers with resume and dedup, a JSON API, and a zero-build web UI served by the daemon.

> **Status: v0.1.0 — all seams S1–S7 landed.** TLS 1.3 is on by default (self-signed local CA, fingerprint at startup and in `/api/info`), `/api/events` streams SSE, downloads honour `Range`, parallel chunk streams (`--streams N`, default 4), zstd per-chunk frames and JPEG XL lossless JPEG recompression (`--compress auto|zstd|jxl|none`), mDNS discovery + QR/PIN pairing, a phone-first web UI, the full CLI (`serve`, `receive`, `send`, `info`, `discover`) and a repeatable benchmark harness (`bench/run.ps1`). 67 tests pass. HTTP/2 is deferred (see [Roadmap](#roadmap)).

## Quick start

Build requirements: the Blood 0.0.22 toolchain (`blood` on `PATH`). Optional: libjxl 0.13.0 (`cjxl`/`djxl`) for JPEG XL recompression — without it `--compress auto`/`jxl` falls back to sending the file raw. The benchmark harness additionally needs Python 3 with the `blake3` module.

```sh
blood build bdrop.main --release --lto full -o bdrop.exe
./bdrop.exe --help
```

Start the daemon (listens on `0.0.0.0` so a phone on the same Wi-Fi can reach
it; `--host 127.0.0.1` for loopback only, `--no-tls` for plain HTTP debugging,
`--no-mdns` to turn off discovery advertising):

```sh
$ ./bdrop.exe serve
bdrop 0.1.0 (protocol 1) - Blood file drop
  listening:     https://0.0.0.0:7717
  receive dir:   C:\Users\marki\.bdrop\received
  state dir:     C:\Users\marki\.bdrop
  web UI:        web
  device:        Marks-laptop
  pairing PIN:   644730
  pairing token: 5893d3a66c332734d4c79ef31d3bc6ae
  auto-accept:   on
  mDNS:          _bdrop._tcp.local as bdrop-marks-laptop (192.168.1.153:7717)
  TLS:           on (TLS 1.3, self-signed CA in C:\Users\marki\.bdrop\tls)
  fingerprint:   234a81f1b446d13441249dbcc564f9b935132bd5120e88b684372f1c01c4b4b1
  local URL:     https://localhost:7717
  LAN URL:       https://192.168.1.153:7717
  pairing URL:   https://192.168.1.153:7717/?t=5893d3a66c332734d4c79ef31d3bc6ae
```

The first start mints a local CA and two P-256 leaves in `<state>/tls/` (one
for the primary LAN IP, one for `localhost`) and prints the leaf's BLAKE3
fingerprint. Browsers show the usual self-signed warning on first visit; the
CLI verifies the chain against the local CA.

Send a file from another terminal (on the daemon machine `bdrop send` picks up
the pairing token from `~/.bdrop/pairing.json`; elsewhere pass `--token` or set
`BDROP_TOKEN`; pass `--state <dir>` when the daemon uses a custom state dir so
the CLI trusts its `tls/ca.pem`):

```sh
$ ./bdrop.exe send C:/Users/marki/.capy/work/bdrop-test/rand10.bin 127.0.0.1:7717
sent rand10.bin (10485883 bytes, 3 chunks) to https://localhost:7717 in 253 ms
  id:     e6042ae295357b52
  blake3: af96a62c64d6dd4738c4ede40843376db08bb82b7c4d49e5dbbed67d19b2f3dc
  compression: none
```

The file lands in the receive directory with the same BLAKE3 digest as the
source. Sending it again is a dedup hit:

```sh
$ ./bdrop.exe send C:/Users/marki/.capy/work/bdrop-test/rand10.bin 127.0.0.1:7717
sent rand10.bin (10485883 bytes, 3 chunks) to https://localhost:7717 in 34 ms [dedup: already on server]
```

Interrupt a transfer and send again: the offer response lists the chunks the
server already holds, and the sender uploads only the rest:

```sh
sent resume.bin (10486537 bytes, 3 chunks) to https://localhost:7717 in 335 ms [resumed: 2 chunks already present]
```

Compression modes (`--compress`): `auto` (default) sends JPEGs as JPEG XL when
the JXL is strictly smaller and decodes back bit-exact, everything else raw;
`zstd` compresses every 4 MiB chunk as its own zstd frame; `jxl` forces JPEG XL
(falling back to raw when not possible); `none` sends the file bytes unchanged.

```sh
$ ./bdrop.exe send photo.jpg 127.0.0.1:7717 --compress auto
sent photo.jpg (6952044 bytes, 2 chunks) to https://localhost:7717 in 2068 ms
  compression: jxl (6952044 bytes JPEG -> 5475611 bytes JXL)
$ ./bdrop.exe send logs.txt 127.0.0.1:7717 --compress zstd
  compression: zstd (33554432 bytes -> 5399990 wire bytes)
```

## Phone flow (QR pairing)

1. Run `bdrop serve` (or `bdrop receive --once`) on the laptop, on the same
   Wi-Fi as the phone. It prints the pairing URL and, for `receive` /
   `bdrop discover --qr`, a terminal QR code.
2. Scan the terminal QR with the phone camera (or open
   `https://<lan-ip>:7717/?t=<pairing token>`; `bdrop discover --qr` reprints
   the URL and QR from `<state>/pairing.json`). The `?t=<token>` query pairs
   the web UI automatically; alternatively open the page and enter the 6-digit
   PIN.
3. Accept the self-signed certificate warning once (the local CA is minted on
   first start; its leaf fingerprint is printed at startup and reported by
   `GET /api/info`).
4. The phone-first web UI opens: drop or pick files to upload (streamed
   hashing + per-file/overall progress + cancel), see incoming transfers with
   Accept/Reject when `--manual-accept` is on, and download completed files.
5. **Windows firewall:** allow inbound **TCP 7717** (the daemon port; change it
   with `--port`) and **UDP 5353** (mDNS discovery) on the active network
   profile (usually Private). Windows may prompt the first time `serve` binds;
   if it was blocked, allow `bdrop.exe` in Windows Security → Firewall &
   network protection → Allow an app through firewall, or add rules from an
   admin shell:

   ```powershell
   New-NetFirewallRule -DisplayName "bdrop TCP 7717" -Direction Inbound -Protocol TCP -LocalPort 7717 -Action Allow
   New-NetFirewallRule -DisplayName "bdrop mDNS 5353" -Direction Inbound -Protocol UDP -LocalPort 5353 -Action Allow
   ```

   If UDP 5353 is blocked, `--no-mdns` stops advertising and the phone can
   still open the pairing URL/QR directly. The v0.1.0 release checks did not
   create firewall rules (they need admin).

## CLI reference

```
bdrop serve [--port 7717] [--host 0.0.0.0] [--dir <receive dir>] [--state <state dir>]
            [--web <web dir>] [--device <name>] [--manual-accept] [--no-tls] [--no-mdns]
bdrop receive [--port 7717] [--host 0.0.0.0] [--dir <receive dir>] [--state <state dir>]
              [--web <web dir>] [--device <name>] [--manual-accept] [--no-tls] [--no-mdns] [--once]
bdrop send <file> <host:port> [--token <pairing token>] [--name <display name>]
           [--sender <device name>] [--streams N] [--compress auto|zstd|jxl|none] [--state <dir>]
bdrop info [host:port] [--state <dir>]
bdrop discover [--timeout ms] [--qr] [--state <state dir>] [--port 7717] [--no-tls]
bdrop --version
bdrop --help
```

- `serve` — starts the daemon over TLS 1.3 and advertises `_bdrop._tcp.local`
  over mDNS. State (pairing token/PIN, transfer table, partial files, `tls/`
  certificates) lives in `~/.bdrop` (`--state` overrides); received files go
  to `~/.bdrop/received` (`--dir` overrides). `--port` (default `7717`),
  `--host` (default `0.0.0.0`; `127.0.0.1` for loopback only), `--device`
  (default hostname), `--web` (default: `BDROP_WEB_DIR`, else `web/` in the
  working directory, else `web/` beside the exe). `--manual-accept` makes
  incoming offers wait for `POST /api/accept/{id}` (or the web UI's Accept
  button). `--no-tls` serves plain HTTP for local debugging. `--no-mdns`
  disables mDNS advertising.
- `receive` — runs the same server as `serve`, prints the pairing URL and a
  terminal QR at startup, and with `--once` exits `0` after the first transfer
  that reaches `complete` (transfers already complete at startup do not
  count). Ctrl+C closes the signal watcher and exits `0` with
  `bdrop: interrupted; exiting`.
- `send` — builds the manifest (4 MiB chunks, BLAKE3 per chunk, BLAKE3 Merkle
  root, whole-file BLAKE3), offers it, uploads the missing chunks (in parallel
  batches when `--streams > 1`, default `4`; `1` = sequential) and prints the
  transfer id, digest and compression used. `--compress` is
  `auto|zstd|jxl|none` (default `auto`; unknown values exit `2`). `--name`
  overrides the display name, `--sender` the sender device name. It probes
  `https://` first and falls back to `http://` when the daemon runs with
  `--no-tls`; over TLS it trusts `<state>/tls/ca.pem` (pass `--state` when the
  daemon uses a custom state dir) and dials `127.0.0.1` as `localhost` so the
  certificate matches. The token comes from `--token`, then `BDROP_TOKEN`, then
  `<state>/pairing.json` (the pairing PIN works as a token too).
- `info` — with no target prints the local state summary (state dir, receive
  dir, pairing PIN/token if initialized); with `host:port` prints the JSON of
  `GET /api/info` for that daemon (pass `--state` to trust a custom state
  dir's CA).
- `discover` — browses `_bdrop._tcp.local` for `--timeout` ms (default
  `2000`) and prints `peers: N` plus one line per peer
  (`  <name>  host=<host>  port=<port>  ip=<ip>  txt=<txt>`, or
  `(no peers found)`). With `--qr`, also prints the local daemon's pairing URL
  and terminal QR built from `<state>/pairing.json` (`--port` in the URL,
  `http://` with `--no-tls`); exits `1` when the pairing record is missing.
- Exit codes: `0` success (including clean Ctrl+C on `receive`), `1`
  transfer/IO error, `2` usage error.

## Web UI

The daemon serves a single-page app at `/` (`web/index.html`, `web/app.js`,
`web/style.css` — vanilla HTML/CSS/JS, no build step):

- Phone-first responsive layout (390 px and up), dark and light themes, 46 px
  touch targets.
- Pair with the 6-digit PIN or open the QR link carrying `?t=<token>`; the
  token is stored in `localStorage` and sent as `Authorization: Bearer` on
  every `/api/*` call.
- Drop or pick files: the browser computes the BLAKE3 manifest itself with a
  streaming hasher (embedded pure-JS BLAKE3, verified against the official
  vectors and Blood's `std.hash.blake3`), offers the file and uploads the
  chunks with two-phase (hashing / uploading) progress and cancel.
- Transfers list with status, chunk progress, Accept/Reject for pending
  offers and a Download button for completed files.
- Live event log from `/api/events` (SSE when the server offers it, JSON
  polling otherwise), with a QR card for pairing a phone.

## Protocol

The full wire contract is in [docs/PROTOCOL.md](docs/PROTOCOL.md). Summary:

| Endpoint | Auth | Purpose |
|---|---|---|
| `GET /api/info` | — (public fields only) | Server identity, chunk size, pairing/TLS flags; `pairing_url` carries `?t=<token>` only for a valid bearer. |
| `POST /api/offer` | pairing token | Register a manifest; returns transfer id, missing chunks (resume), dedup flag, download token. |
| `POST /api/upload/{id}?chunk=<i>` | pairing token | Upload one chunk (raw bytes, or a zstd frame for `compression: zstd`); verified against its BLAKE3 leaf; idempotent. |
| `GET /api/download/{id}?token=<t>` | download token | Download a completed file (`Range: bytes=…` → 206/416). |
| `GET /api/events?since=<seq>` | pairing token | Progress events (`transfer.offered/accepted/progress/completed/failed/rejected`); SSE with `Accept: text/event-stream` or `?stream=1`. |
| `GET /api/transfers`, `GET /api/transfers/{id}` | pairing token | Transfer list / status (resume state). |
| `POST /api/accept/{id}`, `POST /api/reject/{id}` | pairing token | Manual accept/reject for pending offers (optional `Accept` JSON body). |
| `GET /`, `/app.js`, `/style.css` | — | Web UI. |

- **Chunks:** 4 MiB. **Hashes:** BLAKE3, 64-char lowercase hex.
- **Merkle tree:** leaves are `BLAKE3(chunk_i)`; `tree_root` is
  `BLAKE3(concat(raw leaf digests))`; `hash` is `BLAKE3(file)` (same as
  `b3sum`).
- **Auth:** uploads/control use the pairing PIN or QR token as
  `Authorization: Bearer <token>`; downloads use the per-transfer
  `download_token`. Tokens are compared in constant time.
- **Compression:** `manifest.compression` is `none`, `zstd` (per-chunk frames)
  or `jxl` (whole-file JPEG XL); `hash` and `original_size` always describe the
  original bytes, `size`/`chunk_hashes`/`tree_root` the wire bytes.
- **Errors:** JSON `{ "protocol": 1, "error": "<code>", "message": "…", "status": <http> }`.

## Benchmarks

`bench/run.ps1` builds the release binary, runs the loopback measurements with
fresh daemon state per run, verifies every received file with an independent
BLAKE3 implementation (Python `blake3`) and writes `bench/results.json`
(see [bench/README.md](bench/README.md) for the harness and results schema).

Recorded 2026-12-29 on Marks-laptop (Windows 11, Intel Core i5-13420H, 8 cores
/ 12 threads, 31.7 GB RAM, `bdrop 0.1.0`, Blood 0.0.22 release build), 3 runs
per config, all verified:

| 1 GiB loopback send | Runs | Median | Best | Range |
|---|---:|---:|---:|---|
| TLS on, `--streams 1` | 3 | 15.49 s · 69.3 MB/s | 110.5 MB/s | 9.72–15.51 s |
| TLS on, default (`--streams 4`) | 3 | **8.24 s · 130.3 MB/s** | **130.7 MB/s** | 8.22–8.27 s |
| TLS on, `--streams 8` | 3 | 16.58 s · 64.8 MB/s | 69.3 MB/s | 15.49–16.69 s |
| `--no-tls`, `--streams 1` | 3 | 11.18 s · 96.0 MB/s | 98.9 MB/s | 10.86–12.12 s |
| `--no-tls`, default (`--streams 4`) | 3 | 11.11 s · 96.7 MB/s | 112.3 MB/s | 9.57–14.55 s |
| `--no-tls`, `--streams 8` | 3 | 9.89 s · 108.5 MB/s | 109.0 MB/s | 9.86–10.04 s |

| Other measurements | Result |
|---|---|
| Resume after interrupt (1 GiB, TLS, 4 streams) | killed at 19/256 chunks; resumed send skipped 19 chunks, uploaded 237 chunks (994 MB) in 13.08 s (76.0 MB/s), BLAKE3 match |
| Dedup (re-send completed 1 GiB, TLS, 4 streams) | 2.45 s (438 MB/s logical; read + BLAKE3 + offer only), same id, no new file |
| zstd (32 MiB log-like text, `--compress zstd`) | 33,554,432 → 5,399,990 wire bytes (16.1%, 6.2× smaller), 0.42 s, bit-exact |
| JPEG XL (6,952,044-byte real JPEG, `--compress auto`) | 6,952,044 → 5,475,611 bytes (78.8%, 21.2% smaller), 2.07 s incl. `cjxl`/`djxl`, manifest `compression: jxl`, received JPEG bit-exact |

MB/s is decimal (1 MB = 1,000,000 bytes) over the original file size, measured
by the client's own timer. The spread is machine variance on this laptop (disk
write-back of the received 1 GiB file while reading the source, plus CPU
scheduling): the default 4-stream TLS config was stable at 129.8–130.7 MB/s in
this session while 1- and 8-stream TLS runs varied between 64 and 110 MB/s.
One earlier 4-stream plain-HTTP test run hit a transient
`cannot reach … while uploading chunk 169` transport error (the server stayed
up; re-running the send resumed from the missing chunks and completed); the
harness retries such transport errors via resume and records `retries` /
`retry_note`. Re-run `bench/run.ps1` to refresh `bench/results.json` on your
machine.

## Repository layout

```
bdrop/
  package.blood, package.lock
  lib.blood            public API facade (VERSION, Error, now_ms, send_file_to, serve)
  protocol.blood       wire types + validation: Manifest, ChunkHeader, Offer, Accept,
                       OfferResponse, ChunkAck, TransferInfo, InfoResponse, ErrorBody,
                       Event, error codes
  transport.blood      HTTP app layer, JSON API, SSE events, Range downloads, TLS/plain
                       serve, static web files
  transfer.blood       sender/receiver state machines, parallel chunk streams, resume,
                       dedup, finalize, compression wiring
  chunk.blood          chunking, BLAKE3 Merkle tree, verify, streaming file hash
  compress.blood       zstd chunk frames + JPEG XL lossless JPEG recompression (cjxl/djxl)
  discovery.blood      LAN address pick, pairing URL, mDNS announce/browse
  pairing.blood        pairing PIN/token generation, persistence, rotation, constant-time check
  qr.blood             pure-Blood QR encoder (byte mode, ECC M, v1-10) + SVG/PNG/terminal renderers
  store.blood          transfer table + atomic resume-state snapshot (transfers.json)
  main.blood           CLI entry: serve / send / info / receive / discover
  web/                 index.html, app.js (embedded BLAKE3 + QR), style.css
  bench/               run.ps1 harness, results.json, README.md
  tests/               protocol, chunk, server, transfer, compress, transport,
                       discovery, cli/store tests
  docs/PROTOCOL.md     protocol spec
```

## Tests

```sh
blood check
blood test
```

67 tests across 8 files: `protocol_tests` (11), `chunk_tests` (5),
`server_tests` (5), `transfer_tests` (11), `compress_tests` (12),
`transport_tests` (8), `discovery_tests` (8), `cli_tests` (7, including the
atomic store). They cover BLAKE3 vectors and streaming hashing, chunking and
Merkle verification, manifest validation (including zstd/jxl rules), name
sanitization, JSON round trips, pairing tokens and rotation, the HTTP API
(offer/upload/download/events/SSE/Range/dedup/accept/reject and every error
path) on an in-memory filesystem, real-filesystem finalize and store round
trips, zstd and JPEG XL round trips with real JPEG fixtures, the QR encoder
against Nayuki vectors, mDNS query/announcement parsing, and CLI arg parsing /
discover formatting / receive-once completion. The JXL cases in
`compress_tests` and `transfer_tests` skip when `cjxl`/`djxl` are not
installed.

## Build notes

- Blood `0.0.22` (`toolchain: "0.0.22"` pinned in `package.blood`).
- Dependencies: `http` and `image` from the Blood package registry
  (`package.lock` pins the commits and hashes).
- Release build: `blood build bdrop.main --release --lto full -o bdrop.exe`
  (~3.75 MB native binary).
- JPEG XL is optional: install libjxl 0.13.0 (`cjxl`/`djxl`) on `PATH`, via
  the WinGet libjxl package, in `bin/` beside the `bdrop` executable, or set
  `BDROP_CJXL` / `BDROP_DJXL`. Without the tools, `--compress auto`/`jxl`
  falls back to raw (`none`); zstd is built into Blood and always available.
- No binaries, ROMs or large data files are committed (`.gitignore` excludes
  `*.exe`, `.blood/`, `*.part`, `bench/out/`).

## Roadmap

| Seam | Status |
|---|---|
| **S1 Transport & server** | **Landed:** TLS 1.3 by default (self-signed local CA + leaves, fingerprint at startup and in `/api/info`), SSE `/api/events`, `Range` downloads, auth-gated `pairing_url`. **HTTP/2 deferred:** Blood 0.0.22's TLS reactor speaks HTTP/1.1 only (ALPN values other than `http/1.1` fail closed) and `H2Socket` has no App/Exchange integration; clients offering `h2` negotiate `http/1.1`. Design notes for a future pass are in `docs/PROTOCOL.md` §1. |
| **S2 Transfer engine** | **Landed:** parallel chunk streams via `Client.execute_all` with `--streams N` (default 4), reactor client, resume and dedup; 1 GiB loopback 130.3 MB/s median (default 4-stream TLS config). |
| **S3 Compression & images** | **Landed:** zstd per-chunk frames and JPEG XL lossless JPEG recompression wired end to end (`--compress auto\|zstd\|jxl\|none`, manifest validation, sender/receiver, bit-exact round trip). Thumbnails were not implemented in v0.1.0. |
| **S4 Discovery & pairing** | **Landed:** mDNS `_bdrop._tcp.local` announce/browse, QR encoder + SVG/PNG/terminal renderers, `http(s)://` pairing URL, PIN rotation/expiry. Open: `/api/info` `pairing_url` does not carry `fp` yet. |
| **S5 Web UI** | **Landed:** phone-first responsive UI, QR pairing, streaming BLAKE3 hashing, per-file/overall progress with cancel, accept/reject, SSE + polling fallback, dark/light theme. |
| **S6 CLI & daemon** | **Landed:** `bdrop serve` (mDNS advertising, `--no-mdns`), `bdrop receive` (`--once`, pairing URL + terminal QR, clean Ctrl+C), `bdrop discover` (`--qr`), atomic `transfers.json` store. |
| **S7 Benchmarks & tests** | **Landed:** `bench/run.ps1` harness, `bench/results.json`, `bench/README.md`, 67 tests. |

## License

MIT — see [LICENSE](LICENSE).
