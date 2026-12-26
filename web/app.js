// bdrop web UI: pair with the daemon, send files (BLAKE3 manifest + 4 MiB
// chunks), watch transfers and progress events. Vanilla JS, no build step.
"use strict";

// ---------------------------------------------------------------------------
// BLAKE3 (hash mode, 32-byte output). Pure JS, verified against the official
// test vectors (empty, "abc") and against Blood's std.hash.blake3.
// ---------------------------------------------------------------------------
const B3_IV = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);
const B3_PERM = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];
const B3_CHUNK_START = 1, B3_CHUNK_END = 2, B3_PARENT = 4, B3_ROOT = 8;

function b3rotr(x, n) { return (x >>> n) | (x << (32 - n)); }

function b3g(s, a, b, c, d, mx, my) {
  s[a] = (s[a] + s[b] + mx) >>> 0;
  s[d] = b3rotr(s[d] ^ s[a], 16);
  s[c] = (s[c] + s[d]) >>> 0;
  s[b] = b3rotr(s[b] ^ s[c], 12);
  s[a] = (s[a] + s[b] + my) >>> 0;
  s[d] = b3rotr(s[d] ^ s[a], 8);
  s[c] = (s[c] + s[d]) >>> 0;
  s[b] = b3rotr(s[b] ^ s[c], 7);
}

function b3round(s, m) {
  b3g(s, 0, 4, 8, 12, m[0], m[1]);
  b3g(s, 1, 5, 9, 13, m[2], m[3]);
  b3g(s, 2, 6, 10, 14, m[4], m[5]);
  b3g(s, 3, 7, 11, 15, m[6], m[7]);
  b3g(s, 0, 5, 10, 15, m[8], m[9]);
  b3g(s, 1, 6, 11, 12, m[10], m[11]);
  b3g(s, 2, 7, 8, 13, m[12], m[13]);
  b3g(s, 3, 4, 9, 14, m[14], m[15]);
}

function b3compress(cv, blockWords, counter, blockLen, flags) {
  const s = new Uint32Array(16);
  for (let i = 0; i < 8; i++) s[i] = cv[i];
  s[8] = B3_IV[0]; s[9] = B3_IV[1]; s[10] = B3_IV[2]; s[11] = B3_IV[3];
  s[12] = counter >>> 0;
  s[13] = Math.floor(counter / 4294967296) >>> 0;
  s[14] = blockLen;
  s[15] = flags;
  let m = blockWords.slice();
  for (let r = 0; r < 7; r++) {
    b3round(s, m);
    if (r < 6) {
      const p = new Uint32Array(16);
      for (let i = 0; i < 16; i++) p[i] = m[B3_PERM[i]];
      m = p;
    }
  }
  for (let i = 0; i < 8; i++) {
    s[i] = (s[i] ^ s[i + 8]) >>> 0;
    s[i + 8] = (s[i + 8] ^ cv[i]) >>> 0;
  }
  return s;
}

function b3wordsFromBytes(bytes, off, len) {
  const w = new Uint32Array(16);
  for (let i = 0; i < len; i++) w[i >> 2] |= bytes[off + i] << ((i & 3) * 8);
  return w;
}

class B3ChunkState {
  constructor(counter) {
    this.cv = B3_IV.slice();
    this.counter = counter;
    this.block = new Uint8Array(64);
    this.blockLen = 0;
    this.blocksCompressed = 0;
    this.flags = B3_CHUNK_START;
  }
  len() { return 64 * this.blocksCompressed + this.blockLen; }
  startFlag() { return this.blocksCompressed === 0 ? B3_CHUNK_START : 0; }
  update(input) {
    let pos = 0;
    while (pos < input.length) {
      if (this.blockLen === 64) {
        const w = b3wordsFromBytes(this.block, 0, 64);
        const out = b3compress(this.cv, w, this.counter, 64, this.flags);
        this.cv = out.slice(0, 8);
        this.blocksCompressed++;
        this.block = new Uint8Array(64);
        this.blockLen = 0;
        this.flags = 0;
      }
      const take = Math.min(64 - this.blockLen, input.length - pos);
      this.block.set(input.subarray(pos, pos + take), this.blockLen);
      this.blockLen += take;
      pos += take;
    }
  }
  output() {
    const w = b3wordsFromBytes(this.block, 0, this.blockLen);
    return {
      inputCv: this.cv,
      blockWords: w,
      counter: this.counter,
      blockLen: this.blockLen,
      flags: this.flags | B3_CHUNK_END | this.startFlag(),
    };
  }
}

