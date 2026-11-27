// png-squeeze: lossless PNG re-encoder that writes 1280x720 RGBA screenshots in as few bytes as it can.
// Node 22 stdlib only. Pipeline per image:
//   1. decode the stored input PNG (inflate + unfilter) to RGBA
//   2. screen colour-type forms (palette / grey / grey+alpha / RGB / RGBA, incl. tRNS key)
//      x filter choices (fixed, fewest-pairs, per-row brute force weighed by real deflate)
//   3. re-deflate the winner two ways and keep the smallest stream: zlib level 9 across
//      strategies, and an optimal-parse deflate (shortest-path parse under an iterated
//      Huffman cost model, per-block Huffman tables with recursive split trials);
//      the optimal-parse stream is verified by re-inflating it before it may win
//   4. write a minimal PNG (IHDR, PLTE?, tRNS?, IDAT, IEND), bit depth 8, not interlaced.
// Deterministic: no clock, no randomness, no environment input beyond /input and /output paths.
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC-32 / PNG chunk helpers ----------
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
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------- PNG decode (to RGBA) ----------
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      header = { width: view.getUint32(at - len - 4 + 0) || 0, height: 0, colourType: data[9] };
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header.width = dv.getUint32(0);
      header.height = dv.getUint32(4);
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
  }
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('bad inflate length');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1]; lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------- image analysis ----------
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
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
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}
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
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', [0]], ['luminance', [0, 'minsum', 'brute']]]) {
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'pairs', 'brute'] });
  return forms;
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
const BRUTE_LEVEL = 4;
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}
function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  if (raw === undefined) raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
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
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------- screen + encode ----------
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
function screen(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, zlib: new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length), bytes };
      } else spare = data;
    }
  }
  return best;
}
function bestDeflate(data) {
  let best = null;
  for (const s of [0, 1, 2, 3]) {
    const z = deflateSync(data, { level: 9, memLevel: 9, strategy: s });
    if (best === null || z.length < best.length) best = z;
  }
  return best;
}

