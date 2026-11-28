/**
 * A minimal PNG codec, for verifying and shrinking the brand rasters.
 *
 * Only what this project produces is supported: 8-bit, non-interlaced. Anything
 * else throws rather than guessing — a silently mis-decoded brand asset is worse
 * than a failed build.
 *
 * There is no image dependency in this repo on purpose (see
 * scripts/build-brand-assets.mjs), so the two things the build genuinely needs —
 * "is the artwork where I think it is" and "make this smaller without changing a
 * pixel" — live here instead.
 */

import { deflateSync, inflateSync } from 'node:zlib';

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEFLATE = { level: 9, memLevel: 9 };

/** Channel count per PNG colour type. Colour type 3 (palette) expands to RGBA. */
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** Split a PNG into its header, concatenated IDAT stream, and palette chunks. */
function readChunks(buf) {
  if (!buf.subarray(0, 8).equals(SIG)) throw new Error('not a PNG');
  let off = 8;
  let ihdr = null;
  let plte = null;
  let trns = null;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      ihdr = {
        raw: data,
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        depth: data[8],
        colorType: data[9],
        interlace: data[12],
      };
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (!ihdr) throw new Error('no IHDR');
  if (ihdr.depth !== 8 || ihdr.interlace !== 0 || !CHANNELS[ihdr.colorType]) {
    throw new Error(
      `unsupported PNG (depth ${ihdr.depth}, colour ${ihdr.colorType}, interlace ${ihdr.interlace})`,
    );
  }
  return { ihdr, plte, trns, filtered: inflateSync(Buffer.concat(idat)) };
}

/** Reverse the per-scanline filters into raw samples. */
function unfilter(filtered, width, height, channels) {
  const stride = width * channels;
  const out = Buffer.alloc(height * stride);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = filtered[pos++];
    const line = filtered.subarray(pos, pos + stride);
    pos += stride;
    const cur = out.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? cur[i - channels] : 0;
      const b = prev ? prev[i] : 0;
      const c = prev && i >= channels ? prev[i - channels] : 0;
      let v = line[i];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[i] = v & 0xff;
    }
  }
  return out;
}