function b3outputCv(o) {
  return b3compress(o.inputCv, o.blockWords, o.counter, o.blockLen, o.flags).slice(0, 8);
}

function b3parentOutput(leftCv, rightCv) {
  const w = new Uint32Array(16);
  w.set(leftCv, 0);
  w.set(rightCv, 8);
  return { inputCv: B3_IV.slice(), blockWords: w, counter: 0, blockLen: 64, flags: B3_PARENT };
}

function b3rootBytes(o) {
  const words = b3compress(o.inputCv, o.blockWords, 0, o.blockLen, o.flags | B3_ROOT);
  const out = new Uint8Array(32);
  for (let i = 0; i < 8; i++) {
    out[i * 4] = words[i] & 0xff;
    out[i * 4 + 1] = (words[i] >>> 8) & 0xff;
    out[i * 4 + 2] = (words[i] >>> 16) & 0xff;
    out[i * 4 + 3] = (words[i] >>> 24) & 0xff;
  }
  return out;
}

function blake3(bytes) {
  let chunk = new B3ChunkState(0);
  const stack = [];
  let chunkCounter = 0;
  let pos = 0;
  while (pos < bytes.length) {
    if (chunk.len() === 1024) {
      const cv = b3outputCv(chunk.output());
      chunkCounter++;
      let total = chunkCounter;
      let newCv = cv;
      while ((total & 1) === 0) {
        const left = stack.pop();
        newCv = b3outputCv(b3parentOutput(left, newCv));
        total >>= 1;
      }
      stack.push(newCv);
      chunk = new B3ChunkState(chunkCounter);
    }
    const take = Math.min(1024 - chunk.len(), bytes.length - pos);
    chunk.update(bytes.subarray(pos, pos + take));
    pos += take;
  }
  let output = chunk.output();
  while (stack.length > 0) {
    const left = stack.pop();
    output = b3parentOutput(left, b3outputCv(output));
  }
  return b3rootBytes(output);
}

function b3hex(bytes) {
  const d = blake3(bytes);
  let s = "";
  for (let i = 0; i < d.length; i++) s += d[i].toString(16).padStart(2, "0");
  return s;
}

// ---------------------------------------------------------------------------
// bdrop client
// ---------------------------------------------------------------------------
const CHUNK_SIZE = 4 * 1024 * 1024;
const PROTOCOL = 1;
const TOKEN_KEY = "bdrop_token";

const $ = (id) => document.getElementById(id);

const state = {
  token: "",
  info: null,
  transfers: [],
  eventsSince: 0,
  pollTimer: null,
  uploading: false,
};

function loadToken() {
  let tok = "";
  try { tok = localStorage.getItem(TOKEN_KEY) || ""; } catch (e) { /* private mode */ }
  const qs = new URLSearchParams(location.search);
  if (qs.get("t")) tok = qs.get("t");
  if (location.hash.startsWith("#pair=")) tok = decodeURIComponent(location.hash.slice(6));
  if (tok) {
    state.token = tok;
    try { localStorage.setItem(TOKEN_KEY, tok); } catch (e) { /* ignore */ }
    if (location.hash.startsWith("#pair=") || qs.get("t")) {
      history.replaceState(null, "", location.pathname);
    }
  }
}

function saveToken(tok) {
  state.token = tok;
  try { localStorage.setItem(TOKEN_KEY, tok); } catch (e) { /* ignore */ }
}

