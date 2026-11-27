// png-squeeze: squeeze 1280x720 RGBA screenshots into the smallest lossless PNG.
// Node 22 stdlib only. Per image: decode the stored PNG, analyse it (opaque / grey /
// colour count), screen the colour-type forms and per-row filter choices the way the
// PNG spec's heuristics suggest (fixed filters, minimum-sum, fewest-distinct-pairs,
// and brute force weighed by real deflate cost), then write the winner with a custom
// optimal-parsing DEFLATE encoder (hash-chain lazy/DP match search, two cost passes,
// per-block dynamic Huffman, falling back to zlib level 9 when it is smaller).
// Deterministic: no clock, no randomness, no environment reads.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------- CRC-32 (PNG) ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------- PNG writer ----------
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}
function ihdr(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}
function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const c of chunks) size += c.length;
  const out = new Uint8Array(size);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// ---------- PNG decoder ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (!header) throw new Error('no IHDR');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[header.colourType];
  const stride = header.width * channels;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(header.height * stride);
  for (let y = 0; y < header.height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= channels ? samples[o + i - channels] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= channels ? samples[o + i - channels] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= channels ? samples[o + i - channels] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= channels ? samples[p + i - channels] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = header.width * header.height;
  const rgba = new Uint8Array(n * 4);
  const ct = header.colourType;
  if (ct === 6) rgba.set(samples);
  else if (ct === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (ct === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (ct === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width: header.width, height: header.height, rgba };
}

// ---------- analysis ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  return { opaque, grey, colours: many ? null : counts };
}

// One fully transparent value the image may key by tRNS instead of an alpha channel.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// ---------- sample conversion ----------
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function paletteForm(rgba, counts, order) {
  const cols = [...counts.entries()].map(([word, count]) => {
    const b = new Uint8Array(Uint32Array.of(word).buffer);
    return { word, count, rgba: [b[0], b[1], b[2], b[3]] };
  });
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  cols.sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const indexOf = new Map();
  const plte = new Uint8Array(cols.length * 3);
  cols.forEach((c, e) => {
    indexOf.set(c.word, e);
    plte[e * 3] = c.rgba[0];
    plte[e * 3 + 1] = c.rgba[1];
    plte[e * 3 + 2] = c.rgba[2];
  });
  let last = -1;
  cols.forEach((c, e) => {
    if (c.rgba[3] !== 255) last = e;
  });
  const trns = last < 0 ? null : Uint8Array.from(cols.slice(0, last + 1), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = indexOf.get(u32[i]);
  return { plte, trns, indices };
}

// ---------- filtering ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}
const BRUTE_CONTEXT = 32768;
// Filter every row by `choice`: a fixed type, 'minsum', 'pairs' (fewest distinct
// neighbouring byte pairs), or 'brute' (each filter weighed by a real deflate run
// over the row with the 32 KiB written before it as dictionary).
function filterImage(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trial[t][0] = t;
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') {
        stamp++;
        let n = 0;
        const row = trial[t].subarray(1);
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) {
            seen[pair] = stamp;
            n++;
          }
        }
        cost = n;
      } else {
        cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------- forms ----------
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'minsum', 'brute']],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

const SCREEN = { level: 6, memLevel: 8 };
function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}
// Screen every form/filter choice with zlib level 6; return the winner's filtered data.
function screen(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filterImage(form.samples, width, height, form.bpp, choice);
      const bytes = deflateSync(data, SCREEN).length + chunks;
      if (best === null || bytes < best.bytes) best = { form, data, bytes };
    }
  }
  return best;
}

