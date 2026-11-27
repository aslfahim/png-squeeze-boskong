// png-squeeze-boskong — palette-first PNG optimiser for make.fun's
// "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty.
//
// SPDX-License-Identifier: MIT
//
// Idea: lead with the palette. Screenshots in this contest cycle through
// flat (<=256 colours), rich, alpha and grey themes. A flat screenshot's
// pixels are a small set of colours, so the cheapest representation is
// almost always a palette (colour type 3, 1 byte per pixel) whose entries
// are ordered so that neighbouring palette indices are close in colour:
// filtered rows then stay near zero and deflate has little work to do.
// This entry tries three deterministic palette orderings (luminance,
// greedy nearest-neighbour walk in RGB space, frequency) and keeps the
// smallest file. Images with more than 256 distinct colours fall back to
// the cheapest exact colour type (grey, grey+alpha, RGB or RGBA), each
// encoded by trying every whole-image filter plan (None/Sub/Up/Average/
// Paeth plus per-row minimum-signed-sum) at zlib level 9 and keeping the
// smallest actually-compressed result — a per-row heuristic alone does
// not predict deflate size.
//
// Deterministic: no clock, no randomness, no environment-dependent
// branching. The same input bytes always produce the same output bytes.
// Only Node built-ins are used (fs, path, zlib).

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants as zc } from 'node:zlib';

const WIDTH = 1280;
const HEIGHT = 720;

// ---------------------------------------------------------------------------
// CRC-32 (PNG's ISO 3309) and chunk assembly
// ---------------------------------------------------------------------------

const CRC_TABLE: Int32Array = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdr(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  return d;
}

/** Assemble a complete PNG from IHDR colour type, optional PLTE/tRNS and one IDAT. */
function assemblePng(
  colourType: number,
  plte: Uint8Array | null,
  trns: Uint8Array | null,
  idat: Uint8Array,
): Uint8Array {
  const sig = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  const parts: Uint8Array[] = [sig, chunk('IHDR', ihdr(WIDTH, HEIGHT, colourType))];
  if (plte !== null) parts.push(chunk('PLTE', plte));
  if (trns !== null) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let size = 0;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// PNG decoding (bit depth 8, non-interlaced, colour types 0/2/3/4/6)
// ---------------------------------------------------------------------------

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

interface Decoded {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function decodePng(bytes: Uint8Array): Decoded {
  if (bytes.length < 8) throw new Error('file too short for a PNG signature');
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    if (at + 12 > bytes.length) throw new Error('truncated chunk header');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('truncated chunk');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(`bad CRC in ${type} chunk`);
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8) throw new Error('only bit depth 8 is supported');
      colourType = data[9];
      if (!(colourType in CHANNELS)) throw new Error(`unsupported colour type ${colourType}`);
      if (data[12] !== 0) throw new Error('interlaced PNGs are not supported');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      ended = true;
      break;
    } else {
      throw new Error(`unexpected chunk ${type}`);
    }
  }
  if (!ended || idatParts.length === 0) throw new Error('missing IEND or IDAT');
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts), {
    maxOutputLength: expected + 1,
  });
  if (raw.length !== expected) throw new Error(`inflated to ${raw.length} bytes, expected ${expected}`);
  // Unfilter into samples.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`row ${y} has filter type ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
      }
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
      }
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] =
          raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  // Expand to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      const v = (samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2];
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = v === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    // Colour type 3: palette.
    if (palette === null) throw new Error('palette image without PLTE');
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error(`palette index ${e} out of range`);
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Filtering: per-row choice by minimum sum of |signed byte|
// ---------------------------------------------------------------------------

function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/**
 * Filter every row of `samples` (width x bpp per row) with the per-row
 * minimum-signed-sum filter. Returns the raw scanline data (filter byte
 * + filtered bytes per row).
 */
function filterMinsum(samples: Uint8Array, width: number, height: number, bpp: number): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let bestType = 0;
    let bestSum = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const s = signedSum(trial[t]);
      if (s < bestSum) {
        bestSum = s;
        bestType = t;
      }
    }
    raw[y * (stride + 1)] = bestType;
    raw.set(trial[bestType], y * (stride + 1) + 1);
  }
  return raw;
}