function clearToken() {
  state.token = "";
  try { localStorage.removeItem(TOKEN_KEY); } catch (e) { /* ignore */ }
}

async function api(path, opts) {
  const o = Object.assign({}, opts || {});
  o.headers = Object.assign({}, o.headers || {});
  if (state.token) o.headers["Authorization"] = "Bearer " + state.token;
  const resp = await fetch(path, o);
  const text = await resp.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { /* not JSON */ }
  return { status: resp.status, text, json };
}

function fmtBytes(n) {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KiB";
  if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + " MiB";
  return (n / (1024 * 1024 * 1024)).toFixed(2) + " GiB";
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function setPaired(paired) {
  $("pair-card").hidden = paired;
  $("upload-card").hidden = !paired;
  $("transfers-card").hidden = !paired;
  $("events-card").hidden = !paired;
  const pill = $("conn-pill");
  pill.textContent = paired ? "paired" : "not paired";
  pill.className = "pill " + (paired ? "ok" : "bad");
}

async function loadInfo() {
  try {
    const r = await api("/api/info");
    if (r.status !== 200 || !r.json) throw new Error("HTTP " + r.status);
    state.info = r.json;
    $("foot-info").textContent =
      "bdrop " + r.json.version + " · protocol " + r.json.protocol + " · " + r.json.device +
      " · port " + r.json.port + " · chunk " + fmtBytes(r.json.chunk_size) +
      " · TLS " + (r.json.tls ? "on" : "off (skeleton)");
    $("pair-hint").textContent =
      "Enter the " + r.json.pin_length + "-digit PIN shown by `bdrop serve` on " + r.json.device +
      " (or open the QR link, which carries the pairing token).";
  } catch (e) {
    $("conn-pill").textContent = "offline";
    $("conn-pill").className = "pill bad";
  }
}

function renderTransfers() {
  const ul = $("transfers");
  ul.innerHTML = "";
  const list = state.transfers.slice().reverse();
  $("transfers-empty").hidden = list.length > 0;
  for (const t of list) {
    const li = document.createElement("li");
    li.className = "item";
    const pct = t.chunks > 0 ? Math.round((t.received_chunks.length / t.chunks) * 100) : (t.status === "complete" ? 100 : 0);
    const barCls = t.status === "complete" ? "ok" : (t.status === "failed" || t.status === "rejected" ? "bad" : "");
    let actions = "";
    if (t.status === "pending") {
      actions = '<button class="small ok" data-accept="' + esc(t.id) + '">Accept</button>' +
                '<button class="small danger" data-reject="' + esc(t.id) + '">Reject</button>';
    } else if (t.status === "complete") {
      actions = '<a class="link" href="/api/download/' + encodeURIComponent(t.id) + "?token=" + encodeURIComponent(t.download_token) +
                '" download="' + esc(t.name) + '"><button class="small ghost" type="button">Download</button></a>';
    }
    li.innerHTML =
      '<div class="item-top"><div style="min-width:0">' +
      '<div class="item-name">' + esc(t.name) + "</div>" +
      '<div class="item-meta">' + fmtBytes(t.size) + " · " + esc(t.status) +
      (t.chunks > 0 ? " · " + t.received_chunks.length + "/" + t.chunks + " chunks" : "") +
      (t.error ? " · " + esc(t.error) : "") + "</div></div>" +
      '<div class="item-actions">' + actions + "</div></div>" +
      '<div class="bar ' + barCls + '"><span style="width:' + pct + '%"></span></div>' +
      '<div class="item-meta">id ' + esc(t.id) + " · blake3 " + esc(t.hash.slice(0, 16)) + "…</div>";
    ul.appendChild(li);
  }
  ul.querySelectorAll("[data-accept]").forEach((b) => b.addEventListener("click", () => act(b.dataset.accept, "accept")));
  ul.querySelectorAll("[data-reject]").forEach((b) => b.addEventListener("click", () => act(b.dataset.reject, "reject")));
}

async function act(id, what) {
  const r = await api("/api/" + what + "/" + encodeURIComponent(id), { method: "POST" });
  if (r.status === 401) { clearToken(); setPaired(false); return; }
  await refreshTransfers();
}

async function refreshTransfers() {
  if (!state.token) return;
  const r = await api("/api/transfers");
  if (r.status === 401) { clearToken(); setPaired(false); return; }
  if (r.status === 200 && r.json) {
    state.transfers = r.json.transfers || [];
    renderTransfers();
  }
}

function appendEvent(ev) {
  const ul = $("events");
  const li = document.createElement("li");
  const ts = new Date(ev.ts_ms || Date.now()).toLocaleTimeString();
  li.innerHTML = '<span class="k">' + esc(ev.kind) + "</span> " + esc(ev.name || ev.id) +
    (ev.message ? " — " + esc(ev.message) : "") + " <span>" + ts + "</span>";
  ul.insertBefore(li, ul.firstChild);
  while (ul.children.length > 100) ul.removeChild(ul.lastChild);
}

async function pollEvents() {
  if (!state.token) return;
  try {
    const r = await api("/api/events?since=" + state.eventsSince + "&limit=200");
    if (r.status === 401) { clearToken(); setPaired(false); return; }
    if (r.status === 200 && r.json) {
      const evs = r.json.events || [];
      if (evs.length > 0) {
        for (const ev of evs) {
          appendEvent(ev);
          if (ev.kind && ev.kind.startsWith("transfer.")) refreshTransfers();
        }
        state.eventsSince = r.json.next;
      }
    }
  } catch (e) { /* retry on next tick */ }
}

function startPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = setInterval(pollEvents, 1000);
  pollEvents();
}