// ===========================================================================
// Optimal-parsing DEFLATE (zopfli-style, written from the RFC 1951 spec)
// ===========================================================================
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function lenSym(len) {
  // length symbol index (0..28) for a match length 3..258
  let lo = 0;
  let hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
function distSym(dist) {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= dist) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
// Length-limited Huffman lengths from frequencies (max 15 bits), zlib-style
// overflow fix: build the tree, then while any length exceeds the limit, move
// the deepest counts one level up.
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const len = new Uint8Array(n);
  const active = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) active.push(i);
  if (active.length === 0) return len;
  if (active.length === 1) {
    len[active[0]] = 1;
    return len;
  }
  // Heap of [freq, symbol-or-node]. Build tree keeping parent links.
  const heap = active.map((s) => ({ f: freq[s], sym: s, left: null, right: null }));
  const cmp = (a, b) => a.f - b.f || (a.sym ?? 1e9) - (b.sym ?? 1e9);
  heap.sort(cmp);
  const nodes = heap.slice();
  // Simple O(m^2) merge is too slow for 288 symbols in the hot path only if done
  // per block; blocks are few, so a plain sort-based merge is fine.
  const work = nodes.slice();
  while (work.length > 1) {
    work.sort(cmp);
    const a = work.shift();
    const b = work.shift();
    work.push({ f: a.f + b.f, sym: null, left: a, right: b });
  }
  const assign = (node, depth) => {
    if (node.sym !== null && node.sym !== undefined) {
      len[node.sym] = depth;
      return;
    }
    assign(node.left, depth + 1);
    assign(node.right, depth + 1);
  };
  assign(work[0], 0);
  // Fix overflow beyond maxBits with zlib's redistribution: repeatedly move one
  // leaf down the tree (freeing a slot at the deepest used level) until no code
  // exceeds maxBits, then reassign lengths by frequency (shortest to most frequent).
  const maxLen = Math.max(0, ...len);
  if (maxLen > maxBits) {
    const blCount = new Uint32Array(maxBits + 1);
    let overflow = 0;
    for (let i = 0; i < n; i++) {
      if (len[i] === 0) continue;
      if (len[i] > maxBits) {
        blCount[maxBits]++;
        overflow++;
      } else blCount[len[i]]++;
    }
    while (overflow > 0) {
      let bits = maxBits - 1;
      while (blCount[bits] === 0) bits--;
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxBits]--;
      overflow -= 2;
    }
    const syms = active.slice().sort((a, b) => freq[b] - freq[a] || a - b);
    const newLen = new Uint8Array(n);
    let p = 0;
    for (let l = 1; l <= maxBits; l++) {
      for (let k = 0; k < blCount[l] && p < syms.length; k++) newLen[syms[p++]] = l;
    }
    return newLen;
  }
  return len;
}

// Canonical Huffman codes from lengths: returns {codes, lens} (codes as integers,
// most-significant bit first when written).
function canonicalCodes(lengths) {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Uint32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) codes[i] = nextCode[lengths[i]]++;
  }
  return { codes, lengths };
}

class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  writeBits(value, count) {
    this.acc |= (value & ((1 << count) - 1)) << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeCode(code, len) {
    // Huffman codes are written most-significant bit first: reverse them.
    let v = 0;
    for (let i = 0; i < len; i++) {
      v = (v << 1) | ((code >> i) & 1);
    }
    this.writeBits(v, len);
  }
  finish() {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return Uint8Array.from(this.bytes);
  }
}

// Hash-chain longest-match search over the whole input. Returns {lenArr, distArr}.
function findMatches(data) {
  const n = data.length;
  const lenArr = new Uint16Array(n);
  const distArr = new Uint16Array(n);
  if (n < 3) return { lenArr, distArr };
  const HASH_SIZE = 32768;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const MAX_CHAIN = 128;
  const maxLen = Math.min(258, n);
  // One longest match per position, chain order most-recent first so equal
  // lengths keep the smallest distance. Candidates are pre-checked at the byte
  // that would beat the current best length before a full compare. (No seeding
  // from the previous position's match: a seeded long match at a far distance
  // hides the shorter near match the DP would rather take.)
  for (let i = 0; i < n; i++) {
    if (i + 2 < n) {
      const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 0x7fff;
      const limit = Math.min(maxLen, n - i);
      let bestLen = 0;
      let bestDist = 0;
      let cand = head[h];
      let steps = 0;
      while (cand >= 0 && steps < MAX_CHAIN && bestLen < limit) {
        const dist = i - cand;
        if (dist > 32768) break;
        if (data[cand + bestLen] === data[i + bestLen]) {
          // Pre-check passed: the byte that would beat the current best matches.
          // The full compare must still start at 0: only the first 3 bytes are
          // guaranteed equal by the hash, the prefix up to bestLen is not.
          let l = 0;
          while (l < limit && data[cand + l] === data[i + l]) l++;
          if (l > bestLen) {
            bestLen = l;
            bestDist = dist;
            if (l >= limit) break;
          }
        }
        cand = prev[cand];
        steps++;
      }
      lenArr[i] = bestLen;
      distArr[i] = bestDist;
      prev[i] = head[h];
      head[h] = i;
    } else if (i + 2 === n) {
      const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 0x7fff;
      prev[i] = head[h];
      head[h] = i;
    }
  }
  return { lenArr, distArr };
}

