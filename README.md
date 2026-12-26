# bdrop

Hyper-fast cross-platform file & image transfer in [Blood](https://github.com/anomalyco/blood): one-click send from a phone or any browser to your laptop and back, and between devices on the same network. Small native binary, BLAKE3-verified chunked transfers with resume and dedup, a JSON API, and a zero-build web UI served by the daemon.

> **Status: v0.1.0 in progress (S1 transport landed).** The repo layout, the wire contract ([docs/PROTOCOL.md](docs/PROTOCOL.md)), the BLAKE3 chunking/Merkle code, the HTTP JSON API, the CLI (`serve`, `send`, `info`) and a working web UI are in place and tested on loopback. **TLS 1.3 is on by default** (self-signed local CA, fingerprint in `/api/info` and at startup), `/api/events` streams SSE, and downloads honour `Range`. Parallel streams, zstd/JPEG XL, mDNS discovery and `receive`/`discover` land in the remaining seams (see [Roadmap](#roadmap)).

## Quick start

Requires the Blood 0.0.22 toolchain (`blood` on `PATH`).

```sh
blood build bdrop.main --release --lto full -o bdrop.exe
./bdrop.exe --help
```

Start the daemon (listens on `0.0.0.0` so a phone on the same Wi-Fi can reach
it; `--host 127.0.0.1` for loopback only, `--no-tls` for plain HTTP debugging):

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
`BDROP_TOKEN`):

```sh
$ ./bdrop.exe send C:/Users/marki/.capy/work/bdrop-test/rand10.bin 127.0.0.1:7717
sent rand10.bin (10485883 bytes, 3 chunks) to https://localhost:7717 in 253 ms
  id:     e6042ae295357b52
  blake3: af96a62c64d6dd4738c4ede40843376db08bb82b7c4d49e5dbbed67d19b2f3dc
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

## CLI

```
bdrop serve [--port 7717] [--host 0.0.0.0] [--dir <receive dir>] [--state <state dir>]
            [--web <web dir>] [--device <name>] [--manual-accept] [--no-tls]
bdrop send <file> <host:port> [--token <pairing token>] [--name <display name>] [--sender <device name>] [--state <dir>]
bdrop info [host:port] [--state <dir>]
bdrop receive [host:port]      (stub in the skeleton; S6)
bdrop discover                 (stub in the skeleton; S4)
bdrop --version
bdrop --help
```

- `serve` — starts the daemon over TLS 1.3. State (pairing token, transfer
  table, partial files, `tls/` certificates) lives in `~/.bdrop` (`--state`
  overrides); received files go to `~/.bdrop/received` (`--dir` overrides).
  `--manual-accept` makes incoming offers wait for `POST /api/accept/{id}` (or
  the web UI's Accept button). `--no-tls` serves plain HTTP for local
  debugging.
- `send` — builds the manifest (4 MiB chunks, BLAKE3 per chunk, BLAKE3 Merkle
  root, whole-file BLAKE3), offers it, uploads the missing chunks and prints
  the transfer id and digest. It probes `https://` first and falls back to
  `http://` when the daemon runs with `--no-tls`; over TLS it trusts
  `<state>/tls/ca.pem` (pass `--state` when the daemon uses a custom state
  dir) and dials `127.0.0.1` as `localhost` so the certificate matches.
- `info` — prints the local pairing/state summary, or `GET /api/info` JSON
  for a remote daemon.
- Exit codes: `0` success, `1` transfer/IO error, `2` usage error.

## Web UI

The daemon serves a single-page app at `/` (`web/index.html`, `web/app.js`,
`web/style.css` — vanilla HTML/CSS/JS, no build step):

- Pair with the 6-digit PIN (or open the QR link carrying `?t=<token>`).
- Drop or pick files: the browser computes the BLAKE3 manifest itself
  (embedded pure-JS BLAKE3, verified against the official vectors and
  Blood's `std.hash.blake3`), offers the file and uploads the chunks with a
  progress bar.
- Transfers list with status, chunk progress, Accept/Reject for pending
  offers and a Download button for completed files.
- Live event log from `/api/events` (SSE when the server offers it, JSON polling otherwise).

## Protocol

The full wire contract is in [docs/PROTOCOL.md](docs/PROTOCOL.md). Summary:

| Endpoint | Auth | Purpose |
|---|---|---|
| `GET /api/info` | — | Server identity, chunk size, pairing/TLS flags. |
| `POST /api/offer` | pairing token | Register a manifest; returns transfer id, missing chunks (resume), dedup flag, download token. |
| `POST /api/upload/{id}?chunk=<i>` | pairing token | Upload one chunk (raw bytes); verified against its BLAKE3 leaf; idempotent. |
| `GET /api/download/{id}?token=<t>` | download token | Download a completed file. |
| `GET /api/events?since=<seq>` | pairing token | Progress events (`transfer.offered/accepted/progress/completed/failed/rejected`). |
| `GET /api/transfers`, `GET /api/transfers/{id}` | pairing token | Transfer list / status (resume state). |
| `POST /api/accept/{id}`, `POST /api/reject/{id}` | pairing token | Manual accept/reject for pending offers (optional `Accept` JSON body). |
| `GET /`, `/app.js`, `/style.css` | — | Web UI. |

- **Chunks:** 4 MiB. **Hashes:** BLAKE3, 64-char lowercase hex.
- **Merkle tree:** leaves are `BLAKE3(chunk_i)`; `tree_root` is
  `BLAKE3(concat(raw leaf digests))`; `hash` is `BLAKE3(file)` (same as
  `b3sum`).
- **Auth:** uploads/control use the pairing PIN or QR token as
  `Authorization: Bearer <token>`; downloads use the per-transfer
  `download_token`.
- **Errors:** JSON `{ "protocol": 1, "error": "<code>", "message": "…", "status": <http> }`.

## Repository layout

```
bdrop/
  package.blood, package.lock
  lib.blood            public API facade (VERSION, Error, now_ms, send_file_to, serve)
  protocol.blood       wire types + validation: Manifest, ChunkHeader, Offer, Accept,
                       OfferResponse, ChunkAck, TransferInfo, InfoResponse, ErrorBody,
                       Event, error codes
  transport.blood      HTTP app layer, JSON API, events, static web files (S1 seam)
  transfer.blood       sender/receiver state machines, resume, finalize (S2 seam)
  chunk.blood          chunking, BLAKE3 Merkle tree, verify, streaming file hash
  compress.blood       zstd chunks + JPEG XL lossless JPEG recompression (S3)
  discovery.blood      LAN address pick, http QR pairing URL, mDNS announce/browse (S4)
  pairing.blood        pairing PIN/token generation, persistence, rotation, constant-time check (S4)
  qr.blood             pure-Blood QR encoder (byte mode, ECC M, v1-10) + SVG/PNG/terminal renderers
  store.blood          transfer table + resume state snapshot (S6 seam)
  main.blood           CLI entry: serve / send / info / receive / discover
  web/                 index.html, app.js (embedded BLAKE3), style.css
  bench/               benchmark harness + results.json (S7)
  tests/               protocol, chunk, server tests (blood test)
  docs/PROTOCOL.md     protocol spec
```

## Tests

```sh
blood check
blood test
```

21 tests cover the BLAKE3 vectors and streaming file hash, chunking and
Merkle verification, manifest validation, name sanitization, JSON round trips
(including `ChunkHeader` and `Accept`), pairing tokens, the HTTP API
(offer/upload/download/events/dedup/accept/reject, optional `Accept` body
validation and every error path) on an in-memory filesystem, and a
real-filesystem `write_at` + finalize round trip.

## Build notes

- Blood `0.0.22` (`toolchain: "0.0.22"` pinned in `package.blood`).
- Dependency: `http` from the Blood package registry (`package.lock` pins the
  `v0.0.22` commit and hash).
- Release build: `blood build bdrop.main --release --lto full -o bdrop.exe`
  (~2.5 MB native binary).
- No binaries, ROMs or large data files are committed (`.gitignore` excludes
  `*.exe`, `.blood/`, `*.part`).

## Roadmap

| Seam | Scope |
|---|---|
| **S1 Transport & server** | **Landed:** TLS 1.3 by default (self-signed CA + leaves, fingerprint in `/api/info`), SSE `/api/events`, `Range` downloads, `pairing_url`. HTTP/2 is not served: Blood 0.0.22's TLS reactor is HTTP/1.1-only. |
| **S2 Transfer engine** | Parallel chunk streams, pipelining, backpressure, 1 GB loopback ≥ 100 MB/s. |
| **S3 Compression & images** | zstd per-chunk frames; JPEG XL lossless recompression (bit-exact round trip); thumbnails. zstd + JXL implemented in `compress.blood` (via `cjxl`/`djxl`); manifest validation + receive wiring pending. |
| **S4 Discovery & pairing** | **Landed:** mDNS/DNS-SD `_bdrop._tcp.local` announce/browse, QR encoder + renderers, `http://` pairing URL, PIN rotation/expiry. |
| **S5 Web UI** | Polished responsive UI, QR pairing, history. |
| **S6 CLI & daemon** | `bdrop receive`, `bdrop discover`, journaled store. |
| **S7 Benchmarks & tests** | Benchmark harness + `bench/results.json`, integration tests. |

## License

MIT — see [LICENSE](LICENSE).