/** Apply, per scanline, whichever filter yields the smallest absolute sum. */
function refilter(samples, width, height, channels) {
  const stride = width * channels;
  const out = Buffer.alloc(height * (stride + 1));
  const cand = Array.from({ length: 5 }, () => Buffer.alloc(stride));
  let o = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? samples.subarray((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? cur[i - channels] : 0;
      const b = prev ? prev[i] : 0;
      const c = prev && i >= channels ? prev[i - channels] : 0;
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      cand[0][i] = cur[i];
      cand[1][i] = (cur[i] - a) & 0xff;
      cand[2][i] = (cur[i] - b) & 0xff;
      cand[3][i] = (cur[i] - ((a + b) >> 1)) & 0xff;
      cand[4][i] = (cur[i] - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
    }
    let best = 0;
    let bestScore = Infinity;
    for (let f = 0; f < 5; f++) {
      let score = 0;
      for (let i = 0; i < stride; i++) {
        const v = cand[f][i];
        score += v < 128 ? v : 256 - v;
      }
      if (score < bestScore) {
        bestScore = score;
        best = f;
      }
    }
    out[o++] = best;
    cand[best].copy(out, o);
    o += stride;
  }
  return out;
}

/** Decode to 8-bit RGBA, whatever the source colour type. */
export function decodeRgba(buf) {
  const { ihdr, plte, trns, filtered } = readChunks(buf);
  const { width, height, colorType } = ihdr;
  const channels = CHANNELS[colorType];
  const samples = unfilter(filtered, width, height, channels);

  const rgba = Buffer.alloc(width * height * 4);
  for (let n = 0; n < width * height; n++) {
    const s = n * channels;
    const d = n * 4;
    if (colorType === 6) {
      samples.copy(rgba, d, s, s + 4);
    } else if (colorType === 2) {
      samples.copy(rgba, d, s, s + 3);
      rgba[d + 3] = 255;
    } else if (colorType === 0) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = 255;
    } else if (colorType === 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    } else {
      const e = samples[s];
      if (!plte) throw new Error('palette image without PLTE');
      rgba[d] = plte[e * 3];
      rgba[d + 1] = plte[e * 3 + 1];
      rgba[d + 2] = plte[e * 3 + 2];
      rgba[d + 3] = trns && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

/**
 * Bounding box of pixels that are not fully transparent.
 *
 * Every brand asset is authored so the artwork reaches all four edges, which
 * makes "content box equals canvas" a real invariant — and worth asserting,
 * because the renderer's failure mode is silent: a rescale or a mis-aimed crop
 * both come back with exactly the right pixel dimensions and the wrong picture.
 */
export function contentBox(buf) {
  const { width, height, rgba } = decodeRgba(buf);
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (rgba[(y * width + x) * 4 + 3] > 8) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return { empty: true, width: 0, height: 0, x: 0, y: 0 };
  return { empty: false, width: maxX - minX + 1, height: maxY - minY + 1, x: minX, y: minY };
}

function ihdrFor(width, height, colorType) {
  const d = Buffer.alloc(13);
  d.writeUInt32BE(width, 0);
  d.writeUInt32BE(height, 4);
  d[8] = 8;
  d[9] = colorType;
  return d;
}

/** Palette encode. Returns null when the image needs more than 256 entries. */
function asPalette(rgba, width, height) {
  const index = new Map();
  const indices = Buffer.alloc(width * height);
  for (let n = 0; n < width * height; n++) {
    const key = rgba.readUInt32BE(n * 4);
    let entry = index.get(key);
    if (entry === undefined) {
      if (index.size >= 256) return null;
      entry = index.size;
      index.set(key, entry);
    }
    indices[n] = entry;
  }
  const plte = Buffer.alloc(index.size * 3);
  const trns = Buffer.alloc(index.size);
  let needsAlpha = false;
  for (const [key, entry] of index) {
    plte[entry * 3] = (key >>> 24) & 0xff;
    plte[entry * 3 + 1] = (key >>> 16) & 0xff;
    plte[entry * 3 + 2] = (key >>> 8) & 0xff;
    trns[entry] = key & 0xff;
    if (trns[entry] !== 255) needsAlpha = true;
  }
  const parts = [SIG, chunk('IHDR', ihdrFor(width, height, 3)), chunk('PLTE', plte)];
  if (needsAlpha) parts.push(chunk('tRNS', trns));
  parts.push(
    chunk('IDAT', deflateSync(refilter(indices, width, height, 1), DEFLATE)),
    chunk('IEND', Buffer.alloc(0)),
  );
  return Buffer.concat(parts);
}

/**
 * Shrink a PNG without changing a single pixel.
 *
 * Two candidates, smallest wins:
 *   - the original filtered scanlines, re-deflated at maximum effort. This is
 *     most of the gain: qlmanage compresses weakly. Re-choosing filters was
 *     measured and gained nothing on this artwork, so it is not attempted.
 *   - a palette, when the image needs ≤256 colours. Flat marks usually do, and
 *     8bpp beats 32bpp — but not always once PLTE overhead is counted, which is
 *     why it competes rather than wins by default.
 *
 * Metadata chunks (sRGB, gAMA, cHRM, eXIf, iTXt) are dropped: the renderer emits
 * up to ~500 bytes of them and none of it means anything for a flat sRGB logo.
 *
 * Losslessness is verified by decoding both sides to RGBA and comparing, so a
 * bug here fails the build instead of quietly corrupting a brand asset.
 */
export function optimisePng(buf) {
  const { ihdr, filtered } = readChunks(buf);
  const { width, height } = ihdr;

  const candidates = [
    Buffer.concat([
      SIG,
      chunk('IHDR', ihdr.raw),
      chunk('IDAT', deflateSync(filtered, DEFLATE)),
      chunk('IEND', Buffer.alloc(0)),
    ]),
  ];

  const before = decodeRgba(buf);
  const palette = asPalette(before.rgba, width, height);
  if (palette) candidates.push(palette);

  let best = buf;
  for (const candidate of candidates) if (candidate.length < best.length) best = candidate;
  if (best === buf) return { buf, before: buf.length, after: buf.length, changed: false };

  const after = decodeRgba(best);
  if (
    after.width !== before.width ||
    after.height !== before.height ||
    !after.rgba.equals(before.rgba)
  ) {
    throw new Error('re-encode changed pixels — refusing to write');
  }
  return { buf: best, before: buf.length, after: best.length, changed: true };
}
