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

// Streaming hasher: feed bytes in any number of update() calls, then finalize().
class Blake3Hasher {
  constructor() {
    this.chunk = new B3ChunkState(0);
    this.stack = [];
    this.chunkCounter = 0;
  }
  update(bytes) {
    let pos = 0;
    while (pos < bytes.length) {
      if (this.chunk.len() === 1024) {
        const cv = b3outputCv(this.chunk.output());
        this.chunkCounter++;
        let total = this.chunkCounter;
        let newCv = cv;
        while ((total & 1) === 0) {
          const left = this.stack.pop();
          newCv = b3outputCv(b3parentOutput(left, newCv));
          total >>= 1;
        }
        this.stack.push(newCv);
        this.chunk = new B3ChunkState(this.chunkCounter);
      }
      const take = Math.min(1024 - this.chunk.len(), bytes.length - pos);
      this.chunk.update(bytes.subarray(pos, pos + take));
      pos += take;
    }
    return this;
  }
  finalize() {
    let output = this.chunk.output();
    while (this.stack.length > 0) {
      const left = this.stack.pop();
      output = b3parentOutput(left, b3outputCv(output));
    }
    return b3rootBytes(output);
  }
}

function blake3(bytes) {
  return new Blake3Hasher().update(bytes).finalize();
}

function toHex(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, "0");
  return s;
}

function b3hex(bytes) {
  return toHex(blake3(bytes));
}

