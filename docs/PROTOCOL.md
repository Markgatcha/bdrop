# bdrop protocol — version 1

Status: **v0.1.0 skeleton**. This document is the shared contract for every
bdrop seam (S1–S7). The JSON shapes, endpoints, error codes and the BLAKE3
Merkle layout below are what the skeleton implements and what later seams
extend without breaking.

- Protocol version: `1` (`PROTOCOL_VERSION` in `protocol.blood`)
- Default port: `7717`
- Chunk size: `4 MiB` (`4 194 304` bytes)
- Hash: BLAKE3, 256-bit, lowercase hex (`64` characters)
- Encoding: JSON (UTF-8) for control messages, raw bytes for chunk bodies and
  downloads

## 1. Transport

| | v0.1.0 (S1 landed) |
|---|---|
| Scheme | `https://` TLS 1.3 by default; `--no-tls` serves plain `http://` for local debugging |
| Certificates | self-signed P-256 CA + leaves generated on first run into `<state_dir>/tls/` |
| HTTP | HTTP/1.1 (ALPN `http/1.1`) |
| Bind | `0.0.0.0:7717` by default (`--host 127.0.0.1` for loopback only) |
| Events | `GET /api/events` JSON poll, or SSE (`Accept: text/event-stream` / `?stream=1`) |
| Downloads | `GET /api/download/{id}` supports `Range: bytes=...` (206 / 416) |

TLS details:

- On first start the daemon mints a local CA (`CN=bdrop local CA`) and two P-256
  leaves signed by it: `ip.pem` for the primary LAN IPv4 address (or `127.0.0.1`
  when offline) and `localhost.pem` for the DNS name `localhost`. `ip.pem` is the
  fallback identity (connections without SNI, e.g. by IP address);
  `localhost.pem` is selected by SNI `localhost`. Material lives in
  `<state_dir>/tls/` (`ca.pem`, `ca.key`, `ip.pem`, `ip.key`, `localhost.pem`,
  `localhost.key`, `ip.host`, `fingerprint.txt`) and is regenerated when the
  primary address changes.
- `GET /api/info` reports `"tls": true`, the BLAKE3 fingerprint (hex) of the
  leaf certificate, and `pairing_url`.
- `bdrop send` / `bdrop info` probe `https://` first and fall back to `http://`
  when the daemon runs with `--no-tls`. Over TLS they trust the local CA in
  `<state_dir>/tls/ca.pem` (pass `--state <dir>` when the daemon uses a
  non-default state dir) and dial `127.0.0.1` as `localhost` so the
  certificate's `localhost` identity matches.
- HTTP/2 is not served: Blood 0.0.22's TLS reactor speaks HTTP/1.1 only (ALPN
  values other than `http/1.1` fail closed) and `H2Socket` has no App/Exchange
  integration. Clients that offer `h2` negotiate `http/1.1`.
- The certificate is self-signed: browsers show a warning on first visit
  (accept once); the CLI verifies the chain against the local CA.

Request bodies:

- JSON endpoints: `Content-Type: application/json`, UTF-8.
- Chunk uploads: `Content-Type: application/octet-stream`, raw chunk bytes.
- Server body limit: 64 MiB per request (a 4 MiB chunk plus framing fits with
  room for large manifests).

## 2. Authentication

Two independent tokens, both random and both required:

### 2.1 Pairing token (uploads and control)

On first run the daemon generates and persists `<state_dir>/pairing.json`:

```json
{ "pin": "123456", "token": "0123456789abcdef0123456789abcdef", "created_ms": 1798258294712 }
```

- `pin` — 6 decimal digits, shown on the daemon console and by `bdrop info`.
- `token` — 32 lowercase hex characters (128 bits), embedded in the QR URL
  (`http(s)://<host>:<port>/?t=<token>`, with `&fp=<fingerprint>` appended when
  TLS is on; see §6).

Every control endpoint except `GET /api/info` and the static web assets
requires the pairing token as either the PIN or the QR token. `GET /api/info`
answers without auth, but only reveals the token-bearing `pairing_url` to a
caller that presents a valid bearer token (see §4.1):

```
Authorization: Bearer <pin-or-token>
```

Missing or wrong token → `401 unauthorized` with
`WWW-Authenticate: Bearer realm="bdrop"`. Comparison is constant-time
(`ct_eq`). The token never travels in a request body or query string.

### 2.2 Per-session download token

Each transfer gets its own `download_token` (32 lowercase hex characters,
128 bits) when the offer is created. It is returned to the uploader in the
`POST /api/offer` response and to paired clients in `GET /api/transfers` /
`GET /api/transfers/{id}`.

`GET /api/download/{id}` requires that token, as `?token=<download_token>` or
`Authorization: Bearer <download_token>`:

- missing token → `401 unauthorized`
- wrong token → `403 forbidden`
- pairing tokens are **not** accepted for downloads

The web UI builds download links as
`/api/download/{id}?token=<download_token>`.

## 3. Data model

### 3.1 Manifest

```json
{
  "protocol": 1,
  "name": "holiday.mp4",
  "size": 10485883,
  "mime": "video/mp4",
  "chunk_size": 4194304,
  "chunks": 3,
  "hash": "af96a62c64d6dd4738c4ede40843376db08bb82b7c4d49e5dbbed67d19b2f3dc",
  "tree_root": "…64 hex…",
  "chunk_hashes": ["…64 hex…", "…64 hex…", "…64 hex…"],
  "compression": "none",
  "original_size": 10485883,
  "sender": "Marks-laptop",
  "created_ms": 1798258294712
}
```

