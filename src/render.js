'use strict';
// Compositing of the layer tree and the agent-facing "view" renderer (zoom, grid + rulers, selection overlay).
const { clamp, fail, clipRect } = require('./util');
const { compositeLayer } = require('./blend');
const { resample, toPremul, fromPremul } = require('./raster');
const { parseColor } = require('./color');
const { encodePNG } = require('./png');

function layerVisible(doc, l, opts) {
  if (!l.visible && !(opts.force && opts.force.has(l.id))) return false;
  if (opts.hide && opts.hide.has(l.id)) return false;
  if (opts.only) {
    if (l.type === 'group') return doc.descendants(l.id).some((d) => opts.only.has(d.id)) || opts.only.has(l.id);
    return opts.only.has(l.id) || (l.parent != null && opts.only.has(l.parent));
  }
  return true;
}
function srcOf(doc, l, rect, opts) {
  if (l.type === 'group') {
    const buf = renderChildren(doc, l.id, rect, opts);
    return { data: buf, sw: rect[2], ox: rect[0], oy: rect[1] };
  }
  const r = doc.getRes('L' + l.id);
  if (!r) return null;
  if (l.thick) { // ArtRage-style impasto: light the layer from its thickness map (+ shared canvas grain) at render time
    const lit = require('./media').relight(doc, l, r, rect);
    if (lit) return { data: lit, sw: rect[2], ox: rect[0], oy: rect[1] };
  }
  return { data: r.data, sw: doc.width, ox: 0, oy: 0 };
}
function maskOf(doc, l, opts) {
  if (!l.hasMask || !l.maskOn || (opts && opts.noMasks)) return null;
  const m = doc.getRes('M' + l.id);
  return m ? m.data : null;
}
function renderChildren(doc, parentId, rect, opts, target) {
  const [, , rw, rh] = rect, out = target || new Uint8ClampedArray(rw * rh * 4);
  const kids = doc.layers.filter((l) => l.parent === parentId);
  let i = 0;
  while (i < kids.length) {
    const base = kids[i]; let j = i + 1; const clips = [];
    while (j < kids.length && kids[j].clip && !(base.type === 'group' && false)) { clips.push(kids[j]); j++; }
    i = j;
    if (!layerVisible(doc, base, opts)) continue;
    const mask = maskOf(doc, base, opts);
    if (base.type === 'group' && base.blend === 'pass' && !clips.length && base.opacity >= 1 && !mask) { renderChildren(doc, base.id, rect, opts, out); continue; }
    const s = srcOf(doc, base, rect, opts);
    if (!s) continue;
    const bm = base.type === 'group' && base.blend === 'pass' ? 'normal' : base.blend;
    const live = clips.filter((c) => layerVisible(doc, c, opts));
    if (!live.length) { compositeLayer(out, rect, s.data, s.sw, s.ox, s.oy, { opacity: base.opacity, blend: bm, mask, maskStride: doc.width }); continue; }
    const G = new Uint8ClampedArray(rw * rh * 4);
    compositeLayer(G, rect, s.data, s.sw, s.ox, s.oy, { opacity: 1, blend: 'normal', mask, maskStride: doc.width });
    const baseA = new Uint8Array(rw * rh); for (let k = 0; k < baseA.length; k++) baseA[k] = G[k * 4 + 3];
    for (const c of live) {
      const cs = srcOf(doc, c, rect, opts);
      if (cs) compositeLayer(G, rect, cs.data, cs.sw, cs.ox, cs.oy, { opacity: c.opacity, blend: c.blend === 'pass' ? 'normal' : c.blend, mask: maskOf(doc, c, opts), maskStride: doc.width, clipAlpha: baseA });
    }
    compositeLayer(out, rect, G, rw, rect[0], rect[1], { opacity: base.opacity, blend: bm });
  }
  return out;
}
/** Composite visible layers over canvas region rect [x,y,w,h]; transparent where empty. */
function flatten(doc, rect, opts) {
  const r = clipRect(rect || [0, 0, doc.width, doc.height], doc.width, doc.height);
  if (!r) fail('region outside canvas');
  return { rect: r, data: renderChildren(doc, null, r, opts || {}) };
}
function overBg(data, w, h, bg) { // flatten onto solid colour in place
  for (let i = 0; i < w * h; i++) { const a = data[i * 4 + 3] / 255; if (a === 1) continue; data[i * 4] = data[i * 4] * a + bg.r * (1 - a); data[i * 4 + 1] = data[i * 4 + 1] * a + bg.g * (1 - a); data[i * 4 + 2] = data[i * 4 + 2] * a + bg.b * (1 - a); data[i * 4 + 3] = 255; }
}
// ---- tiny digit font (3x5) ----
const GLYPH = { 0: '111101101101111', 1: '010110010010111', 2: '111001111100111', 3: '111001111001111', 4: '101101111001001', 5: '111100111001111', 6: '111100111101111', 7: '111001001010010', 8: '111101111101111', 9: '111101111001111', '-': '000000111000000' };
function drawText(buf, W, H, x, y, str, sc, col) {
  for (const ch of String(str)) {
    const g = GLYPH[ch];
    if (g) for (let j = 0; j < 5; j++) for (let i = 0; i < 3; i++) if (g[j * 3 + i] === '1') for (let sy = 0; sy < sc; sy++) for (let sx = 0; sx < sc; sx++) {
      const px = x + i * sc + sx, py = y + j * sc + sy;
      if (px >= 0 && py >= 0 && px < W && py < H) { const o = (py * W + px) * 4; buf[o] = col[0]; buf[o + 1] = col[1]; buf[o + 2] = col[2]; buf[o + 3] = 255; }
    }
    x += 4 * sc;
  }
}
const textW = (s, sc) => String(s).length * 4 * sc - sc;
function blendPx(buf, o, r, g, b, a) { buf[o] = buf[o] * (1 - a) + r * a; buf[o + 1] = buf[o + 1] * (1 - a) + g * a; buf[o + 2] = buf[o + 2] * (1 - a) + b * a; buf[o + 3] = 255; }
/**
 * Render a view. opts: rect [x,y,w,h] canvas region; zoom px-per-px (optional); max (longest side px, default 900);
 * grid: 'auto'|number|0; rulers; bg: 'checker'|colour; selection: bool; only/hide sets; layerMask: layer id (show mask grayscale)
 */