// Optimal parse (shortest path) with the given per-symbol bit costs.
// litCost[256], lenCost[3..258] (bit cost of the length symbol + extra bits),
// distCost(d) via distLen array + extra bits. Returns tokens:
//   {lits: Uint8Array} not used; tokens as arrays: isMatch, len/dist or literal.
function optimalParse(data, lenArr, distArr, litCost, lenCostArr, distLenArr) {
  const n = data.length;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const from = new Int32Array(n + 1);
  const tokLen = new Uint16Array(n + 1); // 0 = literal, else match length
  const tokDist = new Uint16Array(n + 1);
  cost[0] = 0;
  // Candidate match lengths per longest length: the longest length each length
  // symbol can hold (within a symbol's range a longer length costs the same).
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c === Infinity) continue;
    const lit = c + litCost[data[i]];
    if (lit < cost[i + 1]) {
      cost[i + 1] = lit;
      from[i + 1] = i;
      tokLen[i + 1] = 0;
    }
    const L = lenArr[i];
    if (L >= 3) {
      const D = distArr[i];
      const dc = distLenArr[distSym(D)] + DIST_EXTRA[distSym(D)];
      const maxL = Math.min(L, n - i);
      // Every length the length symbols can hold up to L: within a symbol's
      // range a longer length costs the same, so only each range's maximum
      // matters. (No full-length-only shortcut: a shorter landing can enable
      // a much better match right after it.)
      let s = 0;
      while (s < 29 && LEN_BASE[s] <= maxL) {
        const l = Math.min(LEN_BASE[s] + (1 << LEN_EXTRA[s]) - 1, maxL);
        const nc = c + lenCostArr[l] + dc;
        if (nc < cost[i + l]) {
          cost[i + l] = nc;
          from[i + l] = i;
          tokLen[i + l] = l;
          tokDist[i + l] = D;
        }
        s++;
      }
    }
  }
  // Backtrack into a token list: [lit] or [len, dist].
  const tokens = [];
  let p = n;
  while (p > 0) {
    const f = from[p];
    const l = tokLen[p];
    if (l === 0) tokens.push(data[f]);
    else tokens.push([l, tokDist[p]]);
    p = f;
  }
  tokens.reverse();
  return tokens;
}

function tokenFreqs(tokens) {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (const t of tokens) {
    if (typeof t === 'number') litFreq[t]++;
    else {
      litFreq[257 + lenSym(t[0])]++;
      distFreq[distSym(t[1])]++;
    }
  }
  litFreq[256]++; // end of block
  return { litFreq, distFreq };
}

// Encode tokens as one dynamic-Huffman deflate block (or fixed if smaller).
// Returns the bit length only when `measure` is true.
function encodeBlock(tokens, litLens, distLens, fixed, w) {
  const lit = canonicalCodes(litLens);
  const dist = canonicalCodes(distLens);
  if (fixed) {
    // Fixed Huffman: literal/length 0-143: 8, 144-255: 9, 256-279: 7, 280-287: 8; dist: 5.
    const fixedLitLen = (s) => (s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8);
    let bits = 3;
    for (const t of tokens) {
      if (typeof t === 'number') bits += fixedLitLen(t);
      else {
        const s = lenSym(t[0]);
        bits += fixedLitLen(257 + s) + LEN_EXTRA[s];
        const ds = distSym(t[1]);
        bits += 5 + DIST_EXTRA[ds];
      }
    }
    bits += 7; // end of block
    return bits;
  }
  // Dynamic block header bit cost: count the code-length code.
  const hlit = 29; // lit/len codes 0..285 used: trim trailing zeros below.
  let nLit = 286;
  while (nLit > 257 && litLens[nLit - 1] === 0) nLit--;
  let nDist = 30;
  while (nDist > 1 && distLens[nDist - 1] === 0) nDist--;
  // Build the code-length sequence with RLE.
  const seq = [];
  const all = new Uint8Array(nLit + nDist);
  all.set(litLens.subarray(0, nLit), 0);
  all.set(distLens.subarray(0, nDist), nLit);
  const clFreq = new Uint32Array(19);
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        seq.push([18, take - 11]);
        clFreq[18]++;
        r -= take;
      }
      if (r >= 3) {
        seq.push([17, r - 3]);
        clFreq[17]++;
        r = 0;
      }
      while (r-- > 0) {
        seq.push([0, 0]);
        clFreq[0]++;
      }
    } else {
      seq.push([v, 0]);
      clFreq[v]++;
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        seq.push([16, take - 3]);
        clFreq[16]++;
        r -= take;
      }
      while (r-- > 0) {
        seq.push([v, 0]);
        clFreq[v]++;
      }
    }
    i += run;
  }
  const clLens = huffmanLengths(clFreq, 7);
  const cl = canonicalCodes(clLens);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 3 + 5 + 5 + 4 + hclen * 3;
  for (let k = 0; k < hclen; k++) bits += clLens[CL_ORDER[k]] > 0 ? 3 : 0; // placeholder, replaced below
  // (Recompute properly: each of the hclen code-length-code lengths costs 3 bits.)
  bits = 3 + 5 + 5 + 4 + hclen * 3;
  for (const [sym, extra] of seq) {
    bits += clLens[sym];
    if (sym === 16) bits += 2;
    else if (sym === 17) bits += 3;
    else if (sym === 18) bits += 7;
  }
  for (const t of tokens) {
    if (typeof t === 'number') bits += litLens[t];
    else {
      const s = lenSym(t[0]);
      bits += litLens[257 + s] + LEN_EXTRA[s];
      const ds = distSym(t[1]);
      bits += distLens[ds] + DIST_EXTRA[ds];
    }
  }
  bits += litLens[256];
  return bits;
}