function buildManifest(name, bytes) {
  const size = bytes.length;
  const chunks = Math.ceil(size / CHUNK_SIZE);
  const chunkHashes = [];
  const rawLeaves = new Uint8Array(chunks * 32);
  for (let i = 0; i < chunks; i++) {
    const start = i * CHUNK_SIZE;
    const end = Math.min(size, start + CHUNK_SIZE);
    const d = blake3(bytes.subarray(start, end));
    rawLeaves.set(d, i * 32);
    let h = "";
    for (let j = 0; j < 32; j++) h += d[j].toString(16).padStart(2, "0");
    chunkHashes.push(h);
  }
  const treeRoot = b3hex(rawLeaves);
  const hash = b3hex(bytes);
  return {
    protocol: PROTOCOL,
    name,
    size,
    mime: mimeFor(name),
    chunk_size: CHUNK_SIZE,
    chunks,
    hash,
    tree_root: treeRoot,
    chunk_hashes: chunkHashes,
    compression: "none",
    original_size: size,
    sender: "browser",
    created_ms: Date.now(),
  };
}

function mimeFor(name) {
  const m = /\.([a-z0-9]+)$/i.exec(name);
  const ext = m ? m[1].toLowerCase() : "";
  const table = {
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp",
    jxl: "image/jxl", heic: "image/heic", svg: "image/svg+xml", mp4: "video/mp4", mov: "video/quicktime",
    webm: "video/webm", mp3: "audio/mpeg", wav: "audio/wav", flac: "audio/flac", pdf: "application/pdf",
    txt: "text/plain", md: "text/plain", json: "application/json", zip: "application/zip", gz: "application/gzip",
  };
  return table[ext] || "application/octet-stream";
}

function uploadItem(file) {
  const li = document.createElement("li");
  li.className = "item";
  li.innerHTML =
    '<div class="item-top"><div style="min-width:0"><div class="item-name">' + esc(file.name) + "</div>" +
    '<div class="item-meta">' + fmtBytes(file.size) + ' · <span data-role="state">hashing…</span></div></div></div>' +
    '<div class="bar"><span data-role="bar" style="width:0%"></span></div>';
  $("uploads").appendChild(li);
  const bar = li.querySelector('[data-role="bar"]');
  const stateEl = li.querySelector('[data-role="state"]');
  const setProgress = (pct, label) => {
    bar.style.width = pct + "%";
    if (label) stateEl.textContent = label;
  };
  return { li, setProgress };
}

