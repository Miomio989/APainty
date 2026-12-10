'use strict';
// Dependency-free PNG encoder/decoder (8-bit; decoder handles all colour types, bit depths <=16, Adam7).
const zlib = require('zlib');
let CRC_T = null;
function crc32(buf) {
  if (zlib.crc32) return zlib.crc32(buf);
  if (!CRC_T) { CRC_T = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; CRC_T[n] = c >>> 0; } }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_T[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  Buffer.from(data.buffer, data.byteOffset, data.length).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
/** data: Uint8Array w*h*ch, ch = 4 (RGBA), 3 (RGB), 2 (GA) or 1 (gray). opts: {level, text:{k:v}, dpi} */
function encodePNG(data, w, h, ch, opts) {
  opts = opts || {};
  ch = ch || 4;
  const ctype = { 1: 0, 2: 4, 3: 2, 4: 6 }[ch];
  const stride = w * ch;
  const raw = Buffer.alloc((stride + 1) * h);
  const cand = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride));
  for (let y = 0; y < h; y++) {
    const row = data.subarray(y * stride, (y + 1) * stride);
    const prev = y ? data.subarray((y - 1) * stride, y * stride) : null;
    let best = 0, bestCost = Infinity;
    for (let f = 0; f < 5; f++) {
      const o = cand[f];
      let cost = 0;
      for (let i = 0; i < stride; i++) {
        const a = i >= ch ? row[i - ch] : 0, b = prev ? prev[i] : 0, c = prev && i >= ch ? prev[i - ch] : 0;
        let p;
        if (f === 0) p = 0;
        else if (f === 1) p = a;
        else if (f === 2) p = b;
        else if (f === 3) p = (a + b) >> 1;
        else { const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c); p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
        const v = (row[i] - p) & 255;
        o[i] = v;
        cost += v < 128 ? v : 256 - v;
      }
      if (cost < bestCost) { bestCost = cost; best = f; }
      if (f === 0 && bestCost === 0) break;
    }
    raw[y * (stride + 1)] = best;
    raw.set(cand[best], y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = ctype;
  const parts = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  if (opts.dpi) { const p = Buffer.alloc(9); const ppm = Math.round(opts.dpi / 0.0254); p.writeUInt32BE(ppm, 0); p.writeUInt32BE(ppm, 4); p[8] = 1; parts.push(chunk('pHYs', p)); }
  const text = Object.assign({ Software: 'APainty' }, opts.text || {});
  for (const k of Object.keys(text)) parts.push(chunk('tEXt', Buffer.from(k + '\0' + text[k], 'latin1')));
  parts.push(chunk('IDAT', zlib.deflateSync(raw, { level: opts.level == null ? 6 : opts.level })));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}
/** Returns {width,height,data: Uint8Array RGBA}. */
function decodePNG(buf) {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG file');
  let p = 8, w = 0, h = 0, depth = 8, ctype = 6, interlace = 0, pal = null, trns = null;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString('latin1', p + 4, p + 8), d = buf.subarray(p + 8, p + 8 + len);
    p += 12 + len;
    if (type === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); depth = d[8]; ctype = d[9]; interlace = d[12]; }
    else if (type === 'PLTE') pal = d;
    else if (type === 'tRNS') trns = d;
    else if (type === 'IDAT') idat.push(d);
    else if (type === 'IEND') break;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const chans = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ctype];
  const bpp = Math.max(1, (chans * depth) >> 3);
  const out = new Uint8Array(w * h * 4);
  const passes = interlace ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] : [[0, 0, 1, 1]];
  let pos = 0;
  const maxv = (1 << depth) - 1;
  for (const [x0, y0, dx, dy] of passes) {
    const pw = Math.ceil((w - x0) / dx), ph = Math.ceil((h - y0) / dy);
    if (pw <= 0 || ph <= 0) continue;
    const stride = Math.ceil((pw * chans * depth) / 8);
    let prev = new Uint8Array(stride);
    for (let y = 0; y < ph; y++) {
      const f = raw[pos++];
      const row = new Uint8Array(raw.buffer, raw.byteOffset + pos, stride).slice();
      pos += stride;
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? row[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
        let v = row[i];
        if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
        else if (f === 4) { const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
        row[i] = v & 255;
      }
      const sample = (x, c) => {
        const idx = x * chans + c;
        if (depth === 8) return row[idx];
        if (depth === 16) return row[idx * 2]; // high byte
        const bit = idx * depth, byte = row[bit >> 3];
        return (byte >> (8 - depth - (bit & 7))) & maxv;
      };
      for (let x = 0; x < pw; x++) {
        const o = ((y0 + y * dy) * w + (x0 + x * dx)) * 4;
        let r, g, b, a = 255;
        if (ctype === 3) {
          const i = sample(x, 0); r = pal[i * 3]; g = pal[i * 3 + 1]; b = pal[i * 3 + 2]; if (trns && i < trns.length) a = trns[i];
        } else if (ctype === 0 || ctype === 4) {
          let v = sample(x, 0); const raw0 = v;
          if (depth < 8) v = Math.round((v * 255) / maxv);
          r = g = b = v;
          if (ctype === 4) a = depth === 16 ? row[(x * 2 + 1) * 2] : sample(x, 1);
          else if (trns && depth <= 8 && raw0 === trns.readUInt16BE(0)) a = 0;
        } else {
          r = sample(x, 0); g = sample(x, 1); b = sample(x, 2);
          if (ctype === 6) a = sample(x, 3);
          else if (trns && depth === 8 && r === trns.readUInt16BE(0) && g === trns.readUInt16BE(2) && b === trns.readUInt16BE(4)) a = 0;
        }
        out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = a;
      }
      prev = row;
    }
  }
  return { width: w, height: h, data: out };
}
module.exports = { encodePNG, decodePNG, crc32 };