/** Filter every row with one fixed filter type. */
function filterFixed(samples: Uint8Array, width: number, height: number, bpp: number, type: number): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    raw[y * (stride + 1)] = type;
    filterRow(type, cur, prev, bpp, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Whole-plan search: try each given filter plan, compress it at level 9, and
// keep the smallest file. A per-row heuristic (signed-byte sum) does NOT
// predict deflate size: on flat screenshots the unfiltered plan wins by a
// wide margin because long runs of identical bytes compress far better
// than filter-scattered bytes, while on photo-like patches Paeth wins.
// Only actually compressing each plan settles it, so that is what we do.
// The winning plan is also tried with the filtered zlib strategy.
// ---------------------------------------------------------------------------

function encodePlans(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  colourType: number,
  plte: Uint8Array | null,
  trns: Uint8Array | null,
  plans: (number | 'minsum')[],
): Uint8Array {
  let best: Uint8Array | null = null;
  let bestPlan = -1; // -1 = minsum plan
  for (const plan of plans) {
    const raw = plan === 'minsum' ? filterMinsum(samples, width, height, bpp) : filterFixed(samples, width, height, bpp, plan);
    const idat = deflateSync(raw, { level: 9, strategy: zc.Z_DEFAULT_STRATEGY });
    const png = assemblePng(colourType, plte, trns, idat);
    if (best === null || png.length < best.length) {
      best = png;
      bestPlan = plan === 'minsum' ? -1 : plan;
    }
  }
  // Retry the winning plan with the filtered strategy.
  const rawBest =
    bestPlan === -1 ? filterMinsum(samples, width, height, bpp) : filterFixed(samples, width, height, bpp, bestPlan);
  const idatFiltered = deflateSync(rawBest, { level: 9, strategy: zc.Z_FILTERED });
  const pngFiltered = assemblePng(colourType, plte, trns, idatFiltered);
  if (pngFiltered.length < (best as Uint8Array).length) best = pngFiltered;
  return best as Uint8Array;
}

// ---------------------------------------------------------------------------
// Palette ordering
// ---------------------------------------------------------------------------

interface Colour {
  r: number;
  g: number;
  b: number;
  a: number;
  key: number; // 32-bit RGBA key
  freq: number;
}

function luminance(c: Colour): number {
  return 0.299 * c.r + 0.587 * c.g + 0.114 * c.b;
}

/** Order by luminance, ties by frequency (desc), then by colour. */
function orderByLuminance(colours: Colour[]): Colour[] {
  return [...colours].sort((x, y) => {
    const d = luminance(x) - luminance(y);
    if (d !== 0) return d;
    if (y.freq !== x.freq) return y.freq - x.freq;
    return x.key - y.key;
  });
}

/** Order by frequency (desc), ties by luminance, then by colour. */
function orderByFrequency(colours: Colour[]): Colour[] {
  return [...colours].sort((x, y) => {
    if (y.freq !== x.freq) return y.freq - x.freq;
    const d = luminance(x) - luminance(y);
    if (d !== 0) return d;
    return x.key - y.key;
  });
}

/**
 * Greedy nearest-neighbour walk in RGB space: start from the most
 * frequent colour, then repeatedly jump to the closest unvisited colour.
 * Consecutive palette indices end up close in colour, so Sub-filtered
 * index deltas stay small. Deterministic tie-breaks throughout.
 */
function orderGreedyWalk(colours: Colour[]): Colour[] {
  const n = colours.length;
  const used = new Uint8Array(n);
  const out: Colour[] = [];
  // Start: most frequent, ties by luminance then key.
  let start = 0;
  for (let i = 1; i < n; i++) {
    const a = colours[i];
    const b = colours[start];
    if (a.freq > b.freq || (a.freq === b.freq && (luminance(a) < luminance(b) || (luminance(a) === luminance(b) && a.key < b.key)))) {
      start = i;
    }
  }
  let cur = start;
  for (let step = 0; step < n; step++) {
    used[cur] = 1;
    out.push(colours[cur]);
    if (step === n - 1) break;
    const c = colours[cur];
    let best = -1;
    let bestDist = Infinity;
    let bestFreq = -1;
    let bestKey = 0;
    for (let i = 0; i < n; i++) {
      if (used[i]) continue;
      const o = colours[i];
      const dr = o.r - c.r;
      const dg = o.g - c.g;
      const db = o.b - c.b;
      const dist = dr * dr + dg * dg + db * db;
      if (
        dist < bestDist ||
        (dist === bestDist && (o.freq > bestFreq || (o.freq === bestFreq && o.key < bestKey)))
      ) {
        best = i;
        bestDist = dist;
        bestFreq = o.freq;
        bestKey = o.key;
      }
    }
    cur = best;
  }
  return out;
}

/** Build PLTE (+ tRNS when any entry is transparent) for an ordering. */
function paletteChunks(ordered: Colour[]): { plte: Uint8Array; trns: Uint8Array | null } {
  const plte = new Uint8Array(ordered.length * 3);
  let needTrns = false;
  let lastOpaque = -1;
  for (let i = 0; i < ordered.length; i++) {
    plte[i * 3] = ordered[i].r;
    plte[i * 3 + 1] = ordered[i].g;
    plte[i * 3 + 2] = ordered[i].b;
    if (ordered[i].a !== 255) {
      needTrns = true;
      lastOpaque = i;
    }
  }
  if (!needTrns) return { plte, trns: null };
  // tRNS may stop at the last non-opaque entry; later entries are opaque.
  const trns = new Uint8Array(lastOpaque + 1);
  for (let i = 0; i <= lastOpaque; i++) trns[i] = ordered[i].a;
  return { plte, trns };
}

/** Map every pixel of `rgba` to its palette index under `ordered`. */
function indexImage(rgba: Uint8Array, ordered: Colour[]): Uint8Array {
  const lut = new Map<number, number>();
  for (let i = 0; i < ordered.length; i++) lut.set(ordered[i].key, i);
  const n = rgba.length / 4;
  const idx = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const key =
      ((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]) >>> 0;
    idx[i] = lut.get(key) as number;
  }
  return idx;
}