async function uploadFile(file) {
  const ui = uploadItem(file);
  try {
    const buf = new Uint8Array(await file.arrayBuffer());
    ui.setProgress(0, "hashing " + fmtBytes(file.size) + "…");
    await new Promise((r) => setTimeout(r, 10));
    const manifest = buildManifest(file.name, buf);
    ui.setProgress(2, "offering…");
    const offer = await api("/api/offer", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ protocol: PROTOCOL, manifest }),
    });
    if (offer.status === 401) { clearToken(); setPaired(false); throw new Error("pairing token rejected"); }
    if (offer.status !== 200 && offer.status !== 201) {
      throw new Error((offer.json && offer.json.message) || ("offer failed: HTTP " + offer.status));
    }
    const or = offer.json;
    if (or.status === "complete") {
      ui.setProgress(100, or.dedup ? "already on server (dedup)" : "complete");
      ui.li.querySelector(".bar").classList.add("ok");
      refreshTransfers();
      return;
    }
    const have = new Set(or.received_chunks || []);
    let done = have.size;
    for (let i = 0; i < manifest.chunks; i++) {
      if (have.has(i)) continue;
      const start = i * CHUNK_SIZE;
      const end = Math.min(manifest.size, start + CHUNK_SIZE);
      const chunk = buf.subarray(start, end);
      ui.setProgress(Math.round((done / manifest.chunks) * 100), "uploading chunk " + (i + 1) + "/" + manifest.chunks + "…");
      const r = await api("/api/upload/" + encodeURIComponent(or.id) + "?chunk=" + i, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: chunk,
      });
      if (r.status !== 200) {
        throw new Error((r.json && r.json.message) || ("chunk " + i + " failed: HTTP " + r.status));
      }
      done++;
      ui.setProgress(Math.round((done / manifest.chunks) * 100), "uploaded " + done + "/" + manifest.chunks + " chunks");
    }
    ui.setProgress(100, "complete · blake3 " + manifest.hash.slice(0, 16) + "…");
    ui.li.querySelector(".bar").classList.add("ok");
    refreshTransfers();
  } catch (e) {
    ui.setProgress(100, "failed: " + (e && e.message ? e.message : e));
    ui.li.querySelector(".bar").classList.add("bad");
  }
}

function wire() {
  $("pair-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const tok = $("pair-input").value.trim();
    if (!tok) return;
    $("pair-error").hidden = true;
    saveToken(tok);
    const r = await api("/api/transfers");
    if (r.status === 401) {
      clearToken();
      $("pair-error").textContent = "That PIN or token was not accepted.";
      $("pair-error").hidden = false;
      return;
    }
    setPaired(true);
    await refreshTransfers();
    startPolling();
  });

  $("refresh-btn").addEventListener("click", refreshTransfers);

  const dz = $("dropzone");
  const input = $("file-input");
  input.addEventListener("change", () => {
    for (const f of input.files) uploadFile(f);
    input.value = "";
  });
  dz.addEventListener("click", (ev) => { if (ev.target === dz) input.click(); });
  dz.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); input.click(); } });
  dz.addEventListener("dragover", (ev) => { ev.preventDefault(); dz.classList.add("drag"); });
  dz.addEventListener("dragleave", () => dz.classList.remove("drag"));
  dz.addEventListener("drop", (ev) => {
    ev.preventDefault();
    dz.classList.remove("drag");
    for (const f of ev.dataTransfer.files) uploadFile(f);
  });
}

async function main() {
  wire();
  loadToken();
  await loadInfo();
  if (state.token) {
    const r = await api("/api/transfers");
    if (r.status === 200) {
      setPaired(true);
      state.transfers = (r.json && r.json.transfers) || [];
      renderTransfers();
      startPolling();
    } else {
      clearToken();
      setPaired(false);
    }
  } else {
    setPaired(false);
  }
}

main();