function renderView(doc, o) {
  const rect0 = o.rect || [0, 0, doc.width, doc.height];
  const rect = clipRect(rect0, doc.width, doc.height);
  if (!rect) fail(`view region outside canvas ${doc.width}x${doc.height}`);
  const [rx, ry, rw, rh] = rect;
  const maxSide = o.max || 900;
  let zoom = o.zoom || Math.min(32, maxSide / Math.max(rw, rh));
  if (!o.zoom && zoom > 1 && !o.rect) zoom = 1; // whole canvas: never upscale by default
  zoom = clamp(zoom, 0.01, 64);
  const ow = Math.max(1, Math.round(rw * zoom)), oh = Math.max(1, Math.round(rh * zoom));
  if (ow * oh > 40e6) fail(`view too large (${ow}x${oh}); lower zoom or use rect=`);
  let src;
  if (o.layerMask != null) { // grayscale mask view
    const m = doc.getRes('M' + o.layerMask);
    if (!m) fail('layer has no mask');
    src = new Uint8ClampedArray(rw * rh * 4);
    for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) { const v = m.data[(ry + y) * doc.width + rx + x], q = (y * rw + x) * 4; src[q] = src[q + 1] = src[q + 2] = v; src[q + 3] = 255; }
  } else src = flatten(doc, rect, { only: o.only, hide: o.hide, force: o.force, noMasks: o.noMasks }).data;
  const kernel = zoom >= 3 ? 'nearest' : 'linear';
  const img = zoom === 1 ? src : resample(src, rw, rh, ow, oh, kernel);
  // background
  const bgSpec = o.bg || 'checker';
  const cs = Math.max(6, Math.round(8)), bgc = bgSpec === 'checker' ? null : parseColor(bgSpec);
  for (let y = 0; y < oh; y++) for (let x = 0; x < ow; x++) {
    const p = (y * ow + x) * 4, a = img[p + 3] / 255;
    if (a === 1) continue;
    let r, g, b;
    if (bgc) { r = bgc.r; g = bgc.g; b = bgc.b; } else { const c = ((x / cs) | 0) + ((y / cs) | 0); r = g = b = c & 1 ? 204 : 245; }
    img[p] = img[p] * a + r * (1 - a); img[p + 1] = img[p + 1] * a + g * (1 - a); img[p + 2] = img[p + 2] * a + b * (1 - a); img[p + 3] = 255;
  }
  // selection overlay
  const sel = o.selection ? doc.selection() : null;
  if (sel) {
    const at = (cx, cy) => { const gx = clamp(rx + Math.floor(cx / zoom), 0, doc.width - 1), gy = clamp(ry + Math.floor(cy / zoom), 0, doc.height - 1); return sel[gy * doc.width + gx]; };
    for (let y = 0; y < oh; y++) for (let x = 0; x < ow; x++) {
      const v = at(x, y), p = (y * ow + x) * 4;
      if (v < 128) blendPx(img, p, 40, 60, 140, 0.18);
      const edge = (at(x + 1, y) < 128) !== (v < 128) || (at(x, y + 1) < 128) !== (v < 128);
      if (edge) { const d = ((x + y) >> 2) & 1; img[p] = img[p + 1] = img[p + 2] = d ? 0 : 255; }
    }
  }
  // grid + rulers
  let step = 0;
  const gridOpt = o.grid === undefined ? 'auto' : o.grid;
  const wantRulers = o.rulers !== false && (gridOpt !== 0 || o.rulers);
  if (gridOpt !== 0) {
    const nice = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000];
    step = gridOpt === 'auto' ? nice.find((s) => s * zoom >= 56) || 5000 : Number(gridOpt);
    if (!(step > 0)) step = 0;
  }
  const maxLab = Math.max(rx + rw, ry + rh);
  const sc = 2, digits = String(maxLab).length;
  const mx = wantRulers ? digits * 4 * sc + 8 : 0, my = wantRulers ? 5 * sc + 8 : 0;
  const FW = ow + mx, FH = oh + my, out = new Uint8ClampedArray(FW * FH * 4);
  for (let i = 0; i < FW * FH; i++) { out[i * 4] = out[i * 4 + 1] = out[i * 4 + 2] = 238; out[i * 4 + 3] = 255; }
  for (let y = 0; y < oh; y++) out.set(img.subarray(y * ow * 4, (y + 1) * ow * 4), ((y + my) * FW + mx) * 4);
  if (step) {
    const first = (v0) => Math.ceil(v0 / step) * step;
    for (let gx = first(rx); gx < rx + rw; gx += step) {
      const px = Math.round((gx - rx) * zoom);
      if (px >= ow) continue;
      const major = gx % (step * 5) === 0;
      for (let y = 0; y < oh; y++) { const p = ((y + my) * FW + mx + px) * 4; blendPx(out, p, 0, 0, 0, major ? 0.45 : 0.3); if (px + 1 < ow) blendPx(out, p + 4, 255, 255, 255, major ? 0.4 : 0.25); }
      if (wantRulers) { drawText(out, FW, FH, mx + px - Math.floor(textW(gx, sc) / 2), 3, gx, sc, [30, 30, 30]); for (let t = 0; t < 4; t++) { const p = ((my - 1 - t) * FW + mx + px) * 4; out[p] = out[p + 1] = out[p + 2] = 30; } }
    }
    for (let gy = first(ry); gy < ry + rh; gy += step) {
      const py = Math.round((gy - ry) * zoom);
      if (py >= oh) continue;
      const major = gy % (step * 5) === 0;
      for (let x = 0; x < ow; x++) { const p = ((py + my) * FW + mx + x) * 4; blendPx(out, p, 0, 0, 0, major ? 0.45 : 0.3); if (py + 1 < oh) blendPx(out, p + FW * 4, 255, 255, 255, major ? 0.4 : 0.25); }
      if (wantRulers) { drawText(out, FW, FH, 3, my + py - 5, gy, sc, [30, 30, 30]); for (let t = 0; t < 4; t++) { const p = ((my + py) * FW + mx - 1 - t) * 4; out[p] = out[p + 1] = out[p + 2] = 30; } }
    }
  }
  if (o.guide) { // drawing-guide overlay (grid / isometric / perspective rays)
    const T = require('./tools');
    for (const [x1, y1, x2, y2] of T.guideLines(o.guide, doc.width, doc.height)) {
      let ax = (x1 - rx) * zoom, ay = (y1 - ry) * zoom, bx = (x2 - rx) * zoom, by = (y2 - ry) * zoom, t0 = 0, t1 = 1;
      const dx = bx - ax, dy = by - ay;
      for (const [p, q] of [[-dx, ax], [dx, ow - 1 - ax], [-dy, ay], [dy, oh - 1 - ay]]) { if (p === 0) { if (q < 0) { t0 = 2; break; } } else { const t = q / p; if (p < 0) { if (t > t1) { t0 = 2; break; } if (t > t0) t0 = t; } else { if (t < t0) { t0 = 2; break; } if (t < t1) t1 = t; } } }
      if (t0 > t1) continue;
      const n = Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) * (t1 - t0)) + 1;
      for (let k = 0; k <= n; k++) { const t = t0 + ((t1 - t0) * k) / n, px = Math.round(ax + dx * t), py = Math.round(ay + dy * t); if (px >= 0 && py >= 0 && px < ow && py < oh) blendPx(out, ((py + my) * FW + mx + px) * 4, 0, 200, 255, 0.55); }
    }
  }
  return { rgba: out, width: FW, height: FH, zoom, rect, margin: [mx, my], step, content: [ow, oh] };
}
module.exports = { flatten, renderView, overBg, renderChildren, drawText };