// Write one dynamic block's bits into the writer (header + tokens).
function writeDynamicBlock(w, tokens, litLens, distLens) {
  const lit = canonicalCodes(litLens);
  const dist = canonicalCodes(distLens);
  let nLit = 286;
  while (nLit > 257 && litLens[nLit - 1] === 0) nLit--;
  let nDist = 30;
  while (nDist > 1 && distLens[nDist - 1] === 0) nDist--;
  const all = new Uint8Array(nLit + nDist);
  all.set(litLens.subarray(0, nLit), 0);
  all.set(distLens.subarray(0, nDist), nLit);
  const seq = [];
  const clFreq = new Uint32Array(19);
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        seq.push([18, take - 11]);
        clFreq[18]++;
        r -= take;
      }
      if (r >= 3) {
        seq.push([17, r - 3]);
        clFreq[17]++;
        r = 0;
      }
      while (r-- > 0) {
        seq.push([0, 0]);
        clFreq[0]++;
      }
    } else {
      seq.push([v, 0]);
      clFreq[v]++;
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        seq.push([16, take - 3]);
        clFreq[16]++;
        r -= take;
      }
      while (r-- > 0) {
        seq.push([v, 0]);
        clFreq[v]++;
      }
    }
    i += run;
  }
  const clLens = huffmanLengths(clFreq, 7);
  const cl = canonicalCodes(clLens);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  w.writeBits(2, 2); // BTYPE = dynamic (BFINAL written by caller as first bit)
  w.writeBits(nLit - 257, 5);
  w.writeBits(nDist - 1, 5);
  w.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.writeBits(clLens[CL_ORDER[k]], 3);
  for (const [sym, extra] of seq) {
    w.writeCode(cl.codes[sym], clLens[sym]);
    if (sym === 16) w.writeBits(extra, 2);
    else if (sym === 17) w.writeBits(extra, 3);
    else if (sym === 18) w.writeBits(extra, 7);
  }
  for (const t of tokens) {
    if (typeof t === 'number') w.writeCode(lit.codes[t], litLens[t]);
    else {
      const s = lenSym(t[0]);
      w.writeCode(lit.codes[257 + s], litLens[257 + s]);
      if (LEN_EXTRA[s] > 0) w.writeBits(t[0] - LEN_BASE[s], LEN_EXTRA[s]);
      const ds = distSym(t[1]);
      w.writeCode(dist.codes[ds], distLens[ds]);
      if (DIST_EXTRA[ds] > 0) w.writeBits(t[1] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.writeCode(lit.codes[256], litLens[256]);
}

// Fixed-Huffman block writer.
function writeFixedBlock(w, tokens) {
  const fixedLitLen = (s) => (s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8);
  const fixedLitCode = (s) => {
    if (s < 144) return 0x30 + s;
    if (s < 256) return 0x190 + (s - 144);
    if (s < 280) return s - 256;
    return 0xc0 + (s - 280);
  };
  for (const t of tokens) {
    if (typeof t === 'number') {
      const s = t;
      w.writeCode(fixedLitCode(s), fixedLitLen(s));
    } else {
      const s = lenSym(t[0]);
      const sym = 257 + s;
      w.writeCode(fixedLitCode(sym), fixedLitLen(sym));
      if (LEN_EXTRA[s] > 0) w.writeBits(t[0] - LEN_BASE[s], LEN_EXTRA[s]);
      const ds = distSym(t[1]);
      w.writeCode(ds, 5);
      if (DIST_EXTRA[ds] > 0) w.writeBits(t[1] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.writeCode(0, 7); // end of block (256)
}

// The optimal-parse deflate stream of `data` as a zlib stream (or null when the
// data is too small to bother).
function deflateOptimal(data) {
  const n = data.length;
  if (n < 64) return null;
  const { lenArr, distArr } = findMatches(data);
  // Pass 1 costs: fixed Huffman lengths.
  const fixedLitCost = new Float64Array(256);
  for (let b = 0; b < 256; b++) fixedLitCost[b] = b < 144 ? 8 : 9;
  const fixedLenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const s = lenSym(l);
    fixedLenCost[l] = (257 + s < 280 ? 7 : 8) + LEN_EXTRA[s];
  }
  const fixedDistLen = new Float64Array(30).fill(5);
  let tokens = optimalParse(data, lenArr, distArr, fixedLitCost, fixedLenCost, fixedDistLen);
  // Re-parse with dynamic costs from the previous parse's frequencies, twice
  // more: the fixed-cost pass overvalues literals (8-9 bits) against matches,
  // which biases the parse toward matches; each re-parse corrects the costs.
  for (let pass = 0; pass < 2; pass++) {
    const { litFreq, distFreq } = tokenFreqs(tokens);
    const litLens = huffmanLengths(litFreq, 15);
    const distLens = huffmanLengths(distFreq, 15);
    const litCost = new Float64Array(256);
    for (let b = 0; b < 256; b++) litCost[b] = litLens[b] || 9;
    const lenCostArr = new Float64Array(259);
    for (let l = 3; l <= 258; l++) {
      const s = lenSym(l);
      lenCostArr[l] = (litLens[257 + s] || 8) + LEN_EXTRA[s];
    }
    const distLenArr = new Float64Array(30);
    for (let d = 0; d < 30; d++) distLenArr[d] = distLens[d] || 5;
    tokens = optimalParse(data, lenArr, distArr, litCost, lenCostArr, distLenArr);
  }
  // Split tokens into blocks of at most 65536 tokens; encode each block dynamic
  // or fixed, whichever is smaller.
  const BLOCK_TOKENS = 65536;
  const w = new BitWriter();
  let at = 0;
  while (at < tokens.length) {
    const block = tokens.slice(at, at + BLOCK_TOKENS);
    const last = at + BLOCK_TOKENS >= tokens.length;
    const { litFreq: lf, distFreq: df } = tokenFreqs(block);
    const ll = huffmanLengths(lf, 15);
    const dl = huffmanLengths(df, 15);
    const dynBits = encodeBlock(block, ll, dl, false, null);
    const fixBits = encodeBlock(block, ll, dl, true, null);
    w.writeBits(last ? 1 : 0, 1);
    if (fixBits <= dynBits) {
      w.writeBits(1, 2); // BTYPE = fixed
      writeFixedBlock(w, block);
    } else {
      writeDynamicBlock(w, block, ll, dl);
    }
    at += BLOCK_TOKENS;
  }
  const raw = w.finish();
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(raw, 2);
  new DataView(out.buffer).setUint32(2 + raw.length, adler32(data));
  return out;
}

function deflateLevel9(raw) {
  return deflateSync(raw, { level: 9, memLevel: 9 });
}

function buildPng(width, height, form, raw) {
  const chunks = [['IHDR', ihdr(width, height, form.colourType)]];
  if (form.plte) chunks.push(['PLTE', form.plte]);
  if (form.trns) chunks.push(['tRNS', form.trns]);
  const z9 = deflateLevel9(raw);
  let best = z9;
  try {
    const opt = deflateOptimal(raw);
    if (opt !== null && opt.length < best.length) best = opt;
  } catch {
    // Fall back to zlib level 9 on any encoder fault.
  }
  chunks.push(['IDAT', best]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks.map(([t, d]) => chunk(t, d)));
}

function encode(rgba, width, height) {
  const { form, data } = screen(rgba, width, height);
  return buildPng(width, height, form, data);
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const png = encode(rgba, width, height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