// ---------------------------------------------------------------------------
// QR Code encoder — byte mode, ECC level M, versions 1-10 (up to 213 bytes).
// ISO/IEC 18004 layout with the mask/penalty rules of Nayuki's qrcodegen;
// verified by decoding the rendered output with zxing-cpp.
// ---------------------------------------------------------------------------
const QR = (() => {
  // [count, data codewords, ecc codewords] per block group, ECC level M.
  const BLOCKS = {
    1: [[1, 16, 10]],
    2: [[1, 28, 16]],
    3: [[1, 44, 26]],
    4: [[2, 32, 18]],
    5: [[2, 43, 24]],
    6: [[4, 27, 16]],
    7: [[4, 31, 18]],
    8: [[2, 38, 22], [2, 39, 22]],
    9: [[3, 36, 22], [2, 37, 22]],
    10: [[4, 43, 26], [1, 44, 26]],
  };
  const ALIGN = {
    1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30],
    6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50],
  };
  const ECC_M = 0; // format bits for level M

  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  (() => {
    let x = 1;
    for (let i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  })();
  const gfMul = (a, b) => (a === 0 || b === 0) ? 0 : EXP[LOG[a] + LOG[b]];

  function rsDivisor(degree) {
    const result = new Uint8Array(degree);
    result[degree - 1] = 1;
    let root = 1;
    for (let i = 0; i < degree; i++) {
      for (let j = 0; j < degree; j++) {
        result[j] = gfMul(result[j], root);
        if (j + 1 < degree) result[j] ^= result[j + 1];
      }
      root = gfMul(root, 2);
    }
    return result;
  }

  function rsRemainder(data, divisor) {
    const result = new Uint8Array(divisor.length);
    for (let k = 0; k < data.length; k++) {
      const factor = data[k] ^ result[0];
      result.copyWithin(0, 1);
      result[result.length - 1] = 0;
      for (let i = 0; i < divisor.length; i++) result[i] ^= gfMul(divisor[i], factor);
    }
    return result;
  }

  function dataCodewords(version) {
    let n = 0;
    for (const [count, dlen] of BLOCKS[version]) n += count * dlen;
    return n;
  }

  function encode(text) {
    const bytes = new TextEncoder().encode(String(text));
    let version = 0;
    for (let v = 1; v <= 10; v++) {
      const capBits = dataCodewords(v) * 8;
      const countBits = v <= 9 ? 8 : 16;
      if (4 + countBits + bytes.length * 8 <= capBits) { version = v; break; }
    }
    if (!version) throw new Error("QR payload too long (" + bytes.length + " bytes, max 213)");

    const capBits = dataCodewords(version) * 8;
    const bits = [];
    const pushBits = (val, n) => { for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
    pushBits(4, 4); // byte mode
    pushBits(bytes.length, version <= 9 ? 8 : 16);
    for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);
    for (let i = 0; i < 4 && bits.length < capBits; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);
    const data = [];
    for (let i = 0; i < bits.length; i += 8) {
      let b = 0;
      for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
      data.push(b);
    }
    for (let pad = 0xec; data.length < capBits / 8; pad ^= 0xec ^ 0x11) data.push(pad);

    const dataBlocks = [];
    const eccBlocks = [];
    let off = 0;
    for (const [count, dlen, elen] of BLOCKS[version]) {
      const div = rsDivisor(elen);
      for (let i = 0; i < count; i++) {
        const block = data.slice(off, off + dlen);
        off += dlen;
        dataBlocks.push(block);
        eccBlocks.push(rsRemainder(block, div));
      }
    }
    const codewords = [];
    const maxD = Math.max.apply(null, dataBlocks.map((b) => b.length));
    for (let i = 0; i < maxD; i++) for (const b of dataBlocks) if (i < b.length) codewords.push(b[i]);
    const maxE = Math.max.apply(null, eccBlocks.map((b) => b.length));
    for (let i = 0; i < maxE; i++) for (const b of eccBlocks) if (i < b.length) codewords.push(b[i]);

    const size = 17 + 4 * version;
    const modules = new Uint8Array(size * size);
    const isFn = new Uint8Array(size * size);
    const setFn = (x, y, dark) => {
      if (x >= 0 && x < size && y >= 0 && y < size) {
        modules[y * size + x] = dark ? 1 : 0;
        isFn[y * size + x] = 1;
      }
    };

    // Timing patterns first; the finder patterns below overwrite their ends.
    for (let i = 0; i < size; i++) {
      setFn(6, i, i % 2 === 0);
      setFn(i, 6, i % 2 === 0);
    }

    const drawFinder = (cx, cy) => {
      for (let dy = -4; dy <= 4; dy++) {
        for (let dx = -4; dx <= 4; dx++) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFn(cx + dx, cy + dy, dist !== 2 && dist !== 4);
        }
      }
    };
    drawFinder(3, 3);
    drawFinder(size - 4, 3);
    drawFinder(3, size - 4);

    const pos = ALIGN[version];
    const n = pos.length;
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        if ((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0)) continue;
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            setFn(pos[i] + dx, pos[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
          }
        }
      }
    }

    function drawFormat(mask) {
      const d = (ECC_M << 3) | mask;
      let rem = d;
      for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
      const fbits = ((d << 10) | rem) ^ 0x5412;
      const bit = (i) => ((fbits >>> i) & 1) !== 0;
      for (let i = 0; i <= 5; i++) setFn(8, i, bit(i));
      setFn(8, 7, bit(6));
      setFn(8, 8, bit(7));
      setFn(7, 8, bit(8));
      for (let i = 9; i < 15; i++) setFn(14 - i, 8, bit(i));
      for (let i = 0; i < 8; i++) setFn(size - 1 - i, 8, bit(i));
      for (let i = 8; i < 15; i++) setFn(8, size - 15 + i, bit(i));
      setFn(8, size - 8, true);
    }

    function drawVersion() {
      let rem = version;
      for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
      const vbits = (version << 12) | rem;
      for (let i = 0; i < 18; i++) {
        const b = ((vbits >>> i) & 1) !== 0;
        const a = size - 11 + (i % 3);
        const c = Math.floor(i / 3);
        setFn(a, c, b);
        setFn(c, a, b);
      }
    }

    drawFormat(0);
    if (version >= 7) drawVersion();

    let bi = 0;
    const totalBits = codewords.length * 8;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < size; vert++) {
        for (let j = 0; j < 2; j++) {
          const x = right - j;
          const upward = ((right + 1) & 2) === 0;
          const y = upward ? size - 1 - vert : vert;
          if (!isFn[y * size + x] && bi < totalBits) {
            modules[y * size + x] = (codewords[bi >>> 3] >>> (7 - (bi & 7))) & 1;
            bi++;
          }
        }
      }
    }

    const maskFns = [
      (x, y) => (x + y) % 2 === 0,
      (x, y) => y % 2 === 0,
      (x, y) => x % 3 === 0,
      (x, y) => (x + y) % 3 === 0,
      (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
      (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
      (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
      (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
    ];
    const applyMask = (mask) => {
      const fn = maskFns[mask];
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          if (!isFn[y * size + x] && fn(x, y)) modules[y * size + x] ^= 1;
        }
      }
    };

    function penalty() {
      let result = 0;
      const N1 = 3, N2 = 3, N3 = 40, N4 = 10;
      const addHistory = (len, hist) => { if (hist[0] === 0) len += size; hist.pop(); hist.unshift(len); };
      const countPatterns = (hist) => {
        const nn = hist[1];
        const core = nn > 0 && hist[2] === nn && hist[3] === nn * 3 && hist[4] === nn && hist[5] === nn;
        return (core && hist[0] >= nn * 4 && hist[6] >= nn ? 1 : 0) + (core && hist[6] >= nn * 4 && hist[0] >= nn ? 1 : 0);
      };
      const terminate = (color, len, hist) => {
        if (color) { addHistory(len, hist); len = 0; }
        len += size;
        addHistory(len, hist);
        return countPatterns(hist);
      };
      for (let y = 0; y < size; y++) {
        let color = 0, run = 0;
        const hist = [0, 0, 0, 0, 0, 0, 0];
        for (let x = 0; x < size; x++) {
          const c = modules[y * size + x];
          if (c === color) { run++; if (run === 5) result += N1; else if (run > 5) result++; }
          else { addHistory(run, hist); if (!color) result += countPatterns(hist) * N3; color = c; run = 1; }
        }
        result += terminate(color, run, hist) * N3;
      }
      for (let x = 0; x < size; x++) {
        let color = 0, run = 0;
        const hist = [0, 0, 0, 0, 0, 0, 0];
        for (let y = 0; y < size; y++) {
          const c = modules[y * size + x];
          if (c === color) { run++; if (run === 5) result += N1; else if (run > 5) result++; }
          else { addHistory(run, hist); if (!color) result += countPatterns(hist) * N3; color = c; run = 1; }
        }
        result += terminate(color, run, hist) * N3;
      }
      for (let y = 0; y < size - 1; y++) {
        for (let x = 0; x < size - 1; x++) {
          const c = modules[y * size + x];
          if (c === modules[y * size + x + 1] && c === modules[(y + 1) * size + x] && c === modules[(y + 1) * size + x + 1]) result += N2;
        }
      }
      let dark = 0;
      for (let i = 0; i < modules.length; i++) dark += modules[i];
      const total = size * size;
      const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
      result += k * N4;
      return result;
    }

    let bestMask = 0;
    let bestScore = Infinity;
    for (let m = 0; m < 8; m++) {
      applyMask(m);
      drawFormat(m);
      const sc = penalty();
      if (sc < bestScore) { bestScore = sc; bestMask = m; }
      applyMask(m);
    }
    applyMask(bestMask);
    drawFormat(bestMask);

    return { version, size, mask: bestMask, modules };
  }

  function svg(text) {
    const q = encode(text);
    const border = 4;
    const dim = q.size + border * 2;
    let d = "";
    for (let y = 0; y < q.size; y++) {
      let x = 0;
      while (x < q.size) {
        if (!q.modules[y * q.size + x]) { x++; continue; }
        let run = 1;
        while (x + run < q.size && q.modules[y * q.size + x + run]) run++;
        d += "M" + (x + border) + "," + (y + border) + "h" + run + "v1h-" + run + "z";
        x += run;
      }
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + dim + " " + dim +
      '" shape-rendering="crispEdges" role="img" aria-label="QR code"><rect width="' + dim +
      '" height="' + dim + '" fill="#fff"/><path d="' + d + '" fill="#000"/></svg>';
  }

  return { encode, svg };
})();