// ---------- optimal-parse deflate (dynamic-Huffman blocks, hash-chain LZ77, DP shortest-path parse) ----------
// A second encoder, run beside zlib level 9; the smaller stream wins per image. Pure stdlib.
// The parse is a true shortest-path (dynamic programming) parse per ~1 MiB block under a Huffman
// cost model iterated from the previous parse, like zopfli: match lengths are tried at every
// length up to 48 and at each length-symbol bucket edge beyond that (the cost is constant inside
// a bucket, so interior lengths of long matches are dominated).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_SYM_OF = new Uint8Array(259);
for (let i = 0; i < 29; i++) {
  const base = LEN_BASE[i];
  const next = i + 1 < 29 ? LEN_BASE[i + 1] : 259;
  for (let l = base; l < next; l++) LEN_SYM_OF[l] = i;
}
const DIST_SYM_OF = new Uint8Array(32769);
for (let i = 0; i < 30; i++) {
  const base = DIST_BASE[i];
  const next = i + 1 < 30 ? DIST_BASE[i + 1] : 32769;
  for (let d = base; d < next; d++) DIST_SYM_OF[d] = i;
}
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Length-limited Huffman lengths: a heap Huffman tree when it fits maxBits, else the optimal
// length-limited code by package-merge (Larmore & Hirschberg). Always a complete prefix code.
function buildLengths(freqs, maxBits) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  let used = 0;
  for (let i = 0; i < n; i++) if (freqs[i] > 0) used++;
  if (used === 0) return lengths;
  if (used === 1) {
    for (let i = 0; i < n; i++) if (freqs[i] > 0) { lengths[i] = 1; break; }
    return lengths;
  }
  const heap = [];
  const push = (item) => {
    heap.push(item);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].f <= heap[i].f) break;
      const t = heap[p]; heap[p] = heap[i]; heap[i] = t;
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < heap.length && heap[l].f < heap[m].f) m = l;
        if (r < heap.length && heap[r].f < heap[m].f) m = r;
        if (m === i) break;
        const t = heap[m]; heap[m] = heap[i]; heap[i] = t;
        i = m;
      }
    }
    return top;
  };
  for (let i = 0; i < n; i++) if (freqs[i] > 0) push({ f: freqs[i], s: i });
  while (heap.length > 1) {
    const a = pop(), b = pop();
    push({ f: a.f + b.f, s: -1, l: a, r: b });
  }
  const root = pop();
  let maxDepth = 0;
  const assign = (node, depth) => {
    if (node.s >= 0) {
      lengths[node.s] = depth;
      if (depth > maxDepth) maxDepth = depth;
    } else {
      assign(node.l, depth + 1);
      assign(node.r, depth + 1);
    }
  };
  assign(root, 0);
  if (maxDepth <= maxBits) return lengths;
  const syms = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  syms.sort((a, b) => freqs[a] - freqs[b] || a - b);
  const leaf = (s) => ({ w: freqs[s], sym: s });
  const pack = (a, b) => ({ w: a.w + b.w, left: a, right: b });
  let seq = 0;
  const withSeq = (item) => { item.seq = seq++; return item; };
  const cmpItem = (a, b) => a.w - b.w || a.seq - b.seq;
  let list = syms.map((s) => withSeq(leaf(s)));
  for (let level = 0; level < maxBits; level++) {
    const next = [];
    list.sort(cmpItem);
    while (list.length > 1) {
      const a = list.shift();
      const b = list.shift();
      next.push(withSeq(pack(a, b)));
    }
    if (level + 1 === maxBits) { list = next; break; }
    list = next.concat(syms.map((s) => withSeq(leaf(s))));
  }
  list.sort(cmpItem);
  const chosen = list.slice(0, used - 1);
  lengths.fill(0);
  const count = (node) => {
    if (node.sym !== undefined) { lengths[node.sym]++; return; }
    count(node.left);
    count(node.right);
  };
  for (const item of chosen) count(item);
  return lengths;
}
function canonicalCodes(lengths) {
  const n = lengths.length;
  const codes = new Uint16Array(n);
  const blCount = new Int32Array(16);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  let code = 0;
  const nextCode = new Int32Array(16);
  for (let b = 1; b < 16; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len !== 0) codes[i] = nextCode[len]++;
  }
  const rev = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    let c = codes[i], r = 0;
    for (let b = 0; b < len; b++) { r = (r << 1) | (c & 1); c >>= 1; }
    rev[i] = r;
  }
  return rev;
}
class BitWriter {
  constructor() { this.bytes = []; this.bitBuf = 0; this.bitLen = 0; }
  write(value, count) {
    this.bitBuf |= (value & ((1 << count) - 1)) << this.bitLen;
    this.bitLen += count;
    while (this.bitLen >= 8) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf >>>= 8;
      this.bitLen -= 8;
    }
  }
  writeCode(code, len) { this.write(code, len); }
  finish() {
    if (this.bitLen > 0) this.bytes.push(this.bitBuf & 0xff);
    return Uint8Array.from(this.bytes);
  }
}
function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
function deflateOptimal(data) {
  const n = data.length;
  const blockSize = 1048576;
  const iterations = n > 2831152 ? 2 : 3;
  const maxChain = 192;
  const HASH_MASK = 65535;
  const head = new Int32Array(65536).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const matchLenCache = new Int16Array(n).fill(-1);
  const matchDistCache = new Int32Array(n).fill(-1);
  let insertedUpTo = -1;
  const hashAt = (p) => ((data[p] << 10) ^ (data[p + 1] << 5) ^ data[p + 2]) & HASH_MASK;
  const ensureInserted = (p) => {
    for (let q = insertedUpTo + 1; q <= p && q < n - 2; q++) {
      const h = hashAt(q);
      prev[q] = head[h];
      head[h] = q;
    }
    if (p > insertedUpTo) insertedUpTo = Math.min(p, n - 3);
  };
  const longestMatch = (p) => {
    const cached = matchLenCache[p];
    if (cached >= 0) return cached;
    ensureInserted(p);
    const maxLen = Math.min(258, n - p);
    let bestLen = 0, bestDist = 0;
    if (maxLen >= 3) {
      let cur = prev[p];
      let chain = maxChain;
      const limit = p - 32768;
      while (cur > limit && chain-- > 0) {
        if (data[cur + bestLen] === data[p + bestLen] && data[cur] === data[p]) {
          let len = 0;
          while (len < maxLen && data[cur + len] === data[p + len]) len++;
          if (len > bestLen) {
            bestLen = len; bestDist = p - cur;
            if (len >= maxLen) break;
            if (len >= 64) chain = Math.min(chain, 48);
          }
        }
        cur = prev[cur];
      }
    }
    matchLenCache[p] = bestLen;
    matchDistCache[p] = bestDist;
    return bestLen;
  };
  const BUCKET_MAX = [];
  for (let sym = 0; sym < 29; sym++) {
    let mx = 0;
    for (let l = 3; l <= 258; l++) if (LEN_SYM_OF[l] === sym) mx = l;
    if (mx) BUCKET_MAX.push(mx);
  }
  const litCost = new Float64Array(288);
  const lenCost = new Float64Array(259);
  const distCost = new Float64Array(32769);
  const setCosts = (litLengths, distLengths) => {
    for (let s = 0; s < 288; s++) litCost[s] = litLengths[s] === 0 ? 1e9 : litLengths[s];
    for (let l = 3; l <= 258; l++) {
      const sym = LEN_SYM_OF[l];
      lenCost[l] = litCost[257 + sym] + LEN_EXTRA[sym];
    }
    for (let d = 1; d <= 32768; d++) {
      const sym = DIST_SYM_OF[d];
      distCost[d] = (distLengths[sym] === 0 ? 1e9 : distLengths[sym]) + DIST_EXTRA[sym];
    }
  };
  const fixedLit = new Uint8Array(288);
  for (let s = 0; s < 144; s++) fixedLit[s] = 8;
  for (let s = 144; s < 256; s++) fixedLit[s] = 9;
  for (let s = 256; s < 280; s++) fixedLit[s] = 7;
  for (let s = 280; s < 288; s++) fixedLit[s] = 8;
  const fixedDist = new Uint8Array(32).fill(5);
  const costs = new Float64Array(blockSize + 1);
  const choiceLen = new Int16Array(blockSize + 1);
  const choiceDist = new Int32Array(blockSize + 1);
  const parseBlock = (start, end) => {
    const size = end - start;
    costs.fill(Infinity, 0, size + 1);
    costs[0] = 0;
    for (let j = 0; j < size; j++) {
      const ci = costs[j];
      if (ci === Infinity) continue;
      const i = start + j;
      const cl = ci + litCost[data[i]];
      if (cl < costs[j + 1]) { costs[j + 1] = cl; choiceLen[j + 1] = 1; choiceDist[j + 1] = 0; }
      const rem = end - i;
      if (rem >= 3) {
        const ll = longestMatch(i);
        if (ll >= 3) {
          const d = matchDistCache[i];
          const dc = distCost[d];
          const maxL = Math.min(ll, rem);
          if (maxL <= 48) {
            for (let l = 3; l <= maxL; l++) {
              const cand = ci + lenCost[l] + dc;
              if (cand < costs[j + l]) { costs[j + l] = cand; choiceLen[j + l] = l; choiceDist[j + l] = d; }
            }
          } else {
            for (let b = 0; b < BUCKET_MAX.length; b++) {
              let l = BUCKET_MAX[b];
              if (l > maxL) l = maxL;
              if (l >= 3) {
                const cand = ci + lenCost[l] + dc;
                if (cand < costs[j + l]) { costs[j + l] = cand; choiceLen[j + l] = l; choiceDist[j + l] = d; }
              }
              if (BUCKET_MAX[b] >= maxL) break;
            }
          }
        }
      }
    }
    const revT = [];
    const revD = [];
    let j = size;
    while (j > 0) {
      const l = choiceLen[j] || 1;
      if (l === 1) { revT.push(data[start + j - 1]); revD.push(0); j -= 1; }
      else { revT.push(256 + l); revD.push(choiceDist[j]); j -= l; }
    }
    const toks = new Array(revT.length);
    const dists = new Array(revD.length);
    for (let k = 0; k < revT.length; k++) { toks[k] = revT[revT.length - 1 - k]; dists[k] = revD[revD.length - 1 - k]; }
    return { toks, dists };
  };
  const countFreqs = (toks, dists) => {
    const litFreq = new Uint32Array(288);
    const distFreq = new Uint32Array(32);
    for (let k = 0; k < toks.length; k++) {
      const t = toks[k];
      if (t < 256) litFreq[t]++;
      else { litFreq[257 + LEN_SYM_OF[t - 256]]++; distFreq[DIST_SYM_OF[dists[k]]]++; }
    }
    litFreq[256]++;
    return { litFreq, distFreq };
  };
  const encodeBlock = (bw, toks, dists, isFinal) => {
    const { litFreq, distFreq } = countFreqs(toks, dists);
    const litLengths = buildLengths(litFreq, 15);
    const distLengths = buildLengths(distFreq, 15);
    const fixSingle = (lengths, size) => {
      let nz = 0, only = -1;
      for (let i = 0; i < size; i++) if (lengths[i] > 0) { nz++; only = i; }
      if (nz === 0) { lengths[0] = 1; lengths[1] = 1; }
      else if (nz === 1) {
        lengths[only] = 1;
        for (let i = 0; i < size; i++) if (i !== only) { lengths[i] = 1; break; }
      }
    };
    fixSingle(litLengths, 288);
    fixSingle(distLengths, 32);
    const litCodes = canonicalCodes(litLengths);
    const distCodes = canonicalCodes(distLengths);
    let lastLit = 256;
    for (let i = 287; i >= 257; i--) if (litLengths[i] > 0) { lastLit = i; break; }
    let lastDist = 0;
    for (let i = 31; i >= 0; i--) if (distLengths[i] > 0) { lastDist = i; break; }
    const hlitCount = lastLit + 1;
    const hdistCount = lastDist + 1;
    const seq = [];
    for (let i = 0; i < hlitCount; i++) seq.push(litLengths[i]);
    for (let i = 0; i < hdistCount; i++) seq.push(distLengths[i]);
    const clSyms = [];
    {
      let k = 0;
      while (k < seq.length) {
        const v = seq[k];
        let run = 1;
        while (k + run < seq.length && seq[k + run] === v) run++;
        if (v === 0) {
          let left = run;
          while (left >= 11) {
            const take = Math.min(left, 138);
            clSyms.push({ sym: 18, extra: take - 11, extraBits: 7 });
            left -= take;
          }
          if (left >= 3) { clSyms.push({ sym: 17, extra: left - 3, extraBits: 3 }); left = 0; }
          while (left-- > 0) clSyms.push({ sym: 0, extra: 0, extraBits: 0 });
        } else {
          clSyms.push({ sym: v, extra: 0, extraBits: 0 });
          let left = run - 1;
          while (left >= 3) {
            const take = Math.min(left, 6);
            clSyms.push({ sym: 16, extra: take - 3, extraBits: 2 });
            left -= take;
          }
          while (left-- > 0) clSyms.push({ sym: v, extra: 0, extraBits: 0 });
        }
        k += run;
      }
    }
    const clFreq = new Uint32Array(19);
    for (const c of clSyms) clFreq[c.sym]++;
    const clLengths = buildLengths(clFreq, 7);
    fixSingle(clLengths, 19);
    const clCodes = canonicalCodes(clLengths);
    let hclen = 19;
    while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
    bw.write(isFinal ? 1 : 0, 1);
    bw.write(2, 2);
    bw.write(hlitCount - 257, 5);
    bw.write(hdistCount - 1, 5);
    bw.write(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) bw.write(clLengths[CL_ORDER[k]], 3);
    for (const c of clSyms) {
      bw.writeCode(clCodes[c.sym], clLengths[c.sym]);
      if (c.extraBits > 0) bw.write(c.extra, c.extraBits);
    }
    for (let k = 0; k < toks.length; k++) {
      const t = toks[k];
      if (t < 256) {
        bw.writeCode(litCodes[t], litLengths[t]);
      } else {
        const len = t - 256;
        const sym = LEN_SYM_OF[len];
        bw.writeCode(litCodes[257 + sym], litLengths[257 + sym]);
        if (LEN_EXTRA[sym] > 0) bw.write(len - LEN_BASE[sym], LEN_EXTRA[sym]);
        const d = dists[k];
        const dsym = DIST_SYM_OF[d];
        bw.writeCode(distCodes[dsym], distLengths[dsym]);
        if (DIST_EXTRA[dsym] > 0) bw.write(d - DIST_BASE[dsym], DIST_EXTRA[dsym]);
      }
    }
    bw.writeCode(litCodes[256], litLengths[256]);
  };
  const bw = new BitWriter();
  for (let start = 0; start < n;) {
    const end = Math.min(n, start + blockSize);
    const isFinal = end === n;
    setCosts(fixedLit, fixedDist);
    let parsed = parseBlock(start, end);
    for (let it = 1; it < iterations; it++) {
      const { litFreq, distFreq } = countFreqs(parsed.toks, parsed.dists);
      const litLengths = buildLengths(litFreq, 15);
      const distLengths = buildLengths(distFreq, 15);
      setCosts(litLengths, distLengths);
      parsed = parseBlock(start, end);
    }
    {
      // Encode-side trial: one Huffman table for the block, or the token list split at
      // byte-midpoints (recursively, depth 2) with a table per part; the smallest wins.
      const emit = (bw2, toks, dists, fin, depth) => {
        const snap = () => ({ n: bw2.bytes.length, buf: bw2.bitBuf, len: bw2.bitLen });
        const restore = (sn) => { bw2.bytes.length = sn.n; bw2.bitBuf = sn.buf; bw2.bitLen = sn.len; };
        const bits = (sn) => (bw2.bytes.length - sn.n) * 8 + (bw2.bitLen - sn.len);
        const s0 = snap();
        encodeBlock(bw2, toks, dists, fin);
        if (depth <= 0 || toks.length < 64) return;
        let total = 0;
        for (let k = 0; k < toks.length; k++) total += toks[k] < 256 ? 1 : toks[k] - 256;
        if (total < 32768) return;
        const half = total >> 1;
        let acc = 0, cut = 0;
        for (let k = 0; k < toks.length; k++) {
          acc += toks[k] < 256 ? 1 : toks[k] - 256;
          if (acc >= half) { cut = k + 1; break; }
        }
        if (cut <= 0 || cut >= toks.length) return;
        const whole = bits(s0);
        restore(s0);
        const s1 = snap();
        emit(bw2, toks.slice(0, cut), dists.slice(0, cut), false, depth - 1);
        emit(bw2, toks.slice(cut), dists.slice(cut), fin, depth - 1);
        if (bits(s1) >= whole) { restore(s0); encodeBlock(bw2, toks, dists, fin); }
      };
      emit(bw, parsed.toks, parsed.dists, isFinal, 2);
    }
    start = end;
  }
  const raw = bw.finish();
  const out = new Uint8Array(2 + raw.length + 4);
  out[0] = 0x78; out[1] = 0xda;
  out.set(raw, 2);
  const ad = adler32(data);
  out[2 + raw.length] = (ad >>> 24) & 0xff;
  out[2 + raw.length + 1] = (ad >>> 16) & 0xff;
  out[2 + raw.length + 2] = (ad >>> 8) & 0xff;
  out[2 + raw.length + 3] = ad & 0xff;
  return out;
}
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const best = screen(image.rgba, image.width, image.height);
  const z9 = bestDeflate(best.data);
  let mine = deflateOptimal(best.data);
  try {
    const back = inflateSync(mine, { maxOutputLength: best.data.length + 1 });
    if (back.length !== best.data.length) mine = z9;
    else for (let i = 0; i < back.length; i++) if (back[i] !== best.data[i]) { mine = z9; break; }
  } catch { mine = z9; }
  const idat = mine.length < z9.length ? mine : new Uint8Array(z9);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOfForm(image.width, image.height, best.form, idat));
}