// ---------------------------------------------------------------------------
// Per-image optimisation
// ---------------------------------------------------------------------------

/** Extract RGB / grey / grey+alpha sample planes from RGBA. */
function toRgb(rgba: Uint8Array): Uint8Array {
  const n = rgba.length / 4;
  const out = new Uint8Array(n * 3);
  for (let i = 0, d = 0; i < n; i++, d += 3) {
    out[d] = rgba[i * 4];
    out[d + 1] = rgba[i * 4 + 1];
    out[d + 2] = rgba[i * 4 + 2];
  }
  return out;
}

function toGrey(rgba: Uint8Array): Uint8Array {
  const n = rgba.length / 4;
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = rgba[i * 4];
  return out;
}

function toGreyAlpha(rgba: Uint8Array): Uint8Array {
  const n = rgba.length / 4;
  const out = new Uint8Array(n * 2);
  for (let i = 0, d = 0; i < n; i++, d += 2) {
    out[d] = rgba[i * 4];
    out[d + 1] = rgba[i * 4 + 3];
  }
  return out;
}

// Plans tried for multi-byte-per-pixel data. On the practice set the
// winners were always None (0), Up (2), Paeth (4) or the adaptive minsum
// plan; Sub (1) and Average (3) never won, and each level-9 deflate of a
// 3.7 MB stream costs real wall time, so they are skipped here to keep
// the whole 8-image set comfortably inside the 60 s wall. Palette data
// is 1 byte/px and cheap, so it still tries all six plans.
const FAST_PLANS: (number | 'minsum')[] = [0, 2, 4, 'minsum'];

/**
 * Optimise one screenshot. Palette first when the colour count allows
 * it; otherwise the cheapest exact colour type. Every candidate is fully
 * encoded and the smallest complete PNG wins.
 */
function optimise(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const n = width * height;
  // Single pass: distinct RGBA colours (capped at 257), grey? opaque?
  const freqMap = new Map<number, number>();
  let allGrey = true;
  let allOpaque = true;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) allOpaque = false;
    if (freqMap.size <= 256) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      freqMap.set(key, (freqMap.get(key) ?? 0) + 1);
    }
  }
  const distinct = freqMap.size;

  let best: Uint8Array | null = null;
  const consider = (png: Uint8Array): void => {
    if (best === null || png.length < best.length) best = png;
  };

  if (distinct <= 256 && !allGrey) {
    // ---- Palette-first path: three orderings, keep the smallest file. ----
    const colours: Colour[] = [];
    for (const [key, freq] of freqMap) {
      colours.push({
        r: (key >>> 24) & 0xff,
        g: (key >>> 16) & 0xff,
        b: (key >>> 8) & 0xff,
        a: key & 0xff,
        key,
        freq,
      });
    }
    const orderings = [orderByLuminance(colours), orderGreedyWalk(colours), orderByFrequency(colours)];
    for (const ordered of orderings) {
      const { plte, trns } = paletteChunks(ordered);
      const idx = indexImage(rgba, ordered);
      // Palette data is small (1 byte/px), so all six plans are affordable.
      consider(encodePlans(idx, width, height, 1, 3, plte, trns, [0, 1, 2, 3, 4, 'minsum']));
    }
  } else if (allGrey && allOpaque) {
    consider(encodePlans(toGrey(rgba), width, height, 1, 0, null, null, FAST_PLANS));
  } else if (allGrey) {
    consider(encodePlans(toGreyAlpha(rgba), width, height, 2, 4, null, null, FAST_PLANS));
  } else if (allOpaque) {
    consider(encodePlans(toRgb(rgba), width, height, 3, 2, null, null, FAST_PLANS));
  } else {
    consider(encodePlans(rgba, width, height, 4, 6, null, null, FAST_PLANS));
  }
  return best as Uint8Array;
}

// ---------------------------------------------------------------------------
// Driver: /input/<id>/image.png -> /output/<id>/image.png for every id
// ---------------------------------------------------------------------------

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const src = join(INPUT_DIR, id, 'image.png');
  const decoded = decodePng(new Uint8Array(readFileSync(src)));
  if (decoded.width !== WIDTH || decoded.height !== HEIGHT) {
    throw new Error(`${id}: expected ${WIDTH}x${HEIGHT}, got ${decoded.width}x${decoded.height}`);
  }
  const png = optimise(decoded.rgba, decoded.width, decoded.height);
  const outDir = join(OUTPUT_DIR, id);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'image.png'), png);
}