| Field | Type | Meaning |
|---|---|---|
| `protocol` | u64 | Must be `1`. |
| `name` | str | Leaf file name only (no path). Validated by `sanitize_name`: 1–255 bytes, no `/ \ : * ? " < > \|`, no control bytes, not `.`/`..`, no trailing dot or space, not a Windows reserved device name (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`). |
| `size` | u64 | File length in bytes (`0` allowed). Max `4 TiB` (`MAX_FILE_BYTES`). |
| `mime` | str | Best-effort type from the extension; `application/octet-stream` when unknown. |
| `chunk_size` | u64 | Must be `4 194 304` (4 MiB). |
| `chunks` | u64 | `ceil(size / chunk_size)`; `0` for an empty file. |
| `hash` | str | BLAKE3 of the whole file (identical to `b3sum <file>`). |
| `tree_root` | str | BLAKE3 Merkle root over `chunk_hashes` (see 3.2). |
| `chunk_hashes` | [str] | BLAKE3 of each chunk in order; length must equal `chunks`. |
| `compression` | str | `"none"`, `"zstd"` or `"jxl"` (see 3.7). `hash`/`original_size` always describe the original bytes. |
| `original_size` | u64 | Must equal `size` when `compression` is `"none"` or `"zstd"`; for `"jxl"` it is the original JPEG length (`1..MAX_FILE_BYTES`, may differ from `size`). |
| `sender` | str | Sender device name (informational). |
| `created_ms` | u64 | Sender wall clock, milliseconds since the Unix epoch. |

### 3.2 Chunking and the BLAKE3 Merkle tree

For a file of `size` bytes with `chunk_size = 4 MiB`:

- `chunks = ceil(size / chunk_size)` (`0` for an empty file).
- Chunk `i` covers `[i * chunk_size, min(size, (i + 1) * chunk_size))`.
  Every chunk except the last is exactly `chunk_size` bytes; the last is
  `size - (chunks - 1) * chunk_size` bytes.
- **Leaves:** `chunk_hashes[i] = hex(BLAKE3(chunk_i))`.
- **Merkle root:** `tree_root = hex(BLAKE3(chunk_hashes[0] || … || chunk_hashes[n-1]))`
  where each leaf contributes its raw 32 bytes (not its hex text). For an
  empty file (`chunks == 0`) the root is `BLAKE3("")` =
  `af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262`.
- **File identity:** `hash = hex(BLAKE3(file))`, the same digest `b3sum`
  prints. For an empty file `hash == tree_root == BLAKE3("")`.

The server checks `tree_root` against `chunk_hashes` when it receives an
offer (`400 manifest_mismatch` on disagreement), checks every chunk against
its leaf (`422 chunk_hash_mismatch`), and checks the assembled file against
`hash` before publishing it (`422 file_hash_mismatch`).

### 3.3 Transfer states

```
pending ──accept──▶ accepted ──first chunk──▶ receiving ──last chunk──▶ complete
   │                   │                          │
   └────reject─────────┴──────────reject──────────┴──▶ rejected
                       │                          │
                       └──────hash mismatch───────┴──▶ failed
```

- `pending` — offer received, waiting for a human/CLI accept
  (`--manual-accept`). With auto-accept (default) offers start `accepted`.
- `accepted` — uploads allowed.
- `receiving` — at least one chunk stored.
- `complete` — all chunks stored, `hash` verified, file published in the
  receive directory.
- `rejected` — refused by the receiver; uploads answer `409 transfer_rejected`.
- `failed` — verification or IO failure; uploads answer `409 transfer_failed`.

### 3.4 Chunk framing (`ChunkHeader`)

Each chunk is uploaded on its own request; its framing metadata is:

```json
{
  "protocol": 1,
  "id": "e6042ae295357b52",
  "chunk": 1,
  "offset": 4194304,
  "size": 4194304,
  "hash": "…64 hex leaf…"
}
```

| Field | Type | Meaning |
|---|---|---|
| `protocol` | u64 | `1`. |
| `id` | str | Transfer id (16 lowercase hex). |
| `chunk` | u64 | Chunk index, `0 <= chunk < chunks`. |
| `offset` | u64 | `chunk * chunk_size` — byte offset of the chunk in the original file. |
| `size` | u64 | `chunk_len(size, chunk_size, chunk)` — `chunk_size` except for the last chunk. |
| `hash` | str | `chunk_hashes[chunk]`, the BLAKE3 leaf the body must match. |

On the wire the index travels as `?chunk=<n>` (or `X-Bdrop-Chunk: <n>`) on
`POST /api/upload/{id}`; the request body is the raw chunk bytes and the
response is a `ChunkAck` echoing `chunk`, `size` and `hash`.
`chunk_header()` in `protocol.blood` derives this object from a manifest;
S2 uses it to schedule parallel streams and S3 to describe compressed chunks
(where the body length differs from `size`, which always counts original
bytes).

### 3.5 Accept decision (`Accept`)

`POST /api/accept/{id}` and `POST /api/reject/{id}` take the transfer id in
the path and accept an **optional** JSON body:

```json
{ "protocol": 1, "id": "e6042ae295357b52", "accept": true }
```

- `accept: true` is the accept endpoint, `accept: false` the reject endpoint.
- An empty body is valid (the endpoint alone decides).
- A non-empty body must decode as `Accept` (`400 malformed_payload`), carry
  `protocol: 1` (`400 unsupported_protocol`), match the path id
  (`400 bad_request`) and match the endpoint's decision (`400 bad_request`).
- The response is the updated `TransferInfo`.

### 3.6 Wire type names

The shared contract in `protocol.blood` uses these names (the brief's
`Error` is `ErrorBody` in Blood; `bdrop.Error` in `lib.blood` is the CLI
error struct):

| Brief name | Blood type | Used by |
|---|---|---|
| `Manifest` | `Manifest` | `Offer.manifest`, `TransferInfo` fields |
| `ChunkHeader` | `ChunkHeader` | chunk upload framing (3.4) |
| `Offer` | `Offer` | `POST /api/offer` request |
| `Accept` | `Accept` | optional accept/reject body (3.5) |
| `Error` | `ErrorBody` | every non-2xx JSON response |

### 3.7 Compression modes (`zstd`, `jxl`)

`Manifest.compression` selects how the file's bytes travel. `hash` and
`original_size` always describe the **original** bytes; `chunk_hashes` and
`tree_root` always describe the bytes that are actually chunked on the wire.

| `compression` | Wire bytes | `size` / `chunks` / `chunk_hashes` | `hash` / `original_size` |
|---|---|---|---|
| `"none"` | the file | the file | the file (`original_size == size`) |
| `"zstd"` | per-chunk zstd frames (RFC 8878) | the original file: chunk `i` is `compress_chunk("zstd", chunk_i)` and must decode back to exactly `chunk_len(size, chunk_size, i)` bytes | the original file (`original_size == size`) |
| `"jxl"` | one JPEG XL file: the whole JPEG losslessly transcoded (`cjxl --lossless_jpeg=1`) | the JXL bytes: `size` is the JXL length, chunks are 4 MiB slices of the JXL file | the original JPEG (`original_size` = JPEG length, `hash` = BLAKE3 of the JPEG) |

**`zstd` (per chunk).** `compress_chunk("zstd", bytes)` returns one zstd
frame; `decompress_chunk("zstd", frame, original_len)` returns the original
chunk or `None` when the frame is corrupt or decodes to a different length.
Chunk hashes, resume and dedup are unchanged: they cover the uncompressed
chunk bytes, so a receiver verifies `BLAKE3(decompress(frame)) ==
chunk_hashes[i]` and a sender resumes by `chunk_hashes` as usual. The
upload body is the frame; `ChunkHeader.size` stays the original chunk length.

**`jxl` (whole file).** Only JPEGs (magic `FF D8 FF`) are attempted.
`jxl_encode(jpeg)` returns the JXL bytes only when `cjxl` succeeds, the JXL
is strictly smaller than the JPEG (lossless JPEG transcoding, not a pixel
re-encode), and decoding the JXL back with `djxl` reproduces the original
JPEG byte-for-byte (BLAKE3 match); otherwise it returns `None` and the sender
falls back to `"none"`. On receive, `jxl_decode(jxl, original_len)` returns
the JPEG bytes only when `djxl` succeeds and the length matches, and
`jxl_decode_verified(jxl, original_len, expected_hash)` additionally checks
`BLAKE3(result) == expected_hash` (the manifest `hash`); a mismatch fails the
transfer (`file_hash_mismatch`) rather than delivering wrong bytes. Because
the JXL is a single byte stream, `size`, `chunks`, `chunk_hashes` and
`tree_root` describe the JXL bytes while `hash` and `original_size` describe
the JPEG.

**Guards (both modes).** A non-JPEG input is never passed to `cjxl`
(`--lossless_jpeg=1` exits 0 on non-JPEG input and silently produces a lossy
VarDCT JXL). CMYK and truncated JPEGs make `cjxl` exit non-zero: the sender
falls back to the original bytes. Tiny JPEGs whose JXL would be larger are
skipped. Any tool failure (missing `cjxl`/`djxl`, non-zero exit, missing
output, decode-back mismatch) falls back to `"none"` on send and fails the
transfer on receive.

**Tools and temp files.** `cjxl` and `djxl` (libjxl 0.13.0) are resolved from
`BDROP_CJXL` / `BDROP_DJXL`, then `PATH` (`where.exe` / `which`), then the
WinGet libjxl package, then `bin/` beside the `bdrop` executable. `zstd` is
built into Blood (`std.compress.zstd`) and needs no external tool.
`compression_supported(mode)` reports `none`, `zstd` and `jxl`. Temp files
are written under `BDROP_TMP` when set (created if missing), else
`TEMP` / `TMP` / `TMPDIR`, use a per-call unique name, and are removed after
every call.

**Manifest validation.** `validate_manifest` accepts `"none"`, `"zstd"` and
`"jxl"` and rejects any other value with `400 unsupported_compression`. For
`"none"` and `"zstd"` it requires `original_size == size`; for `"jxl"` it
requires `size > 0` and `original_size` in `1..MAX_FILE_BYTES` (the original
JPEG length, which may differ from `size`). The `size` / `chunks` /
`chunk_hashes` / `tree_root` checks always apply to the wire bytes, and `hash`
must be a 64-character lowercase hex digest.

**Sender (`transfer.blood` `send_file_streams`, `bdrop send --compress`).**
`SendOptions.compression` (CLI `--compress`) selects the mode:

| `--compress` | Behaviour |
|---|---|
| `auto` (default) | `jxl_encode` the whole file; when it returns `Some(jxl)` the transfer is `"jxl"` (manifest over the JXL stream, `hash`/`original_size` over the JPEG), otherwise `"none"`. Non-JPEGs and JPEGs whose JXL is not strictly smaller or fails the decode-back check go as `"none"`. |
| `jxl` | Same as `auto` for JPEGs; falls back to `"none"` when `jxl_encode` returns `None`. |
| `zstd` | Manifest over the original file (`compression: "zstd"`, `original_size == size`); each uploaded chunk body is `zstd_compress(chunk_i)`, a frame that decodes back to the original chunk. |
| `none` | The file bytes unchanged (`compression: "none"`). |

`bdrop send` prints the compression used (`compression: jxl (… bytes JPEG ->
… bytes JXL)`, `compression: zstd (… bytes -> … wire bytes)`, or
`compression: none`). An unknown `--compress` value is a usage error (exit 2);
an unknown `SendOptions.compression` fails the send before any request.

**Receiver (`transfer.blood` `store_chunk` / `finalize_transfer`,
`transport.blood` `handle_upload`).** For `"zstd"`, the upload body is one
zstd frame: the server decodes it to exactly
`chunk_len(size, chunk_size, index)` bytes before the size check, the
`chunk_hashes[index]` check and the write to the partial file, so the partial
file always holds the original bytes. A corrupt frame or a frame that decodes
to a different length is rejected with `422 chunk_hash_mismatch` and nothing
is stored. For `"jxl"`, the uploaded chunks are slices of the JXL stream and
are verified against `chunk_hashes` as-is; `finalize_transfer` reassembles the
JXL stream, calls `jxl_decode_verified(jxl, original_size, hash)` and writes
the reconstructed JPEG to the receive directory (removing the JXL part file).
A decode failure or hash mismatch fails the transfer with
`422 file_hash_mismatch` and removes the part file. Because the receiver
reconstructs the original bytes before publishing, `/api/download/{id}` and
the receive directory always serve the original file. `ChunkAck.size` is the
chunk's original length (`chunk_len(size, chunk_size, index)`), not the
compressed frame length. Resume and dedup are keyed by `(hash, size,
chunk_size)`: a `"none"` and a `"zstd"` transfer of the same file share the
same key and can resume each other (the partial file holds original bytes in
both cases), while a `"jxl"` transfer has a different `size` and stays
separate.

**Capabilities.** `compress_chunk`, `decompress_chunk`, `jxl_encode`,
`jxl_decode`, `jxl_decode_verified` and `jxl_available` need
`{ std.sys.Fs, std.sys.Env, std.sys.Process }`; `send_file_streams`,
`finalize_transfer`, `handle_offer`, `handle_upload`, `BdropApp`,
`serve_plain`, `serve_tls`, `serve_http`, `send_file_to` and `serve` declare
`std.sys.Env` and `std.sys.Process` in their `needs`. `zstd_compress` /
`zstd_decompress` are pure.

## 4. Endpoints

All JSON responses carry `"protocol": 1`. Errors use the `ErrorBody` shape:

```json
{ "protocol": 1, "error": "unauthorized", "message": "pairing token required (Authorization: Bearer <PIN or QR token>)", "status": 401 }
```

### 4.1 `GET /api/info` — no auth required; `pairing_url` token needs auth

Server identity and capabilities. `tls`, `fingerprint`, `port` and the rest of
the identity fields are public. `pairing_url` carries the pairing token only
when the request presents a valid `Authorization: Bearer <pin-or-token>`;
unauthenticated (or wrongly authenticated) callers get the base URL without
`?t=` so the token is never disclosed on the LAN without the PIN.

Authenticated response:

```json
{
  "protocol": 1,
  "name": "bdrop",
  "version": "0.1.0",
  "device": "Marks-laptop",
  "port": 7717,
  "chunk_size": 4194304,
  "pairing_required": true,
  "pin_length": 6,
  "tls": true,
  "fingerprint": "234a81f1b446d13441249dbcc564f9b935132bd5120e88b684372f1c01c4b4b1",
  "pairing_url": "https://192.168.1.153:7717/?t=0123456789abcdef0123456789abcdef",
  "receive_dir": "C:/Users/marki/.bdrop/received",
  "auto_accept": true,
  "started_ms": 1798258294712,
  "transfers": 5
}
```

Unauthenticated response: the same document with
`"pairing_url": "https://192.168.1.153:7717/"` (no `?t=<token>`).

`tls` is `false` only when the daemon runs with `--no-tls` (then `fingerprint` is
empty). `pairing_url` is the URL the web UI / QR code should open:
`https://<lan-ip>:<port>/?t=<token>` when authenticated, and
`https://<lan-ip>:<port>/` otherwise (`http://` with `--no-tls`, `127.0.0.1`
when no LAN address is known). The web UI appends its stored token to the base
URL once paired.

### 4.2 `POST /api/offer` — pairing token

Registers a manifest and creates (or resumes) a transfer.

Request body (`Offer`):

```json
{ "protocol": 1, "manifest": { … } }
```

Response `201` (new transfer) or `200` (resumed or deduplicated)
(`OfferResponse`):

```json
{
  "protocol": 1,
  "id": "e6042ae295357b52",
  "status": "accepted",
  "dedup": false,
  "received_chunks": [],
  "missing_chunks": [0, 1, 2],
  "upload_url": "/api/upload/e6042ae295357b52",
  "download_url": "/api/download/e6042ae295357b52",
  "download_token": "eb822e69…32 hex…"
}
```

Semantics:

1. Validate `protocol`, the manifest (`validate_manifest`) and
   `tree_root == tree_root_of(chunk_hashes)`.
2. **Dedup:** if a `complete` transfer with the same `hash`, `size` and
   `chunk_size` exists, answer `200` with `status: "complete"`,
   `dedup: true`, `missing_chunks: []` and the existing `id`. The sender is
   done.
3. **Resume:** if a `pending`/`accepted`/`receiving` transfer with the same
   `hash`, `size` and `chunk_size` exists, reuse it: answer `200` with its
   `id`, `received_chunks` and `missing_chunks`. The sender uploads only the
   missing chunks.
4. Otherwise create a new transfer: random 16-hex `id`, random 32-hex
   `download_token`, partial file `<state_dir>/parts/<id>.part`. With
   auto-accept the status is `accepted`, else `pending`.
5. An empty file (`chunks == 0`) is finalized immediately: the response has
   `status: "complete"`.

Errors: `400 malformed_payload`, `400 unsupported_protocol`,
`400 invalid_name`, `400 invalid_manifest`, `400 unsupported_compression`,
`400 manifest_mismatch`, `401 unauthorized`.

### 4.3 `POST /api/upload/{id}` — pairing token

Uploads one chunk. The chunk index comes from `?chunk=<n>` or the
`X-Bdrop-Chunk: <n>` header (query wins). Body is the raw chunk bytes
(`application/octet-stream`).

Response `200` (`ChunkAck`):

```json
{
  "protocol": 1,
  "id": "e6042ae295357b52",
  "chunk": 0,
  "size": 4194304,
  "hash": "…chunk leaf…",
  "duplicate": false,
  "received": 1,
  "chunks": 3,
  "complete": false,
  "status": "receiving"
}
```

Semantics:

1. `id` must be 16 lowercase hex and known (`404 not_found`).
2. Status must be `accepted` or `receiving`:
   - `pending` → `409 transfer_not_accepted`
   - `complete` → `409 transfer_complete`
   - `rejected` → `409 transfer_rejected`
   - `failed` → `409 transfer_failed`
3. Chunk index must parse and be `< chunks` (`400 bad_request`,
   `400 chunk_out_of_range`).
4. Body length must equal the chunk's expected length
   (`400 chunk_size_mismatch`). For `compression: "zstd"` the body is one
   zstd frame instead: it must decode to exactly
   `chunk_len(size, chunk_size, index)` bytes (`422 chunk_hash_mismatch` on a
   corrupt frame or wrong decoded length).
5. **Idempotent:** a chunk already received answers `200` with
   `duplicate: true` and the current counters.
6. BLAKE3 of the chunk bytes (after zstd decompression for `"zstd"`) must
   equal `chunk_hashes[index]` (`422 chunk_hash_mismatch`); nothing is stored
   on mismatch.
7. The chunk is written at offset `index * chunk_size` in the partial file
   and recorded; the transfer moves to `receiving`.
8. When the last missing chunk lands, the server verifies the partial file
   against `manifest.hash` and publishes it:
   - `"none"` / `"zstd"`: the partial file holds the original bytes; its
     BLAKE3 must equal `manifest.hash`;
   - `"jxl"`: the partial file holds the JXL stream; it is decoded with
     `jxl_decode_verified(jxl, original_size, hash)` and the reconstructed
     JPEG is written to the receive directory;
   - match → the file is published under a collision-free name (`name`,
     `stem (1).ext`, …), status `complete`, `complete: true` in the ack;
   - mismatch or decode failure → status `failed`, partial file removed,
     `422 file_hash_mismatch`.

`ChunkAck.size` is the chunk's original length
(`chunk_len(size, chunk_size, chunk)`), not the compressed body length.

Errors: `400 bad_request`, `400 chunk_out_of_range`,
`400 chunk_size_mismatch`, `401 unauthorized`, `404 not_found`,
`409 transfer_not_accepted`, `409 transfer_complete`, `409 transfer_rejected`,
`409 transfer_failed`, `422 chunk_hash_mismatch`, `422 file_hash_mismatch`,
`500 internal`.

### 4.4 `GET /api/download/{id}` — download token

Returns the stored file of a `complete` transfer.

- Auth: `?token=<download_token>` or `Authorization: Bearer <download_token>`.
  Missing → `401 unauthorized`; wrong → `403 forbidden`.
- Not complete → `409 transfer_not_complete`.
- Stored file missing on disk → `404 not_found`.
- Success `200`: body is the file bytes,
  `Content-Type: application/octet-stream`,
  `Content-Length: <size>`,
  `Content-Disposition: attachment; filename="<name>"`,
  `X-Bdrop-Hash: <manifest.hash>`.

`Accept-Ranges: bytes` is sent on every download response. A `Range` header is
honoured:

- `bytes=start-end`, `bytes=start-` and `bytes=-suffix` -> `206 Partial Content` with
  `Content-Range: bytes start-end/total` and the requested slice as the body.
- A syntactically valid range outside the file (or `end < start`) ->
  `416 Range Not Satisfiable` with `Content-Range: bytes */<total>`.
- Malformed or multi-range headers are ignored and the whole file is returned
  (`200`).

### 4.5 `GET /api/events?since=<seq>&limit=<n>` — pairing token

Returns the progress events with `seq > since` in order (`EventsResponse`).
`limit` defaults to `200`, clamped to `1..1000` (0 or out-of-range → 200).
The in-memory log keeps the most recent 2000 events.

```json
{
  "protocol": 1,
  "events": [
    {
      "seq": 4,
      "kind": "transfer.completed",
      "id": "e6042ae295357b52",
      "ts_ms": 1798258295000,
      "name": "rand10.bin",
      "size": 10485883,
      "hash": "af96a62c…",
      "chunks": 3,
      "received_chunks": 3,
      "received_bytes": 10485883,
      "status": "complete",
      "message": "stored as C:/Users/marki/.bdrop/received/rand10.bin"
    }
  ],
  "next": 4,
  "latest": 16
}
```

Event kinds: `transfer.offered`, `transfer.accepted`, `transfer.progress`,
`transfer.completed`, `transfer.failed`, `transfer.rejected`.

Polling: start with `since=0`, then pass the previous `next` as `since`.
`next` equals the last returned `seq` (or `since` when nothing is new);
`latest` is the newest sequence number the server has.

SSE: send `Accept: text/event-stream` (or `?stream=1`) and the same endpoint
answers `200 text/event-stream` with `Cache-Control: no-cache` and
`X-Accel-Buffering: no`:

```
retry: 1000

id: 1
event: transfer.offered
data: {"seq":1,"kind":"transfer.offered", ...}

```

Each frame carries `id: <seq>`, `event: <kind>` and `data: <Event JSON>`.
The stream is a bounded snapshot: it sends the events with `seq > since` (at most
`limit`) and closes, so `EventSource` reconnects after `retry` ms with
`Last-Event-ID: <last seq>`, which the server uses as `since` when no `since`
query parameter is given. Without the SSE request headers the endpoint
returns the JSON `EventsResponse` above.

### 4.6 `GET /api/transfers` — pairing token

```json
{ "protocol": 1, "transfers": [ TransferInfo, … ] }
```

`TransferInfo`:

```json
{
  "protocol": 1,
  "id": "e6042ae295357b52",
  "name": "rand10.bin",
  "size": 10485883,
  "mime": "application/octet-stream",
  "hash": "af96a62c…",
  "chunk_size": 4194304,
  "chunks": 3,
  "received_chunks": [0, 1, 2],
  "missing_chunks": [],
  "received_bytes": 10485883,
  "status": "complete",
  "direction": "in",
  "sender": "Marks-laptop",
  "created_ms": 1798258294712,
  "updated_ms": 1798258295000,
  "completed_ms": 1798258295000,
  "path": "C:/Users/marki/.bdrop/received/rand10.bin",
  "download_token": "eb822e69…",
  "error": ""
}
```

`error` is `""` unless `status == "failed"`, where it holds the error code
(`file_hash_mismatch`, `internal`).

### 4.7 `GET /api/transfers/{id}` — pairing token

Returns one `TransferInfo` (`404 not_found` for unknown or malformed ids).
This is the resume-status endpoint: `received_chunks` / `missing_chunks`
tell a sender exactly what is left.

### 4.8 `POST /api/accept/{id}` — pairing token

Moves a `pending` transfer to `accepted` and returns its `TransferInfo`.
Idempotent for `accepted`/`receiving`/`complete`. `409 conflict` for
`rejected`/`failed`. `404 not_found` for unknown ids. An optional `Accept`
body (`accept: true`) is validated as described in 3.5.

### 4.9 `POST /api/reject/{id}` — pairing token

Moves a `pending`/`accepted`/`receiving` transfer to `rejected`, removes its
partial file and returns its `TransferInfo`. Idempotent for `rejected`.
`409 conflict` for `complete`/`failed`. An optional `Accept` body
(`accept: false`) is validated as described in 3.5.

### 4.10 Static web UI — no auth

| Path | File | Content-Type |
|---|---|---|
| `GET /` | `<web_dir>/index.html` | `text/html; charset=utf-8` |
| `GET /app.js` | `<web_dir>/app.js` | `text/javascript; charset=utf-8` |
| `GET /style.css` | `<web_dir>/style.css` | `text/css; charset=utf-8` |

If `<web_dir>/index.html` is missing, `/` answers `200` with a small fallback
page explaining where to put the web files. The web UI pairs by storing the
PIN/QR token in `localStorage` and sending it as `Authorization: Bearer` on
every `/api/*` call.

## 5. Resume semantics

Resume is keyed by content identity (`hash`, `size`, `chunk_size`):

1. The sender builds the manifest and calls `POST /api/offer`.
2. The server answers with `received_chunks` and `missing_chunks` for the
   existing transfer (or `status: "complete"` + `dedup: true` when the file
   is already stored).
3. The sender uploads only `missing_chunks`, in any order, one
   `POST /api/upload/{id}?chunk=<i>` per chunk.
4. Re-uploading a received chunk is a no-op (`duplicate: true`), so a sender
   that lost track can safely retry.
5. A chunk that fails verification is not recorded; the sender retries it.
6. After a daemon restart, `<state_dir>/transfers.json` restores the transfer
   table and `<state_dir>/parts/<id>.part` keeps the received bytes, so
   resume keeps working across restarts.

The skeleton uploads chunks sequentially. S2 parallelizes the same requests
over multiple streams/connections; nothing in the wire contract changes.

## 6. Pairing token flow

1. `bdrop serve` loads `<state_dir>/pairing.json` or generates a fresh
   `pin` (6 digits) and `token` (32 hex) and writes it atomically. It prints
   both on startup; `bdrop info` prints them again.
2. The QR payload is the pairing URL
   `https://<lan-ip>:<port>/?t=<pairing_token>` (`http://` with `--no-tls`),
   also reported as `pairing_url` in `GET /api/info`. `discovery.blood`'s
   `qr_payload(host, port, fingerprint, token, tls)` builds the same URL with
   `&fp=<fingerprint>` appended when a fingerprint is given (`tls` defaults to
   `false`, i.e. the `http://` form for `--no-tls` daemons). The web UI accepts
   the token from `?t=` or `#pair=` and stores it in `localStorage`.
3. Clients send `Authorization: Bearer <pin-or-token>` on every control
   request. `bdrop send` resolves the token from `--token`, then
   `BDROP_TOKEN`, then `<state_dir>/pairing.json` (so a send on the daemon
   machine works without flags).
4. The server compares in constant time and answers `401 unauthorized` on
   mismatch.
5. PIN rotation: a pairing record is rotated after `PAIRING_TTL_MS` (24 h) or
   after `MAX_PIN_FAILURES` (5) failed attempts (`rotate_pairing`,
   `load_or_rotate_pairing` in `pairing.blood`). The TLS certificate
   fingerprint rides in `fp` once S1 turns TLS on.

### 6.1 Discovery (mDNS / DNS-SD)

`discovery.blood` announces and browses the service `_bdrop._tcp.local` on
224.0.0.251:5353:

| Record | Owner | Data |
|---|---|---|
| PTR | `_bdrop._tcp.local` | `<instance>._bdrop._tcp.local` |
| SRV | `<instance>._bdrop._tcp.local` | priority 0, weight 0, port (default 7717), target `<host>` |
| TXT | `<instance>._bdrop._tcp.local` | `v=1` plus optional `name=<device>` |
| A | `<host>` | the LAN IPv4 address |

- Instance label: `bdrop-<device>`; host: `<device>.local`.
- The LAN address is the first RFC 1918 address from
  `std.sys.Net.local_addrs()`, skipping loopback and 169.254/16 (Tailscale
  link-local on this laptop); see `pick_lan_ipv4`.
- `browse(timeout_ms)` sends a PTR query with the QU bit from an ephemeral UDP
  socket (`IP_MULTICAST_IF` set to the LAN address) and collects unicast
  replies; `advertise_open` / `advertise_announce` / `advertise_poll` /
  `advertise_close` run the responder on port 5353 (Windows: `ws2_32` FFI
  socket with `SO_REUSEADDR`, because the DNS Client service already owns
  5353 and `std.sys.Net.bind` sets `SO_EXCLUSIVEADDRUSE`).
- QR: `qr_payload(host, port, fingerprint, token, tls)` builds the pairing URL
  (`http://` by default, `https://` when `tls` is true); `qr_matrix` / `qr_svg` /
  `qr_png` / `qr_terminal` render it (byte mode, ECC M, versions 1-10, up to
  213 bytes).
- `bdrop serve` (and `bdrop receive`) advertise `_bdrop._tcp.local` as
  `bdrop-<device>` (`<device>.local`, TXT `v=1 name=<device>`, port from
  `--port`) while the server runs; `--no-mdns` turns advertising off.
- `bdrop discover [--timeout ms] [--qr]` browses `_bdrop._tcp.local` and prints
  each peer's name, host, port, ip and TXT; `--qr` also prints the local
  pairing URL (`<state>/pairing.json` + `local_ipv4()` + `qr_payload`) and its
  terminal QR.
- Firewall: inbound TCP 7717 (and UDP 5353 for peer discovery) must be allowed
  on the active network profile; the daemon must bind `0.0.0.0` (S1) for a
  phone to reach it.

### 6.2 CLI commands (S6)

| Command | Flags | Behaviour |
|---|---|---|
| `bdrop serve` | `--port 7717`, `--host 0.0.0.0`, `--dir <receive dir>`, `--state <state dir>`, `--web <web dir>`, `--device <name>`, `--manual-accept`, `--no-tls`, `--no-mdns` | Runs the daemon (TLS 1.3 by default) and advertises `_bdrop._tcp.local` over mDNS unless `--no-mdns` (or no LAN IPv4 address is available). |
| `bdrop receive` | same flags as `serve` plus `--once` | Runs the same server, prints the pairing URL and a terminal QR at startup, and with `--once` exits `0` after the first transfer that reaches `complete` (transfers already complete when it started do not count). Ctrl+C closes the signal watcher and exits `0`. |
| `bdrop discover` | `--timeout ms` (default `2000`), `--qr`, `--state <state dir>`, `--port 7717`, `--no-tls` | Browses `_bdrop._tcp.local` for `--timeout` ms and prints `peers: N` plus one line per peer (`name`, `host`, `port`, `ip`, `txt`). With `--qr`, also prints `pairing URL: <url>` and the terminal QR for the local daemon's pairing URL (`https://<lan-ip>:<port>/?t=<token>`, or `http://` with `--no-tls`); exits `1` when `<state>/pairing.json` is missing. |
| `bdrop send` | `<file> <host:port> [--token <t>] [--name <n>] [--sender <n>] [--streams N] [--state <dir>]` | Sends one file (see README). |
| `bdrop info` | `[host:port] [--state <dir>]` | Local pairing summary or remote `GET /api/info`. |

- `bdrop discover` prints peers as
  `  <name>  host=<host>  port=<port>  ip=<ip>  txt=<txt>` (or
  `  (no peers found)` when the browse times out with no answers).
- `bdrop receive --once` prints
  `received <name> (<size> bytes) -> <path>` plus the transfer id and BLAKE3
  digest when the transfer completes.
- Store: `<state_dir>/transfers.json` is replaced atomically on every state
  change (`std.sys.Fs.write_atomic`: exclusive sibling temp file + rename), so
  a crash mid-write leaves the previous snapshot intact; `load_store` treats a
  missing, malformed or foreign-version snapshot as an empty table.
- Exit codes: `0` success (including clean Ctrl+C on `receive`), `1`
  transfer/IO error, `2` usage error.

## 7. Error codes

| Code | HTTP | When |
|---|---|---|
| `bad_request` | 400 | Missing/invalid chunk index, malformed query, or `Accept` body that does not match the path/endpoint. |
| `malformed_payload` | 400 | Body is not a valid `Offer` or `Accept` JSON document. |
| `unsupported_protocol` | 400 | `protocol` is not `1`. |
| `invalid_name` | 400 | File name fails `sanitize_name` (traversal, reserved, control bytes…). |
| `invalid_manifest` | 400 | Chunk size, counts, hash format or `original_size` inconsistent (`original_size != size` for `"none"`/`"zstd"`; `size == 0` or `original_size == 0` for `"jxl"`). |
| `unsupported_compression` | 400 | `compression` is not one of `"none"`, `"zstd"`, `"jxl"`. |
| `manifest_mismatch` | 400 | `tree_root` does not match `chunk_hashes`. |
| `unauthorized` | 401 | Missing or wrong pairing token, or missing download token. |
| `forbidden` | 403 | Download token does not match the transfer. |
| `not_found` | 404 | Unknown transfer id, route, or stored file missing. |
| `method_not_allowed` | 405 | Wrong HTTP method for a known path (router). |
| `transfer_not_accepted` | 409 | Upload to a `pending` offer. |
| `transfer_complete` | 409 | Upload to a `complete` transfer. |
| `transfer_rejected` | 409 | Upload to a `rejected` transfer. |
| `transfer_failed` | 409 | Upload to a `failed` transfer. |
| `transfer_not_complete` | 409 | Download before the transfer is complete. |
| `conflict` | 409 | Accept/reject in a state that does not allow it. |
| `chunk_out_of_range` | 400 | Chunk index ≥ `chunks`. |
| `chunk_size_mismatch` | 400 | Chunk body length ≠ expected chunk length. |
| `chunk_hash_mismatch` | 422 | Chunk BLAKE3 ≠ `chunk_hashes[index]`, or a `"zstd"` frame is corrupt or decodes to the wrong length. |
| `file_hash_mismatch` | 422 | Assembled file BLAKE3 ≠ `manifest.hash`, or a `"jxl"` stream fails to decode to the original JPEG matching `manifest.hash`. |
| `internal` | 500 | IO or entropy failure on the server. |

## 8. Security notes

- **Path traversal:** the receive path is always
  `receive_dir / sanitize_name(manifest.name)`; names with separators,
  drive/ADS colons, `..`, control bytes, trailing dots/spaces or Windows
  device names are rejected at offer time. Collisions get a ` (n)` suffix,
  never an overwrite.
- **Uploads** require the pairing token; **downloads** require the
  per-session token; tokens are compared in constant time.
- **Integrity:** every chunk is verified against its Merkle leaf before it is
  stored, and the assembled file is verified against `hash` before it is
  published. A failed file is removed, never published.
- **Partial files** live under `<state_dir>/parts/` and are never served.
- **TLS:** TLS 1.3 is on by default with a self-signed local CA; the leaf
  fingerprint is printed at startup and reported by `/api/info`. `--no-tls`
  serves plain HTTP for local debugging only (`"tls": false`). Blood's TLS
  stack is pre-alpha and unaudited; the pairing token and download tokens are
  still required on every request, so a TLS downgrade never exposes the API.
- **Range:** `Range` is only honoured after the download token check; it never
  exposes bytes of a transfer the caller cannot already download.

## 9. Versioning and seam roadmap

`protocol` is `1` for all of v0.1.0. Additive fields are allowed within
version 1 (clients ignore unknown fields); breaking changes bump the version
and the server answers `400 unsupported_protocol` for other values.

| Seam | Adds without breaking v1 |
|---|---|
| S1 Transport | TLS 1.3 + HTTP/2 listener, SSE/WebSocket `/api/events`, `Range` downloads, `tls: true` + `fingerprint` in `/api/info`. |
| S2 Transfer engine | Parallel chunk streams, pipelining, backpressure; same endpoints and acks. |
| S3 Compression | **Landed:** `compression: "zstd"` per-chunk frames and `"jxl"` lossless JPEG recompression wired end to end (`--compress auto\|zstd\|jxl\|none`, manifest validation, sender/receiver); `hash`/`original_size` keep covering the original bytes (3.7). |
| S4 Discovery & pairing | **Landed:** mDNS `_bdrop._tcp.local` announce/browse, QR encoder + SVG/PNG/terminal renderers, `http(s)://` pairing URL (`qr_payload` takes `tls` and optional `fp`), PIN rotation/expiry. Open: `/api/info` `pairing_url` does not carry `fp` yet. |
| S5 Web UI | Richer UI over the same API; QR pairing link. |
| S6 CLI & store | **Landed:** `bdrop discover` (mDNS browse, `--qr` pairing URL + terminal QR), `bdrop receive` (one-shot `--once` server with QR and clean Ctrl+C), `bdrop serve` mDNS advertising (`--no-mdns`), atomic `transfers.json` snapshot. |
| S7 Bench & tests | Harness and results; no protocol change. |