// ---------------------------------------------------------------------------
// bdrop client
// ---------------------------------------------------------------------------
const CHUNK_SIZE = 4 * 1024 * 1024;
const PROTOCOL = 1;
const TOKEN_KEY = "bdrop_token";
const THEME_KEY = "bdrop_theme";

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const yieldToUi = () => new Promise((r) => setTimeout(r, 0));

const state = {
  token: "",
  info: null,
  transfers: [],
  eventsSince: 0,
  seenEvents: new Set(),
  sse: false,
  eventsAbort: null,
  refreshTimer: null,
  uploads: [],
  uploadBusy: false,
  paired: false,
  qrFor: "",
  sseRetryMs: 800,
  sseEmpty: 0,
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
      try { history.replaceState(null, "", location.pathname); } catch (e) { /* ignore */ }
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

function fmtSpeed(bytesPerSec) {
  if (!isFinite(bytesPerSec) || bytesPerSec <= 0) return "";
  if (bytesPerSec < 1024 * 1024) return (bytesPerSec / 1024).toFixed(0) + " KiB/s";
  return (bytesPerSec / (1024 * 1024)).toFixed(1) + " MiB/s";
}

function fmtTime(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (sameDay) return hh + ":" + mm;
  return (d.getMonth() + 1) + "/" + d.getDate() + " " + hh + ":" + mm;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// --- theme ----------------------------------------------------------------
function currentTheme() {
  return document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
}

function applyTheme(t) {
  document.documentElement.setAttribute("data-theme", t);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", t === "light" ? "#f2f4f8" : "#0b0d11");
  const btn = $("theme-btn");
  if (btn) btn.textContent = t === "light" ? "☾" : "☀";
}

function initTheme() {
  let t = "";
  try { t = localStorage.getItem(THEME_KEY) || ""; } catch (e) { /* ignore */ }
  if (t !== "light" && t !== "dark") {
    t = (window.matchMedia && matchMedia("(prefers-color-scheme: light)").matches) ? "light" : "dark";
  }
  applyTheme(t);
}

// --- pairing URL / QR -----------------------------------------------------
function firstString() {
  for (let i = 0; i < arguments.length; i++) {
    const v = arguments[i];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

function lanAddress() {
  const info = state.info || {};
  const direct = firstString(info.lan_ip, info.lan_address, info.lanIp, info.address, info.ip);
  if (direct) return direct;
  const keys = ["lan_ips", "addresses", "ips", "lan_urls", "urls"];
  for (const key of keys) {
    const arr = info[key];
    if (!Array.isArray(arr)) continue;
    for (const a of arr) {
      if (typeof a !== "string") continue;
      const s = a.replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/:\d+$/, "");
      if (!s || s.startsWith("127.") || s.startsWith("169.254.") || s === "::1" || s === "localhost") continue;
      return s;
    }
  }
  return "";
}

function isLoopbackHost(host) {
  const h = String(host || "").toLowerCase();
  return !h || h === "localhost" || h === "::1" || h === "[::1]" || /^127\./.test(h);
}

function withPairParams(url) {
  const info = state.info || {};
  let out = url;
  if (state.token && !/[?&]t=/.test(out)) out += (out.indexOf("?") >= 0 ? "&" : "?") + "t=" + encodeURIComponent(state.token);
  if (info.fingerprint && !/[?&]fp=/.test(out)) out += (out.indexOf("?") >= 0 ? "&" : "?") + "fp=" + encodeURIComponent(info.fingerprint);
  return out;
}

function pairingUrl() {
  const info = state.info || {};
  if (!state.token) return "";
  const given = firstString(info.pairing_url, info.pair_url, info.qr_url, info.url, info.lan_url);
  let url = "";
  if (given && /^https?:\/\//i.test(given)) {
    let host = "";
    try { host = new URL(given).hostname; } catch (e) { host = ""; }
    if (!isLoopbackHost(host)) url = given;
    else if (!isLoopbackHost(location.hostname)) url = location.origin + "/";
  }
  if (!url) {
    const scheme = info.tls ? "https" : "http";
    const port = info.port || location.port || 7717;
    const ip = lanAddress();
    if (ip) url = scheme + "://" + ip + ":" + port + "/";
    else if (!isLoopbackHost(location.hostname)) url = location.origin + "/";
  }
  if (!url) return "";
  return withPairParams(url);
}

function isPhone() {
  return /Android|iPhone|iPod|Mobile/i.test(navigator.userAgent || "");
}

function renderPairing() {
  const card = $("phone-card");
  if (!card) return;
  const url = state.paired && !isPhone() ? pairingUrl() : "";
  if (!url) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  if (state.qrFor !== url) {
    state.qrFor = url;
    try {
      $("qr").innerHTML = QR.svg(url);
    } catch (e) {
      $("qr").textContent = "QR unavailable: " + (e && e.message ? e.message : e);
    }
    $("qr-url-text").textContent = url;
  }
  const hint = $("qr-hint");
  if (hint) {
    hint.textContent = "Scan with your phone camera, or open the link on the phone. The link carries the pairing token, so treat it like a password." +
      (state.info && state.info.tls ? " On first open Chrome warns about the self-signed certificate: tap Advanced → Proceed." : "");
  }
}

// --- pairing state --------------------------------------------------------
function updatePill() {
  const pill = $("conn-pill");
  if (!state.paired) {
    pill.textContent = "not paired";
    pill.className = "pill bad";
    pill.title = "";
    return;
  }
  pill.textContent = state.sse ? "paired · live" : "paired";
  pill.className = "pill ok";
  pill.title = state.sse ? "live events over SSE" : "polling events";
}

function setPaired(paired) {
  state.paired = paired;
  $("pair-card").hidden = paired;
  $("send-card").hidden = !paired;
  $("transfers-card").hidden = !paired;
  $("events-card").hidden = !paired;
  updatePill();
  if (paired) renderPairing();
  else $("phone-card").hidden = true;
}

function onUnauthorized() {
  clearToken();
  setPaired(false);
  $("pair-error").textContent = "Pairing expired or was rejected. Enter the PIN again.";
  $("pair-error").hidden = false;
}

async function loadInfo() {
  try {
    const r = await api("/api/info");
    if (r.status !== 200 || !r.json) throw new Error("HTTP " + r.status);
    const i = r.json;
    state.info = i;
    $("foot-info").textContent =
      "bdrop " + i.version + " · protocol " + i.protocol + " · " + i.device +
      " · port " + i.port + " · chunk " + fmtBytes(i.chunk_size) +
      " · TLS " + (i.tls ? "on" : "off");
    $("pair-hint").innerHTML =
      "Enter the " + esc(i.pin_length || 6) + "-digit PIN shown by <code>bdrop serve</code> on " +
      esc(i.device || "this computer") + ", or open the QR link from the daemon." +
      (i.tls ? ' <span class="muted">Self-signed TLS: accept the certificate warning once.</span>' : "");
    if (state.paired) renderPairing();
  } catch (e) {
    $("conn-pill").textContent = "offline";
    $("conn-pill").className = "pill bad";
  }
}

// --- transfers ------------------------------------------------------------
const STATUS_CHIP = {
  pending: "warn",
  accepted: "accent",
  receiving: "accent",
  complete: "ok",
  failed: "bad",
  rejected: "bad",
};

function statusRank(t) {
  if (t.status === "pending") return 0;
  if (t.status === "accepted" || t.status === "receiving") return 1;
  if (t.status === "complete") return 2;
  return 3;
}

function renderTransfers() {
  const ul = $("transfers");
  ul.innerHTML = "";
  const list = state.transfers.slice().sort((a, b) => {
    const ra = statusRank(a), rb = statusRank(b);
    if (ra !== rb) return ra - rb;
    return (b.updated_ms || 0) - (a.updated_ms || 0);
  });
  $("transfers-empty").hidden = list.length > 0;
  for (const t of list) {
    const li = document.createElement("li");
    li.className = "item";
    const total = t.chunks || 0;
    const got = (t.received_chunks || []).length;
    const pct = total > 0 ? Math.round((got / total) * 100) : (t.status === "complete" ? 100 : 0);
    const chip = STATUS_CHIP[t.status] || "";
    const barCls = t.status === "complete" ? "ok" : (t.status === "failed" || t.status === "rejected" ? "bad" : (t.status === "pending" ? "warn" : ""));
    let actions = "";
    if (t.status === "pending") {
      actions = '<button class="small ok" type="button" data-accept="' + esc(t.id) + '">Accept</button>' +
                '<button class="small danger" type="button" data-reject="' + esc(t.id) + '">Reject</button>';
    } else if (t.status === "complete") {
      actions = '<a class="btn small ghost" href="/api/download/' + encodeURIComponent(t.id) + "?token=" + encodeURIComponent(t.download_token || "") +
                '" download="' + esc(t.name) + '">Download</a>';
    }
    const meta = [
      fmtBytes(t.size),
      total > 0 ? got + "/" + total + " chunks" : "",
      t.sender ? "from " + t.sender : "",
      fmtTime(t.completed_ms || t.updated_ms || t.created_ms),
    ].filter(Boolean).join(" · ");
    li.innerHTML =
      '<div class="item-top"><div class="item-main">' +
      '<div class="item-name">' + esc(t.name) + "</div>" +
      '<div class="item-meta"><span class="chip ' + chip + '">' + esc(t.status) + "</span> " + esc(meta) +
      (t.error ? " · " + esc(t.error) : "") + "</div></div>" +
      '<div class="item-actions">' + actions + "</div></div>" +
      '<div class="bar ' + barCls + '"><span style="width:' + pct + '%"></span></div>' +
      '<div class="item-meta">id ' + esc(t.id) + " · blake3 " + esc(String(t.hash || "").slice(0, 16)) + "…</div>";
    ul.appendChild(li);
  }
  ul.querySelectorAll("[data-accept]").forEach((b) => b.addEventListener("click", () => act(b.dataset.accept, "accept")));
  ul.querySelectorAll("[data-reject]").forEach((b) => b.addEventListener("click", () => act(b.dataset.reject, "reject")));
}

function showTransfersError(msg) {
  const el = $("transfers-error");
  if (!el) return;
  el.textContent = msg || "";
  el.hidden = !msg;
}

async function act(id, what) {
  showTransfersError("");
  try {
    const r = await api("/api/" + what + "/" + encodeURIComponent(id), { method: "POST" });
    if (r.status === 401) { onUnauthorized(); return; }
    if (r.status !== 200) {
      showTransfersError("Could not " + what + " " + id + ": " + ((r.json && r.json.message) || ("HTTP " + r.status)));
    }
  } catch (e) {
    showTransfersError("Could not " + what + " " + id + ": " + (e && e.message ? e.message : e));
  }
  await refreshTransfers();
}

async function refreshTransfers() {
  if (!state.token) return;
  try {
    const r = await api("/api/transfers");
    if (r.status === 401) { onUnauthorized(); return; }
    if (r.status === 200 && r.json) {
      state.transfers = r.json.transfers || [];
      renderTransfers();
    }
  } catch (e) { /* retry on next event */ }
}

function scheduleRefresh() {
  if (state.refreshTimer) return;
  state.refreshTimer = setTimeout(() => { state.refreshTimer = null; refreshTransfers(); }, 250);
}

// --- events: SSE when the server offers it, JSON polling otherwise --------
function appendEvent(ev) {
  const ul = $("events");
  const li = document.createElement("li");
  const ts = new Date(ev.ts_ms || Date.now()).toLocaleTimeString();
  li.innerHTML = '<span class="k">' + esc(ev.kind) + "</span> " + esc(ev.name || ev.id || "") +
    (ev.message ? " — " + esc(ev.message) : "") + " <span>" + ts + "</span>";
  ul.insertBefore(li, ul.firstChild);
  while (ul.children.length > 100) ul.removeChild(ul.lastChild);
}

function eventKey(ev) {
  return [ev.seq, ev.ts_ms, ev.kind, ev.id].join("|");
}

function handleEvent(ev) {
  if (!ev || typeof ev !== "object") return;
  const key = eventKey(ev);
  if (state.seenEvents.has(key)) return;
  state.seenEvents.add(key);
  if (state.seenEvents.size > 600) {
    const it = state.seenEvents.values();
    for (let i = 0; i < 200; i++) state.seenEvents.delete(it.next().value);
  }
  if (typeof ev.seq === "number" && ev.seq > state.eventsSince) state.eventsSince = ev.seq;
  if (ev.kind) {
    appendEvent(ev);
    if (String(ev.kind).indexOf("transfer.") === 0) scheduleRefresh();
  }
}

function handleEventsPayload(obj) {
  if (!obj) return;
  if (Array.isArray(obj)) { obj.forEach(handleEvent); return; }
  if (Array.isArray(obj.events)) {
    const restarted = typeof obj.latest === "number" && obj.latest < state.eventsSince;
    if (restarted) state.eventsSince = 0;
    obj.events.forEach(handleEvent);
    if (!restarted && typeof obj.next === "number" && obj.next > state.eventsSince) state.eventsSince = obj.next;
    return;
  }
  handleEvent(obj);
}

function flushSseData(lines) {
  if (!lines.length) return;
  const text = lines.join("\n");
  try { handleEventsPayload(JSON.parse(text)); } catch (e) { /* ignore non-JSON frames */ }
}

async function readSseStream(body) {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let dataLines = [];
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buf += dec.decode(chunk.value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      let line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line === "") { flushSseData(dataLines); dataLines = []; continue; }
      if (line.startsWith(":")) continue;
      const c = line.indexOf(":");
      const field = c < 0 ? line : line.slice(0, c);
      let val = c < 0 ? "" : line.slice(c + 1);
      if (val.startsWith(" ")) val = val.slice(1);
      if (field === "data") dataLines.push(val);
      else if (field === "retry" && /^\d+$/.test(val)) {
        const ms = parseInt(val, 10);
        if (ms >= 200 && ms <= 10000) state.sseRetryMs = ms;
      } else if (field === "id" && /^\d+$/.test(val)) {
        const n = parseInt(val, 10);
        if (n > state.eventsSince) state.eventsSince = n;
      }
    }
  }
  flushSseData(dataLines);
}

async function reconcileEvents() {
  try {
    const r = await api("/api/events?since=" + state.eventsSince);
    if (r.status === 401) { onUnauthorized(); return; }
    if (r.status === 200 && r.json) handleEventsPayload(r.json);
  } catch (e) { /* next SSE reconnect retries */ }
}

async function eventsLoop() {
  for (;;) {
    if (!state.token) { await sleep(400); continue; }
    const ctrl = new AbortController();
    state.eventsAbort = ctrl;
    try {
      const resp = await fetch("/api/events?since=" + state.eventsSince, {
        headers: { Authorization: "Bearer " + state.token, Accept: "text/event-stream" },
        signal: ctrl.signal,
      });
      if (resp.status === 401) { onUnauthorized(); await sleep(1200); continue; }
      const ct = (resp.headers.get("content-type") || "").toLowerCase();
      if (resp.ok && ct.indexOf("text/event-stream") >= 0 && resp.body && resp.body.getReader) {
        if (!state.sse) { state.sse = true; updatePill(); }
        const before = state.eventsSince;
        await readSseStream(resp.body);
        if (state.eventsSince === before) {
          state.sseEmpty++;
          if (state.sseEmpty >= 5) {
            state.sseEmpty = 0;
            await reconcileEvents();
          }
        } else {
          state.sseEmpty = 0;
        }
        await sleep(state.sseRetryMs);
      } else if (resp.ok) {
        if (state.sse) { state.sse = false; updatePill(); }
        const json = await resp.json().catch(() => null);
        handleEventsPayload(json);
        await sleep(1000);
      } else {
        await sleep(2000);
      }
    } catch (e) {
      if (e && e.name === "AbortError") { await sleep(200); continue; }
      await sleep(1500);
    }
  }
}

// --- uploads --------------------------------------------------------------
function sanitizeName(name) {
  let n = String(name || "file");
  n = n.replace(/[\/\\:*?"<>|\x00-\x1f\x7f]/g, "_");
  n = n.replace(/[. ]+$/, "");
  if (!n || n === "." || n === "..") n = "file";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(n)) n = "_" + n;
  if (n.length > 255) {
    const dot = n.lastIndexOf(".");
    const ext = dot > 0 && n.length - dot <= 16 ? n.slice(dot) : "";
    n = n.slice(0, 255 - ext.length) + ext;
  }
  return n;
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

function abortError() {
  try { return new DOMException("cancelled", "AbortError"); } catch (e) { const err = new Error("cancelled"); err.name = "AbortError"; return err; }
}

function setItemState(item, text) {
  item.stateEl.textContent = text;
}

function itemFraction(u) {
  if (u.status === "done") return 1;
  return u.frac || 0;
}

function updateItemProgress(item) {
  item.bar.style.width = Math.round(itemFraction(item) * 100) + "%";
  updateOverall();
}

function createUploadItem(file) {
  const li = document.createElement("li");
  li.className = "item";
  li.innerHTML =
    '<div class="item-top"><div class="item-main">' +
    '<div class="item-name"></div>' +
    '<div class="item-meta"><span data-role="state">queued</span></div>' +
    '</div><div class="item-actions"><button class="small ghost" type="button" data-role="cancel">Cancel</button></div></div>' +
    '<div class="bar"><span data-role="bar" style="width:0%"></span></div>';
  li.querySelector(".item-name").textContent = file.name;
  const item = {
    file,
    name: sanitizeName(file.name),
    size: file.size,
    total: file.size,
    done: 0,
    uploaded: 0,
    status: "queued",
    abort: new AbortController(),
    el: li,
    bar: li.querySelector('[data-role="bar"]'),
    stateEl: li.querySelector('[data-role="state"]'),
    cancelBtn: li.querySelector('[data-role="cancel"]'),
    startedAt: 0,
  };
  item.cancelBtn.addEventListener("click", () => cancelUpload(item));
  $("uploads").appendChild(li);
  return item;
}

function cancelUpload(item) {
  if (item.status === "done" || item.status === "failed" || item.status === "cancelled") return;
  item.abort.abort();
  item.status = "cancelled";
  setItemState(item, "cancelled");
  item.cancelBtn.hidden = true;
  updateOverall();
}

function finishItem(item, label) {
  item.status = "done";
  item.done = item.total;
  item.frac = 1;
  item.bar.style.width = "100%";
  item.bar.parentElement.classList.add("ok");
  setItemState(item, label);
  item.cancelBtn.hidden = true;
  updateOverall();
}

function activeUploads() {
  return state.uploads.filter((u) => u.status === "queued" || u.status === "hashing" || u.status === "offering" || u.status === "waiting" || u.status === "uploading");
}

function updateOverall() {
  const active = activeUploads();
  const box = $("overall");
  if (!active.length) {
    box.hidden = true;
    $("send-summary").textContent = "";
    return;
  }
  box.hidden = false;
  let done = 0, total = 0, uploaded = 0, startedAt = 0;
  for (const u of active) {
    done += itemFraction(u) * u.total;
    total += u.total;
    uploaded += u.uploaded || 0;
    if (u.startedAt && (!startedAt || u.startedAt < startedAt)) startedAt = u.startedAt;
  }
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  const elapsed = startedAt ? (performance.now() - startedAt) / 1000 : 0;
  const speed = elapsed > 0.2 && uploaded > 0 ? fmtSpeed(uploaded / elapsed) : "";
  $("overall-bar").style.width = pct + "%";
  $("overall-pct").textContent = pct + "%";
  const waiting = active.some((u) => u.status === "waiting");
  $("overall-label").textContent = (waiting ? "Waiting for acceptance · " : "Sending ") + active.length + (active.length === 1 ? " file" : " files") +
    (speed ? " · " + speed : "");
  $("send-summary").textContent = active.length + " active";
}

async function hashFile(file, item, signal) {
  const size = file.size;
  const chunks = Math.ceil(size / CHUNK_SIZE);
  const chunkHashes = [];
  const rawLeaves = new Uint8Array(chunks * 32);
  const whole = new Blake3Hasher();
  for (let i = 0; i < chunks; i++) {
    if (signal.aborted) throw abortError();
    const start = i * CHUNK_SIZE;
    const end = Math.min(size, start + CHUNK_SIZE);
    const buf = new Uint8Array(await file.slice(start, end).arrayBuffer());
    const d = blake3(buf);
    rawLeaves.set(d, i * 32);
    chunkHashes.push(toHex(d));
    whole.update(buf);
    item.done = end;
    item.frac = size > 0 ? 0.4 * (end / size) : 0.4;
    setItemState(item, "hashing " + (i + 1) + "/" + chunks + " · " + fmtBytes(end) + " / " + fmtBytes(size));
    updateItemProgress(item);
    await yieldToUi();
  }
  const hash = toHex(whole.finalize());
  const treeRoot = b3hex(rawLeaves);
  return {
    protocol: PROTOCOL,
    name: item.name,
    size,
    mime: mimeFor(item.name),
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

async function runUpload(item) {
  const signal = item.abort.signal;
  try {
    item.status = "hashing";
    setItemState(item, "hashing…");
    updateOverall();
    const manifest = await hashFile(item.file, item, signal);
    if (signal.aborted) throw abortError();

    item.status = "offering";
    setItemState(item, "offering…");
    const offer = await api("/api/offer", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ protocol: PROTOCOL, manifest }),
      signal,
    });
    if (offer.status === 401) { onUnauthorized(); throw new Error("pairing token rejected"); }
    if (offer.status !== 200 && offer.status !== 201) {
      throw new Error((offer.json && offer.json.message) || ("offer failed: HTTP " + offer.status));
    }
    const or = offer.json;
    if (or.status === "complete") {
      finishItem(item, or.dedup ? "already on the server (dedup)" : "complete");
      scheduleRefresh();
      return;
    }

    let received = or.received_chunks || [];
    if (or.status === "pending") {
      item.status = "waiting";
      item.frac = 0.4;
      setItemState(item, "waiting for the receiver to accept…");
      updateItemProgress(item);
      scheduleRefresh();
      const deadline = Date.now() + 10 * 60 * 1000;
      for (;;) {
        if (signal.aborted) throw abortError();
        await sleep(1000);
        const st = await api("/api/transfers/" + encodeURIComponent(or.id), { signal });
        if (st.status === 401) { onUnauthorized(); throw new Error("pairing token rejected"); }
        if (st.status !== 200 || !st.json) {
          if (Date.now() > deadline) throw new Error("timed out waiting for acceptance");
          continue;
        }
        const t = st.json;
        if (t.status === "pending") {
          if (Date.now() > deadline) throw new Error("timed out waiting for acceptance");
          continue;
        }
        if (t.status === "rejected") throw new Error("rejected by the receiver");
        if (t.status === "failed") throw new Error("transfer failed: " + (t.error || "unknown"));
        received = t.received_chunks || [];
        break;
      }
    }

    const have = new Set(received);
    const missing = [];
    for (let i = 0; i < manifest.chunks; i++) if (!have.has(i)) missing.push(i);

    item.status = "uploading";
    item.done = 0;
    item.uploaded = 0;
    item.frac = 0.4;
    item.startedAt = performance.now();
    updateItemProgress(item);
    for (let k = 0; k < missing.length; k++) {
      if (signal.aborted) throw abortError();
      const i = missing[k];
      const start = i * CHUNK_SIZE;
      const end = Math.min(manifest.size, start + CHUNK_SIZE);
      const chunk = new Uint8Array(await item.file.slice(start, end).arrayBuffer());
      setItemState(item, "uploading chunk " + (k + 1) + "/" + missing.length + " · " + fmtBytes(item.uploaded) + " / " + fmtBytes(manifest.size));
      const r = await api("/api/upload/" + encodeURIComponent(or.id) + "?chunk=" + i, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: chunk,
        signal,
      });
      if (r.status === 401) { onUnauthorized(); throw new Error("pairing token rejected"); }
      if (r.status !== 200) {
        throw new Error((r.json && r.json.message) || ("chunk " + i + " failed: HTTP " + r.status));
      }
      item.uploaded += chunk.length;
      item.done = item.uploaded;
      item.frac = 0.4 + 0.6 * (manifest.size > 0 ? item.uploaded / manifest.size : 1);
      updateItemProgress(item);
      scheduleRefresh();
    }
    finishItem(item, "complete · blake3 " + manifest.hash.slice(0, 16) + "…");
    scheduleRefresh();
  } catch (e) {
    if (e && (e.name === "AbortError" || signal.aborted)) {
      item.status = "cancelled";
      item.bar.parentElement.classList.add("bad");
      setItemState(item, "cancelled");
    } else {
      item.status = "failed";
      item.bar.parentElement.classList.add("bad");
      setItemState(item, "failed: " + (e && e.message ? e.message : e));
    }
    item.cancelBtn.hidden = true;
    updateOverall();
  }
}

async function pumpQueue() {
  if (state.uploadBusy) return;
  state.uploadBusy = true;
  try {
    for (;;) {
      const next = state.uploads.find((u) => u.status === "queued");
      if (!next) break;
      await runUpload(next);
    }
  } finally {
    state.uploadBusy = false;
    updateOverall();
  }
}

function enqueueFiles(files) {
  let added = 0;
  for (const f of files) {
    if (!f) continue;
    const item = createUploadItem(f);
    state.uploads.push(item);
    added++;
  }
  if (added) {
    updateOverall();
    pumpQueue();
  }
}

// --- wiring ---------------------------------------------------------------
function wire() {
  $("theme-btn").addEventListener("click", () => {
    const t = currentTheme() === "light" ? "dark" : "light";
    applyTheme(t);
    try { localStorage.setItem(THEME_KEY, t); } catch (e) { /* ignore */ }
  });

  $("pair-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const tok = $("pair-input").value.trim();
    if (!tok) return;
    $("pair-error").hidden = true;
    saveToken(tok);
    try {
      const r = await api("/api/transfers");
      if (r.status === 401) {
        clearToken();
        $("pair-error").textContent = "That PIN or token was not accepted.";
        $("pair-error").hidden = false;
        return;
      }
      if (r.status !== 200) throw new Error("HTTP " + r.status);
      $("pair-input").value = "";
      setPaired(true);
      state.transfers = (r.json && r.json.transfers) || [];
      renderTransfers();
      loadInfo();
    } catch (e) {
      clearToken();
      $("pair-error").textContent = "Could not reach the daemon: " + (e && e.message ? e.message : e);
      $("pair-error").hidden = false;
    }
  });

  $("refresh-btn").addEventListener("click", refreshTransfers);

  const dz = $("dropzone");
  const input = $("file-input");
  if (isPhone() || (window.matchMedia && matchMedia("(pointer: coarse)").matches)) {
    $("dz-title").textContent = "Tap to choose files";
    $("dz-or").hidden = true;
  }
  input.addEventListener("change", () => {
    enqueueFiles(Array.from(input.files || []));
    input.value = "";
  });
  dz.addEventListener("click", (ev) => { if (ev.target === dz || !ev.target.closest("input")) input.click(); });
  dz.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); input.click(); }
  });
  dz.addEventListener("dragover", (ev) => { ev.preventDefault(); dz.classList.add("drag"); });
  dz.addEventListener("dragleave", () => dz.classList.remove("drag"));
  dz.addEventListener("drop", (ev) => {
    ev.preventDefault();
    dz.classList.remove("drag");
    if (ev.dataTransfer && ev.dataTransfer.files) enqueueFiles(Array.from(ev.dataTransfer.files));
  });

  $("qr-toggle").addEventListener("click", () => {
    const wrap = $("qr-wrap");
    wrap.hidden = !wrap.hidden;
    $("qr-toggle").textContent = wrap.hidden ? "Show QR" : "Hide QR";
  });

  $("copy-url").addEventListener("click", async () => {
    const text = $("qr-url-text").textContent || "";
    if (!text) return;
    let ok = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text); ok = true; }
    } catch (e) { /* fall through */ }
    if (!ok) {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand("copy");
        document.body.removeChild(ta);
      } catch (e) { /* ignore */ }
    }
    const btn = $("copy-url");
    btn.textContent = ok ? "Copied" : "Copy failed";
    setTimeout(() => { btn.textContent = "Copy"; }, 1400);
  });
}

async function main() {
  initTheme();
  wire();
  loadToken();
  await loadInfo();
  if (state.token) {
    try {
      const r = await api("/api/transfers");
      if (r.status === 200) {
        setPaired(true);
        state.transfers = (r.json && r.json.transfers) || [];
        renderTransfers();
      } else {
        clearToken();
        setPaired(false);
      }
    } catch (e) {
      setPaired(false);
    }
  } else {
    setPaired(false);
  }
  eventsLoop();
}

if (typeof document !== "undefined") main();
