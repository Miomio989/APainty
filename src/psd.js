'use strict';
// Layered PSD writer (RGB 8-bit, RLE channels, groups, layer masks, blend modes, clipping, opacity, visibility).
const { flatten, overBg } = require('./render');
const { parseColor } = require('./color');
const KEYS = { normal: 'norm', pass: 'pass', multiply: 'mul ', screen: 'scrn', overlay: 'over', darken: 'dark', lighten: 'lite', 'color-dodge': 'div ', 'color-burn': 'idiv', 'hard-light': 'hLit', 'soft-light': 'sLit', difference: 'diff', exclusion: 'smud', 'linear-burn': 'lbrn', 'linear-dodge': 'lddg', 'linear-light': 'lLit', 'vivid-light': 'vLit', 'pin-light': 'pLit', 'hard-mix': 'hMix', subtract: 'fsub', divide: 'fdiv', hue: 'hue ', saturation: 'sat ', color: 'colr', luminosity: 'lum ', 'darker-color': 'dkCl', 'lighter-color': 'lgCl' };
class W {
  constructor() { this.parts = []; this.len = 0; }
  push(b) { this.parts.push(b); this.len += b.length; return this; }
  u8(v) { return this.push(Buffer.from([v & 255])); }
  u16(v) { const b = Buffer.alloc(2); b.writeUInt16BE(v & 0xffff); return this.push(b); }
  i16(v) { const b = Buffer.alloc(2); b.writeInt16BE(v); return this.push(b); }
  u32(v) { const b = Buffer.alloc(4); b.writeUInt32BE(v >>> 0); return this.push(b); }
  i32(v) { const b = Buffer.alloc(4); b.writeInt32BE(v); return this.push(b); }
  str(s) { return this.push(Buffer.from(s, 'latin1')); }
  buf() { return Buffer.concat(this.parts); }
}
function packBits(row) {
  const out = []; let i = 0; const n = row.length;
  while (i < n) {
    let j = i + 1;
    while (j < n && row[j] === row[i] && j - i < 128) j++;
    if (j - i >= 2) { out.push(257 - (j - i), row[i]); i = j; continue; }
    let k = i + 1;
    while (k < n && k - i < 128 && !(k + 1 < n && row[k] === row[k + 1])) k++;
    out.push(k - i - 1); for (let q = i; q < k; q++) out.push(row[q]); i = k;
  }
  return Buffer.from(out);
}
/** planes: array of Uint8Array (w*h each). Returns {counts:[..u16 per row..], data: Buffer} */
function rle(plane, w, h) {
  const counts = [], rows = [];
  for (let y = 0; y < h; y++) { const r = packBits(plane.subarray(y * w, (y + 1) * w)); counts.push(r.length); rows.push(r); }
  return { counts, data: Buffer.concat(rows) };
}
function channelBlob(plane, w, h) {
  if (!w || !h) { const b = Buffer.alloc(2); return b; }
  const r = rle(plane, w, h), head = Buffer.alloc(2 + h * 2);
  head.writeUInt16BE(1, 0); r.counts.forEach((c, i) => head.writeUInt16BE(c, 2 + i * 2));
  return Buffer.concat([head, r.data]);
}
function pascal(name) {
  const s = Buffer.from(name.replace(/[^\x20-\x7e]/g, '?').slice(0, 255), 'latin1');
  const total = 1 + s.length, pad = (4 - (total % 4)) % 4;
  return Buffer.concat([Buffer.from([s.length]), s, Buffer.alloc(pad)]);
}
function block(key, data) { // additional layer info, data padded to even length
  const pad = data.length % 2 ? 1 : 0, w = new W();
  w.str('8BIM').str(key).u32(data.length + pad).push(data); if (pad) w.u8(0);
  return w.buf();
}
function luni(name) { const s = Buffer.from(name, 'utf16le').swap16(), w = new W(); w.u32(name.length).push(s); if (name.length * 2 % 4 === 0) w.u16(0); return block('luni', w.buf()); }
function lsct(type, blend) { const w = new W(); w.u32(type); if (blend) w.str('8BIM').str(KEYS[blend] || 'norm'); return block('lsct', w.buf()); }
function layerRecord(doc, l, kind) { // kind: 'pixel' | 'groupStart'(header, top) | 'divider'
  const Wd = doc.width, Hd = doc.height;
  let rect = [0, 0, 0, 0], planes = [null, null, null, null], pw = 0, ph = 0;
  if (kind === 'pixel') {
    const r = doc.getRes('L' + l.id);
    if (r) {
      let x0 = Wd, y0 = Hd, x1 = -1, y1 = -1; const d = r.data;
      for (let y = 0; y < Hd; y++) for (let x = 0; x < Wd; x++) if (d[(y * Wd + x) * 4 + 3]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      if (x1 >= 0) {
        pw = x1 - x0 + 1; ph = y1 - y0 + 1; rect = [y0, x0, y1 + 1, x1 + 1];
        planes = [0, 1, 2, 3].map(() => new Uint8Array(pw * ph));
        for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) { const s = ((y0 + y) * Wd + x0 + x) * 4, q = y * pw + x; planes[0][q] = d[s]; planes[1][q] = d[s + 1]; planes[2][q] = d[s + 2]; planes[3][q] = d[s + 3]; }
      }
    }
  }
  const chans = []; // [id, blob]
  const empty = Buffer.alloc(2);
  if (kind === 'pixel' && pw) { chans.push([-1, channelBlob(planes[3], pw, ph)], [0, channelBlob(planes[0], pw, ph)], [1, channelBlob(planes[1], pw, ph)], [2, channelBlob(planes[2], pw, ph)]); }
  else chans.push([-1, empty], [0, empty], [1, empty], [2, empty]);
  const mask = kind !== 'divider' && l.hasMask ? doc.getRes('M' + l.id) : null;
  if (mask) chans.push([-2, channelBlob(mask.data, Wd, Hd)]);
  const w = new W();
  w.i32(rect[0]).i32(rect[1]).i32(rect[2]).i32(rect[3]).u16(chans.length);
  for (const [id, b] of chans) w.i16(id).u32(b.length);
  const isGroup = kind !== 'pixel';
  const name = kind === 'divider' ? '</Layer group>' : l.name;
  const blend = kind === 'divider' ? 'normal' : l.blend;
  w.str('8BIM').str(KEYS[blend] || 'norm').u8(Math.round((kind === 'divider' ? 1 : l.opacity) * 255)).u8(l.clip && !isGroup ? 1 : 0);
  w.u8((l.lock && kind === 'pixel' ? 1 : 0) | (l.visible && kind !== 'divider' || kind === 'divider' ? 0 : 2) | 8);
  w.u8(0);
  const extra = new W();
  if (mask) { extra.u32(20).i32(0).i32(0).i32(Hd).i32(Wd).u8(0).u8(l.maskOn ? 0 : 2).u16(0); } else extra.u32(0);
  extra.u32(0);
  extra.push(pascal(name));
  extra.push(luni(name));
  if (kind === 'groupStart') extra.push(lsct(l.collapsed ? 2 : 1, l.blend));
  if (kind === 'divider') extra.push(lsct(3));
  const eb = extra.buf();
  w.u32(eb.length).push(eb);
  return { head: w.buf(), blobs: chans.map((c) => c[1]) };
}
function writePSD(doc, opts) {
  opts = opts || {};
  const Wd = doc.width, Hd = doc.height, recs = [];
  const emit = (parent) => {
    for (const l of doc.layers.filter((x) => x.parent === parent)) {
      if (l.type === 'group') { recs.push(layerRecord(doc, l, 'divider')); emit(l.id); recs.push(layerRecord(doc, l, 'groupStart')); }
      else recs.push(layerRecord(doc, l, 'pixel'));
    }
  };
  emit(null);
  const hdr = new W();
  hdr.str('8BPS').u16(1).push(Buffer.alloc(6)).u16(3).u32(Hd).u32(Wd).u16(8).u16(3);
  hdr.u32(0); // colour mode data
  const res = new W(), dpi = (doc.dpi || 72) << 16;
  res.str('8BIM').u16(0x03ed).u16(0).u32(16).u32(dpi).u16(1).u16(1).u32(dpi).u16(1).u16(1);
  const rb = res.buf(); hdr.u32(rb.length).push(rb);
  const li = new W();
  li.i16(recs.length);
  for (const r of recs) li.push(r.head);
  for (const r of recs) for (const b of r.blobs) li.push(b);
  let lib = li.buf();
  if (lib.length % 2) lib = Buffer.concat([lib, Buffer.alloc(1)]);
  const lm = new W(); lm.u32(lib.length).push(lib).u32(0);
  const lmb = lm.buf();
  hdr.u32(lmb.length).push(lmb);
  // merged composite
  const bg = doc.background ? parseColor(doc.background) : { r: 255, g: 255, b: 255, a: 1 };
  const flat = flatten(doc, [0, 0, Wd, Hd], {}).data;
  overBg(flat, Wd, Hd, bg);
  const planes = [0, 1, 2].map((c) => { const p = new Uint8Array(Wd * Hd); for (let i = 0; i < Wd * Hd; i++) p[i] = flat[i * 4 + c]; return p; });
  const rl = planes.map((p) => rle(p, Wd, Hd));
  const ih = Buffer.alloc(2 + 3 * Hd * 2); ih.writeUInt16BE(1, 0);
  let k = 2; for (const r of rl) for (const c of r.counts) { ih.writeUInt16BE(c, k); k += 2; }
  return Buffer.concat([hdr.buf(), ih, ...rl.map((r) => r.data)]);
}
module.exports = { writePSD, packBits };
