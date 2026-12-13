'use strict';
// Command implementations. Each handler: (S) => string, where S = {doc, a (Args), dir}.
const fs = require('fs');
const path = require('path');
const { fail, clamp, clipRect, mulberry32, fbm } = require('./util');
const { parseColor, toHex, rgb2hsl, lum } = require('./color');
const { MODES, compositeLayer } = require('./blend');
const B = require('./brushes');
const P = require('./path');
const E = require('./engine');
const T = require('./tools');
const FXB = require('./fxbrush');
const R = require('./raster');
const { flatten, renderView, overBg, renderChildren } = require('./render');
const { encodePNG } = require('./png');
const { loadImage, writeOutput } = require('./image');
const { encodeJPEG } = require('./jpeg');
const { writePSD } = require('./psd');

const hexOf = (c) => toHex({ r: c.r, g: c.g, b: c.b, a: 1 });
const fmt = (n) => (Number.isInteger(n) ? String(n) : String(+n.toFixed(2)));
const rectStr = (r) => (r ? r.map((v) => Math.round(v)).join(',') : 'none');
const isLocked = (l) => l.lock === true || l.lock === 'all';
const isAlphaLock = (l) => l.lock === 'alpha';

// ---------- target (pixel layer or its mask) ----------
function target(S) {
  const { doc, a } = S;
  const l = doc.layer(a.str('layer'));
  if (l.type === 'group') fail(`L${l.id} "${l.name}" is a group; select a pixel layer (layer select <id>)`);
  if (isLocked(l)) fail(`layer L${l.id} is locked (layer set L${l.id} lock=none)`);
  a.raw('sym');
  const mk = a.bool('mask', undefined);
  const maskMode = l.hasMask && (mk === undefined ? !!doc.tool.maskEdit : mk);
  if (mk && !l.hasMask) fail(`layer L${l.id} has no mask (mask add)`);
  const W = doc.width, H = doc.height, sel = doc.selection();
  const flat = (rect) => flatten(doc, rect, {}).data;
  if (!maskMode) {
    const key = 'L' + l.id;
    const data = doc.pixels(l.id);
    const hk = 'H' + l.id; // paint-thickness (height) map used by the bristle / knife tools
    const thick = {
      read: () => { const r = doc.getRes(hk); return r ? r.data : null; },
      write: (rect) => { if (doc.getRes(hk)) doc.touch(hk, rect); else { doc.touch(hk, rect); doc.putRes(hk, new Uint8Array(W * H), W, H); } l.thick = true; return doc.getRes(hk).data; },
    };
    return { l, key, W, H, maskMode, ctx: { W, H, data, sel, alphaLock: isAlphaLock(l), grain: doc.settings.canvas || null, thick, beforeWrite: (r) => doc.touch(key, r), flatten: flat, sampleLayer: (ref) => sampleSource(S, ref, doc), signals: doc.settings.signals || {}, swatches: doc.swatches }, finish() {}, hidden: !l.visible };
  }
  const key = 'M' + l.id, m = doc.maskRes(l.id), tmp = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) { const v = m.data[i]; tmp[i * 4] = tmp[i * 4 + 1] = tmp[i * 4 + 2] = v; tmp[i * 4 + 3] = 255; }
  return {
    l, key, W, H, maskMode, hidden: false,
    ctx: { W, H, data: tmp, sel, alphaLock: false, grain: doc.settings.canvas || null, thick: null, beforeWrite: (r) => doc.touch(key, r), flatten: flat, sampleLayer: (ref) => sampleSource(S, ref, doc), signals: doc.settings.signals || {}, swatches: doc.swatches },
    finish(bbox) { if (!bbox) return; const [x, y, w, h] = bbox; for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) m.data[j * W + i] = tmp[(j * W + i) * 4]; doc.markDirty(key); },
  };
}
const maskColor = (c) => { const g = Math.round(lum(c.r, c.g, c.b)); return { r: g, g, b: g, a: c.a }; };

// ---------- brush / stroke ----------
function brushFrom(S, skip) {
  const { doc, a } = S, t = doc.tool;
  a.brushish = true;
  const name = a.str('brush', t.brush || 'round');
  const ov = name === (t.brush || 'round') ? Object.assign({}, t.overrides || {}) : {};
  for (const k of [...a.kv.keys()]) { if (skip && skip.includes(k)) continue; const rk = B.resolveKey(k); if (rk) { ov[rk] = a.raw(k); } }
  return B.makeBrush(name, ov, MODES, doc.settings.brushes);
}
/** Point transforms of the active symmetry (excluding identity). `flip` = the transform mirrors (reverses polygon winding). */
function symTransforms(sym, W, H) {
  if (!sym || sym.mode === 'off') return [];
  const cx = sym.x == null ? W / 2 : sym.x, cy = sym.y == null ? H / 2 : sym.y, tfs = [];
  if (sym.mode === 'x') tfs.push({ f: (x, y) => [2 * cx - x, y], ang: (g) => 180 - g, flip: true });
  else if (sym.mode === 'y') tfs.push({ f: (x, y) => [x, 2 * cy - y], ang: (g) => -g, flip: true });
  else if (sym.mode === 'xy') tfs.push({ f: (x, y) => [2 * cx - x, y], ang: (g) => 180 - g, flip: true }, { f: (x, y) => [x, 2 * cy - y], ang: (g) => -g, flip: true }, { f: (x, y) => [2 * cx - x, 2 * cy - y], ang: (g) => g + 180, flip: false });
  else if (sym.mode === 'radial') for (let k = 1; k < sym.n; k++) { const th = (k * 2 * Math.PI) / sym.n, c = Math.cos(th), s = Math.sin(th); tfs.push({ f: (x, y) => [cx + (x - cx) * c - (y - cy) * s, cy + (x - cx) * s + (y - cy) * c], ang: (g) => g + (th * 180) / Math.PI, flip: false }); }
  return tfs;
}
function symItems(items, sym, W, H) {
  const tfs = symTransforms(sym, W, H);
  if (!tfs.length) return items;
  const out = items.slice();
  for (const it of items) for (const tf of tfs) {
    const st = it.stroke, verts = [];
    for (let i = 0; i < st.n; i++) { const [x, y] = tf.f(st.xs[i], st.ys[i]); verts.push({ x, y, p: st.hasP ? st.ps[i] : NaN, sp: st.hasSp ? st.sps[i] : undefined }); }
    out.push({ stroke: new P.Stroke(verts, { profile: st.prof, defaultP: st.defaultP }), ang: tf.ang });
  }
  return out;
}
function runStrokes(S, t, b, items, color) {
  const { doc, a } = S;
  let sym = doc.settings.symmetry;
  const so = a.str('sym');
  if (so === 'off' || so === 'none') sym = null;
  items = symItems(items, sym, doc.width, doc.height);
  let c = color, brush = b;
  if (t.maskMode) { c = maskColor(color); if (brush.mode === 'erase') { brush = Object.assign({}, brush, { mode: 'paint' }); c = { r: 0, g: 0, b: 0, a: 1 }; } }
  if (c.a < 1) brush = Object.assign({}, brush, { opacity: brush.opacity * c.a });
  const res = E.paintStrokes(t.ctx, brush, items, c);
  t.finish(res.bbox);
  return res;
}
const smoothSigma = (b) => b.smooth * (6 + b.size * 0.8);
/** Subdivide a polyline to ~1.5px vertices (pressure/speed interpolated) so stabilisation can act on it. */
function densify(v) {
  const out = [v[0]];
  for (let i = 1; i < v.length; i++) {
    const a = v[i - 1], c = v[i], n = Math.min(400, Math.max(1, Math.ceil(Math.hypot(c.x - a.x, c.y - a.y) / 1.5)));
    for (let k = 1; k <= n; k++) { const t = k / n; out.push({ x: a.x + (c.x - a.x) * t, y: a.y + (c.y - a.y) * t, p: Number.isNaN(a.p) || Number.isNaN(c.p) ? NaN : a.p + (c.p - a.p) * t, sp: a.sp === undefined || c.sp === undefined ? undefined : a.sp + (c.sp - a.sp) * t }); }
  }
  return out;
}
function buildItems(S, b, mode) {
  const { a } = S;
  const ptsS = a.raw('pts'), d = a.raw('d'), curve = a.bool('curve', mode === 'stroke'), closed = a.bool('close', false);
  const prof = a.str('pressure', a.str('p'));
  const profile = prof ? P.profile(prof) : b.autop ? P.profile('natural') : null;
  const opts = { profile, defaultP: 1 };
  const items = [];
  if (d) {
    for (const sp of P.parseSvgPath(d)) { P.checkRange(sp.pts); let vv = sp.pts.map((q) => ({ x: q[0], y: q[1], p: NaN })); if (b.smooth > 0) vv = P.smoothVerts(vv, smoothSigma(b)); items.push({ stroke: new P.Stroke(vv, opts) }); }
  } else {
    const src = ptsS !== undefined ? ptsS : a.pos.join(' ');
    if (!src) fail(`${a.name}: give points, e.g. ${a.name} pts="10,10 60,40 120,20"  (x,y[,pressure] ...)`);
    let v = P.parsePoints(src);
    const assistOn = a.bool('assist', true), kind = mode === 'quickshape' ? a.str('kind', 'auto') : undefined;
    if (mode === 'quickshape') {
      const r = T.recognize(v, kind, a.has('close') ? closed : undefined);
      S.qs = r.info; v = r.pts.map((q) => ({ x: q.x, y: q.y, p: NaN }));
    } else {
      if (closed && v.length > 1) v = v.concat([{ x: v[0].x, y: v[0].y, p: v[0].p }]);
      if (assistOn && S.doc.settings.guide) v = T.assistSnap(v, S.doc.settings.guide);
    }
    P.annotateSpeed(v);
    if (curve && v.length >= 3) v = P.catmull(v);
    if (b.smooth > 0) v = P.smoothVerts(curve ? v : densify(v), smoothSigma(b));
    items.push({ stroke: new P.Stroke(v, opts) });
  }
  return items;
}
function strokeCmd(S, mode) {
  const { doc, a } = S;
  const b = brushFrom(S);
  const color = a.color('color', doc.tool.color || '#000000');
  const items = buildItems(S, b, mode);
  const t = target(S);
  a.finish();
  const res = runStrokes(S, t, b, items, color);
  return `${a.name} L${t.l.id}${t.maskMode ? '(mask)' : ''} brush=${b.name} bbox=${rectStr(res.bbox)} dabs=${res.dabs}${S.qs ? ' [' + S.qs + ']' : ''}${t.hidden ? ' WARN: layer hidden' : ''}`;
}
function dotCmd(S) {
  const { doc, a } = S;
  const b = brushFrom(S);
  const color = a.color('color', doc.tool.color || '#000000');
  const xy = a.nums(2, 'x,y');
  const t = target(S);
  a.finish();
  const res = runStrokes(S, t, b, [{ stroke: new P.Stroke([{ x: xy[0], y: xy[1], p: NaN }], { defaultP: 1 }) }], color);
  return `dot L${t.l.id} bbox=${rectStr(res.bbox)}`;
}
function brushCmd(S) {
  const { doc, a } = S, t = doc.tool;
  a.brushish = true;
  const custom = doc.settings.brushes || (doc.settings.brushes = {});
  const sub = (a.pos[0] || '').toLowerCase();
  if (sub === 'list') {
    a.finish();
    const keys = Object.keys(custom);
    return keys.length ? 'saved brushes: ' + keys.map((k) => `${k}(base=${custom[k].base} ${Object.entries(custom[k].params).map(([p, v]) => p + '=' + v).join(' ')})`).join('; ') : 'no saved brushes (create one: brush save NAME [params])';
  }
  if (sub === 'del' || sub === 'delete') {
    const key = B.brushKey(a.pos[1] || ''); a.finish();
    if (!custom[key]) fail(`no saved brush '${a.pos[1] || ''}'`);
    delete custom[key]; if (t.brush === key) { t.brush = 'round'; t.overrides = {}; }
    return `brush '${key}' deleted`;
  }
  const saving = sub === 'save';
  if (saving && !a.pos[1]) fail('usage: brush save NAME [param=value ...]  (saves the current brush + given params as a reusable preset)');
  if (!saving && a.pos[0]) { B.makeBrush(a.pos[0], {}, MODES, custom); t.brush = B.brushKey(a.pos[0]); t.overrides = {}; }
  const ov = t.overrides || (t.overrides = {});
  for (const k of [...a.kv.keys()]) { const rk = B.resolveKey(k); if (rk) { a.raw(k); B.coerce(rk, a.kv.get(k), MODES); ov[rk] = a.kv.get(k); } }
  if (a.has('color')) t.color = hexOf(a.color('color'));
  if (a.has('reset')) { a.raw('reset'); t.overrides = {}; }
  a.finish();
  if (saving) {
    const key = B.brushKey(a.pos[1]);
    if (!/^[a-z0-9]+$/.test(key)) fail('brush name must be letters/digits (e.g. mypaint)');
    if (B.PRESETS[key]) fail(`'${key}' is a built-in brush; choose another name`);
    const cur = t.brush || 'round', ck = custom[cur];
    custom[key] = { base: ck ? ck.base : cur, params: Object.assign({}, ck ? ck.params : {}, t.overrides) };
    t.brush = key; t.overrides = {};
    return `brush saved as '${key}' (base=${custom[key].base}, ${Object.keys(custom[key].params).length} custom params) and selected; use: brush ${key}  or  stroke brush=${key}`;
  }
  const b = B.makeBrush(t.brush || 'round', t.overrides, MODES, custom);
  E.prepare(b, doc.settings.signals, doc.swatches);
  return `brush ${b.name} size=${fmt(b.size)} opacity=${fmt(b.opacity)} flow=${fmt(b.flow)} hardness=${fmt(b.hardness)} mode=${b.mode} color=${t.color || '#000000'}`;
}
function signalCmd(S) {
  const { doc, a } = S, sig = doc.settings.signals || (doc.settings.signals = {});
  const X = require('./expr'), sub = (a.pos[0] || '').toLowerCase();
  if (sub === 'del' || sub === 'delete') { const n = (a.pos[1] || '').toLowerCase(); a.finish(); if (!sig[n]) fail(`no signal '${n}'`); delete sig[n]; return `signal '${n}' deleted`; }
  if (sub === 'list' || (!sub && !a.kv.size)) { a.finish(); const k = Object.keys(sig); return k.length ? 'signals: ' + k.map((n) => `${n}=${sig[n]}`).join('; ') : 'no signals (define: signal wobble="sin(length*0.05)*0.5+0.5"; use inside any ctl.*/shade/cmap expression)'; }
  const reserved = new Set([...Object.keys(X.FN), ...Object.keys(X.CONSTS), ...X.VARS_DAB, ...X.VARS_SHADE]);
  for (const k of [...a.kv.keys()]) {
    const src = a.raw(k);
    if (!/^[a-z][a-z0-9]*$/.test(k)) fail(`signal name '${k}' must be lowercase letters/digits`);
    if (reserved.has(k)) fail(`'${k}' is a built-in name; choose another signal name`);
    X.compile(src, X.VARS_DAB, Object.assign({}, sig, { [k]: src })); // validates names, functions, cycles
    sig[k] = src;
  }
  a.finish();
  return 'signals: ' + Object.keys(sig).map((n) => `${n}=${sig[n]}`).join('; ');
}
function guideCmd(S) {
  const { doc, a } = S, sub = (a.pos[0] || '').toLowerCase(), cur = doc.settings.guide;
  if (!sub || sub === 'info') { a.finish(); return cur ? `guide ${cur.kind}${cur.size ? ' size=' + cur.size : ''}${cur.vps ? ' vp=' + cur.vps.map((v) => v.join(',')).join(' ') : ''} assist=${cur.assist ? 'on' : 'off'}  (view guide=1 shows it)` : 'no guide (guide grid|iso|persp|off)'; }
  if (sub === 'off') { a.finish(); doc.settings.guide = null; return 'guide off'; }
  if (sub === 'assist') { const on = !/^(off|0|no|false)$/i.test(a.pos[1] || 'on'); a.finish(); if (!cur) fail('no guide to assist (guide grid|iso|persp first)'); cur.assist = on; return `assisted drawing ${on ? 'on' : 'off'}`; }
  if (!T.GUIDES.includes(sub)) fail('guide grid [size=64 angle=0] | iso [size=64] | persp vp="x,y [x,y x,y]" | assist on|off | off   (add assist=1 to snap straight-ish strokes to it)');
  const g = { kind: sub, size: a.num('size', 64, 2, 4096), angle: a.num('angle', 0), assist: a.bool('assist', false), rays: Math.round(a.num('rays', 24, 4, 180)) };
  if (sub === 'persp') { const v = a.str('vp'); if (!v) fail('guide persp needs vp="x,y" (1 point), "x,y x,y" (2) or three'); g.vps = v.split(/\s+/).filter(Boolean).map((t) => t.split(',').map(Number)); if (g.vps.some((q) => q.length !== 2 || q.some((n) => !Number.isFinite(n))) || g.vps.length > 3) fail('vp="x,y x,y x,y" (up to 3 vanishing points)'); }
  a.finish(); doc.settings.guide = g;
  return `guide ${g.kind} set${g.assist ? ' (assisted drawing on)' : ''}; guide assist on|off toggles snapping, view guide=1 shows it`;
}
function harmonyCmd(S) {
  const { doc, a } = S, base = a.color('base', a.pos[0] || doc.tool.color || '#c0392b'), scheme = a.str('scheme', a.pos[1] || 'complementary'), n = a.num('n', 5, 2, 12), save = a.str('save');
  a.finish();
  const cols = T.harmony(base, scheme, Math.round(n));
  if (save) { if (!/^[A-Za-z][A-Za-z0-9]*$/.test(save)) fail('save= prefix: letters/digits'); cols.forEach((c, i) => { doc.swatches[save + (i + 1)] = c; }); }
  return `${scheme}: ${cols.join(' ')}${save ? `  saved as @${save}1..@${save}${cols.length}` : ''}`;
}
function histogramCmd(S) {
  const { doc, a } = S, W = doc.width, H = doc.height, sample = a.str('sample', 'all'), bins = Math.round(a.num('bins', 12, 4, 32)), rect = a.list('rect', 4) || [0, 0, W, H];
  a.finish();
  const cr = clipRect(rect, W, H); if (!cr) fail('histogram rect outside canvas');
  const src = sampleSource(S, sample === 'all' ? 'all' : sample, doc), hist = new Array(bins).fill(0), lums = [];
  let n = 0, sr = 0, sg = 0, sb = 0, ss = 0, lo = 0, hi = 0;
  for (let y = cr[1]; y < cr[1] + cr[3]; y++) for (let x = cr[0]; x < cr[0] + cr[2]; x++) {
    const o = (y * W + x) * 4; if (src[o + 3] < 128) continue;
    const l = lum(src[o], src[o + 1], src[o + 2]); hist[Math.min(bins - 1, Math.floor((l / 256) * bins))]++; lums.push(l); n++;
    sr += src[o]; sg += src[o + 1]; sb += src[o + 2]; ss += rgb2hsl(src[o], src[o + 1], src[o + 2])[1]; if (l <= 8) lo++; if (l >= 247) hi++;
  }
  if (!n) return 'histogram: no opaque pixels';
  lums.sort((p, q) => p - q);
  const mx = Math.max(...hist), lines = hist.map((c, i) => `${String(Math.round((i / bins) * 255)).padStart(3)} ${'#'.repeat(Math.round((c / mx) * 30)).padEnd(30)} ${((c / n) * 100).toFixed(1)}%`);
  return `luminance histogram (${n} px)\n${lines.join('\n')}\nmean luma=${(lums.reduce((p, q) => p + q, 0) / n).toFixed(0)} median=${lums[n >> 1].toFixed(0)} shadows<=8: ${((lo / n) * 100).toFixed(1)}% highlights>=247: ${((hi / n) * 100).toFixed(1)}% mean rgb=${Math.round(sr / n)},${Math.round(sg / n)},${Math.round(sb / n)} mean sat=${(ss / n).toFixed(2)}`;
}
function textCmd(S) {
  const { doc, a } = S, str = String(a.pos[0] === undefined ? a.req('text') : a.pos[0]), xy = a.pos.length >= 3 ? [Number(a.pos[1]), Number(a.pos[2])] : [a.num('x', 0), a.num('y', 0)];
  const size = a.num('size', 32, 4, 2000), align = a.str('align', 'left'), color = a.color('color', doc.tool.color || '#000000'), opacity = a.num('opacity', 1, 0, 1), blend = a.str('blend', 'normal'), rot = (a.num('rot', 0) * Math.PI) / 180, spacing = a.num('tracking', 0, -3, 10);
  const t = target(S); a.finish();
  const sc = size / 7, adv = (6 + spacing) * sc, lines = str.split(/\\n|\n/), polys = [];
  const cs = Math.cos(rot), sn = Math.sin(rot);
  lines.forEach((ln, li) => {
    const text = ln.toUpperCase(), tw = text.length * adv - sc, ox = align === 'center' ? -tw / 2 : align === 'right' ? -tw : 0;
    for (let ci = 0; ci < text.length; ci++) {
      const g = T.FONT[text[ci]] || T.FONT['?'];
      for (let r = 0; r < 7; r++) {
        let c0 = 0;
        while (c0 < 5) {
          if (g[r][c0] !== '#') { c0++; continue; }
          let c1 = c0; while (c1 + 1 < 5 && g[r][c1 + 1] === '#') c1++;
          const lx = ox + ci * adv + c0 * sc, ly = li * 9 * sc + r * sc, lw = (c1 - c0 + 1) * sc;
          polys.push([[lx, ly], [lx + lw, ly], [lx + lw, ly + sc], [lx, ly + sc]].map(([px, py]) => [xy[0] + px * cs - py * sn, xy[1] + px * sn + py * cs]));
          c0 = c1 + 1;
        }
      }
    }
  });
  const cov = R.rasterize(polys, t.W, t.H);
  if (!cov) return 'text: outside canvas';
  R.paintCoverage(t.ctx, cov, t.maskMode ? maskColor(color) : color, { opacity, blend });
  t.finish([cov.x, cov.y, cov.w, cov.h]);
  return `text L${t.l.id} "${str.slice(0, 24)}" bbox=${rectStr([cov.x, cov.y, cov.w, cov.h])} (built-in 5x7 pixel font, upper-case)`;
}
function copyCmd(S) {
  const { doc, a } = S, cut = a.name === 'cut' || a.bool('cut', false), name = a.str('name'), l = doc.layer(a.str('layer'));
  if (l.type !== 'pixel') fail('copy: pick a pixel layer'); if (cut && isLocked(l)) fail(`layer L${l.id} is locked`);
  const sel = doc.selection(); a.finish();
  const px = doc.pixels(l.id), W = doc.width, H = doc.height, out = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) { const m = sel ? sel[i] / 255 : 1; out[i * 4] = px[i * 4]; out[i * 4 + 1] = px[i * 4 + 1]; out[i * 4 + 2] = px[i * 4 + 2]; out[i * 4 + 3] = px[i * 4 + 3] * m; }
  if (cut) { doc.touchAll('L' + l.id); for (let i = 0; i < W * H; i++) px[i * 4 + 3] = px[i * 4 + 3] * (1 - (sel ? sel[i] / 255 : 1)); }
  const nl = doc.addLayer({ name: name || `${l.name} ${cut ? 'cut' : 'copy'}`, above: l.id }); doc.pixels(nl.id).set(out);
  return `${cut ? 'cut' : 'copied'} ${sel ? 'selection' : 'layer'} to new layer L${nl.id} "${nl.name}"`;
}
function canvasCmd(S) {
  const { doc, a } = S, flip = a.str('flip', ''), rot = a.num('rotate', 0), r = ((Math.round(rot / 90) * 90) % 360 + 360) % 360;
  a.finish();
  if (!flip && !r) fail('canvas flip=h|v and/or rotate=90|180|270 (all layers, masks, selection; crop/canvassize/resize change the size)');
  const ow = doc.width, oh = doc.height, nw = r === 90 || r === 270 ? oh : ow, nh = r === 90 || r === 270 ? ow : oh;
  const fh = /h/i.test(flip), fv = /v/i.test(flip);
  const mk = (ch) => (src) => {
    const out = new Uint8Array(nw * nh * ch);
    for (let y = 0; y < oh; y++) for (let x = 0; x < ow; x++) {
      let sx = fh ? ow - 1 - x : x, sy = fv ? oh - 1 - y : y, dx, dy;
      if (r === 0) { dx = sx; dy = sy; } else if (r === 90) { dx = oh - 1 - sy; dy = sx; } else if (r === 180) { dx = ow - 1 - sx; dy = oh - 1 - sy; } else { dx = sy; dy = ow - 1 - sx; }
      const so = (y * ow + x) * ch, d = (dy * nw + dx) * ch; for (let c = 0; c < ch; c++) out[d + c] = src[so + c];
    }
    return out;
  };
  remapAll(doc, nw, nh, mk(4), mk(1));
  for (const k of Object.keys(doc.settings.selections || {})) { doc.setRes('Xsel_' + k, null); delete doc.settings.selections[k]; }
  if (doc.settings.guide) doc.settings.guide = null; // guide geometry no longer matches
  return `canvas ${flip ? 'flipped ' + flip + ' ' : ''}${r ? 'rotated ' + r + ' ' : ''}-> ${nw}x${nh}`;
}
function warpCmd(S) {
  const { doc, a } = S, pinsS = a.req('pins'), radius = a.num('radius', 150, 1, 5000), fall = a.num('falloff', 2, 0.5, 8);
  const pins = String(pinsS).split(/\s+/).filter(Boolean).map((t) => t.split(/->|>/).join(',').split(',').map(Number));
  if (!pins.length || pins.some((q) => q.length !== 4 || q.some((v) => !Number.isFinite(v)))) fail('warp pins="x,y>x2,y2 ..." (content at x,y is dragged to x2,y2; radius= falloff=)');
  const t = target(S); a.finish();
  const W = t.W, H = t.H, Pm = R.toPremul(t.ctx.data, W, H), O = new Float32Array(Pm.length), o4 = [0, 0, 0, 0];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let sx = 0, sy = 0, tw = 0; const px = x + 0.5, py = y + 0.5;
    for (const q of pins) { // capsule falloff around the drag path source->target: the neighbourhood moves with the pin
      const vx = q[2] - q[0], vy = q[3] - q[1], l2 = vx * vx + vy * vy, u = l2 ? clamp(((px - q[0]) * vx + (py - q[1]) * vy) / l2, 0, 1) : 0;
      const d = Math.hypot(px - (q[0] + vx * u), py - (q[1] + vy * u));
      if (d < radius) { const w = Math.pow(1 - d / radius, fall); sx += w * vx; sy += w * vy; tw += w; }
    }
    const q0 = (y * W + x) * 4;
    if (!tw) { O[q0] = Pm[q0]; O[q0 + 1] = Pm[q0 + 1]; O[q0 + 2] = Pm[q0 + 2]; O[q0 + 3] = Pm[q0 + 3]; continue; }
    const k = tw > 1 ? 1 / tw : 1; FXB.bil(Pm, W, H, px - sx * k, py - sy * k, o4); O[q0] = o4[0]; O[q0 + 1] = o4[1]; O[q0 + 2] = o4[2]; O[q0 + 3] = o4[3];
  }
  commitRegion(S, t, [0, 0, W, H], R.fromPremul(O, W, H)); t.finish([0, 0, W, H]);
  return `warp L${t.l.id} ${pins.length} pin(s)`;
}
// ---------- generative strokes (Black Ink style: algorithmic mark-making with the current brush) ----------
function generateCmd(S) {
  const { doc, a } = S, W = doc.width, H = doc.height, type = (a.pos[0] || '').toLowerCase();
  const TYPES = ['flow', 'hatch', 'stipple', 'spiral', 'rings'];
  if (!TYPES.includes(type)) fail(`generate ${TYPES.join('|')} [rect=x,y,w,h] [n= ...]; flow: n len scale turns dir | hatch: dir gap cross=1 wobble | stipple: n from=ID|all gamma | spiral: at= r= turns= | rings: at= n= r=`);
  const b = brushFrom(S, ['rect', 'n', 'len', 'scale', 'turns', 'dir', 'gap', 'cross', 'wobble', 'from', 'gamma', 'at', 'r', 'step']);
  const color = a.color('color', doc.tool.color || '#000000'), sel = doc.selection();
  let rect = a.list('rect', 4);
  if (!rect) { const sb = sel ? selBounds(sel, W, H) : null; rect = sb ? sb.slice(0, 4) : [0, 0, W, H]; }
  const [rx, ry, rw, rh] = rect, rng = mulberry32(Math.floor(b.seed * 104729) + 7), rr = (lo, hi) => lo + rng() * (hi - lo);
  const n = Math.round(a.num('n', type === 'stipple' ? 600 : type === 'rings' ? 8 : 250, 1, 30000)), opts = { profile: b.autop ? P.profile('natural') : null, defaultP: 1 };
  const mk = (pts) => ({ stroke: new P.Stroke(pts.map((q) => ({ x: q[0], y: q[1], p: NaN })), opts) });
  const items = [];
  if (type === 'flow') {
    const len = a.num('len', 160, 4, 4000), sc = a.num('scale', 140, 4, 4000), turns = a.num('turns', 1, 0, 8), dir = (a.num('dir', 0) * Math.PI) / 180, step = a.num('step', 4, 1, 50), seed = b.seed;
    for (let i = 0; i < n; i++) {
      let x = rr(rx, rx + rw), y = ry + rng() * rh; const pts = [[x, y]];
      for (let k = 0; k < len / step; k++) { const th = dir + (fbm(x / sc, y / sc, seed, 3) - 0.5) * 2 * Math.PI * turns; x += Math.cos(th) * step; y += Math.sin(th) * step; pts.push([x, y]); }
      items.push(mk(pts));
    }
  } else if (type === 'hatch') {
    const gap = a.num('gap', Math.max(3, b.size * 0.7), 1, 2000), wob = a.num('wobble', 0, 0, 100), cross = a.bool('cross', false), d0 = a.num('dir', 45), cx = rx + rw / 2, cy = ry + rh / 2, diag = Math.hypot(rw, rh);
    for (const dd of cross ? [d0, d0 + 90] : [d0]) {
      const th = (dd * Math.PI) / 180, ux = Math.cos(th), uy = Math.sin(th), nx = -uy, ny = ux;
      for (let t = -diag / 2; t <= diag / 2; t += gap) {
        let x1 = cx + nx * t - ux * diag, y1 = cy + ny * t - uy * diag, x2 = cx + nx * t + ux * diag, y2 = cy + ny * t + uy * diag, t0 = 0, t1 = 1;
        const dx = x2 - x1, dy = y2 - y1;
        for (const [p, q] of [[-dx, x1 - rx], [dx, rx + rw - x1], [-dy, y1 - ry], [dy, ry + rh - y1]]) { if (p === 0) { if (q < 0) { t0 = 2; break; } } else { const r = q / p; if (p < 0) { if (r > t1) { t0 = 2; break; } if (r > t0) t0 = r; } else { if (r < t0) { t0 = 2; break; } if (r < t1) t1 = r; } } }
        if (t0 >= t1) continue;
        const pts = [], seg = wob ? Math.max(3, Math.ceil(((t1 - t0) * Math.hypot(dx, dy)) / 20)) : 1;
        for (let k = 0; k <= seg; k++) { const u = t0 + ((t1 - t0) * k) / seg, w = wob && k > 0 && k < seg ? (rng() - 0.5) * 2 * wob : 0; pts.push([x1 + dx * u + nx * w, y1 + dy * u + ny * w]); }
        items.push(mk(pts));
      }
    }
  } else if (type === 'stipple') {
    const from = a.str('from'), gamma = a.num('gamma', 1, 0.1, 8), src = from ? sampleSource(S, from, doc) : null;
    let tries = 0;
    while (items.length < n && tries++ < n * 60) {
      const x = rr(rx, rx + rw), y = rr(ry, ry + rh);
      if (src) { const o = (Math.min(H - 1, Math.floor(y)) * W + Math.min(W - 1, Math.floor(x))) * 4, dark = (1 - lum(src[o], src[o + 1], src[o + 2]) / 255) * (src[o + 3] / 255); if (rng() > Math.pow(dark, gamma)) continue; }
      items.push({ stroke: new P.Stroke([{ x, y, p: NaN }], { defaultP: 1 }) });
    }
  } else {
    const at = a.list('at', 2) || [rx + rw / 2, ry + rh / 2], rmax = a.num('r', Math.min(rw, rh) / 2, 1, 16000);
    if (type === 'spiral') {
      const turns = a.num('turns', 6, 0.5, 100), pts = [], steps = Math.ceil(turns * 2 * Math.PI * rmax / 3);
      for (let k = 0; k <= Math.min(steps, 20000); k++) { const f = k / Math.min(steps, 20000), th = f * turns * 2 * Math.PI + (a.num('dir', 0) * Math.PI) / 180; pts.push([at[0] + Math.cos(th) * rmax * f, at[1] + Math.sin(th) * rmax * f]); }
      items.push(mk(pts));
    } else for (let i = 1; i <= n; i++) {
      const r = (rmax * i) / n, seg = Math.max(24, Math.ceil((2 * Math.PI * r) / 3)), pts = [];
      for (let k = 0; k <= seg; k++) { const th = (k / seg) * Math.PI * 2; pts.push([at[0] + Math.cos(th) * r, at[1] + Math.sin(th) * r]); }
      items.push(mk(pts));
    }
  }
  const t = target(S);
  a.finish();
  if (!items.length) return `generate ${type}: nothing to draw (check rect / from=)`;
  const res = runStrokes(S, t, b, items, color);
  return `generate ${type} L${t.l.id} strokes=${items.length} brush=${b.name} bbox=${rectStr(res.bbox)} dabs=${res.dabs}`;
}
// ---------- tiling / offset ----------
function tileCmd(S) {
  const { doc, a } = S, t = target(S), W = t.W, H = t.H, sel = t.ctx.sel;
  let from = a.list('from', 4);
  if (!from) { const sb = sel ? selBounds(sel, W, H) : null; from = sb ? sb.slice(0, 4) : [0, 0, W, H]; }
  const to = a.list('to', 4) || [0, 0, W, H], mirror = a.bool('mirror', false), brick = a.num('brick', 0, 0, 1);
  a.finish();
  const fr = clipRect(from.map(Math.round), W, H), tr = clipRect(to.map(Math.round), W, H);
  if (!fr || !tr) fail('tile: from/to outside the canvas');
  const [fx, fy, fw, fh] = fr, [tx0, ty0, tw, th] = tr, src = t.ctx.data, out = new Uint8ClampedArray(tw * th * 4), md = (v, m) => ((v % m) + m) % m;
  for (let y = 0; y < th; y++) {
    const row = Math.floor(y / fh), shift = row & 1 ? Math.round(brick * fw) : 0;
    for (let x = 0; x < tw; x++) {
      const col = Math.floor((x - shift) / fw); let u = md(x - shift, fw), v = md(y, fh);
      if (mirror) { if (col & 1) u = fw - 1 - u; if (row & 1) v = fh - 1 - v; }
      const so = ((fy + v) * W + fx + u) * 4, d = (y * tw + x) * 4; out[d] = src[so]; out[d + 1] = src[so + 1]; out[d + 2] = src[so + 2]; out[d + 3] = src[so + 3];
    }
  }
  commitRegion(S, t, [tx0, ty0, tw, th], out); t.finish([tx0, ty0, tw, th]);
  return `tile L${t.l.id} cell=${fw}x${fh} -> ${tw}x${th}${mirror ? ' mirrored' : ''}${brick ? ' brick=' + brick : ''}`;
}
function offsetCmd(S) {
  const { a } = S, v = a.nums(2, 'dx dy'), wrap = a.bool('wrap', true), t = target(S), W = t.W, H = t.H;
  a.finish();
  const dx = Math.round(v[0]), dy = Math.round(v[1]), src = t.ctx.data, out = new Uint8ClampedArray(W * H * 4), md = (q, m) => ((q % m) + m) % m;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let sx = x - dx, sy = y - dy;
    if (wrap) { sx = md(sx, W); sy = md(sy, H); } else if (sx < 0 || sy < 0 || sx >= W || sy >= H) continue;
    const so = (sy * W + sx) * 4, d = (y * W + x) * 4; out[d] = src[so]; out[d + 1] = src[so + 1]; out[d + 2] = src[so + 2]; out[d + 3] = src[so + 3];
  }
  commitRegion(S, t, [0, 0, W, H], out); t.finish([0, 0, W, H]);
  return `offset L${t.l.id} by ${dx},${dy}${wrap ? ' (wrap)' : ''}`;
}
function colorCmd(S) {
  const { doc, a } = S;
  const c = a.color('color', a.pos[0]);
  a.finish();
  if (!c) return `color ${doc.tool.color || '#000000'}`;
  doc.tool.color = toHex(c);
  return `color ${doc.tool.color}`;
}
function swatchCmd(S) {
  const { doc, a } = S;
  if (a.pos[0] === 'del') { delete doc.swatches[a.pos[1]]; return `swatch removed ${a.pos[1]}`; }
  for (const k of [...a.kv.keys()]) { const v = a.raw(k); parseColor(v, doc.swatches); doc.swatches[k] = v; }
  a.finish();
  return 'swatches: ' + (Object.entries(doc.swatches).map(([k, v]) => `@${k}=${v}`).join(' ') || '(none)');
}
function symCmd(S) {
  const { doc, a } = S, m = (a.pos[0] || 'off').toLowerCase();
  if (!['off', 'x', 'y', 'xy', 'radial'].includes(m)) fail('symmetry off|x|y|xy|radial [n=6] [axis=x,y]');
  const n = Math.round(a.num('n', 6, 2, 64)), ax = a.list('axis', 2);
  a.finish();
  doc.settings.symmetry = m === 'off' ? null : { mode: m, n, x: ax ? ax[0] : null, y: ax ? ax[1] : null };
  return m === 'off' ? 'symmetry off' : `symmetry ${m}${m === 'radial' ? ' n=' + n : ''} axis=${ax ? ax.join(',') : 'canvas centre'}`;
}
// ---------- shapes / fills ----------
function shapeFinish(S, polys, closed) {
  const { doc, a } = S;
  let fill = a.color('fill'), stroke = a.color('stroke');
  const sw = a.num('sw', a.num('width', 2, 0.3, 500), 0.3, 500), opacity = a.num('opacity', 1, 0, 1), blend = a.str('blend', 'normal'), rule = a.str('rule', 'nonzero'), erase = a.bool('erase', false);
  const grad = a.has('gradient') ? a.str('gradient') : undefined;
  if (blend !== 'normal' && !MODES.includes(blend)) fail(`bad blend '${blend}'`);
  const gtype = a.str('gtype', 'linear'), gfrom = a.list('gfrom', 2), gto = a.list('gto', 2);
  if (!fill && !stroke && !grad) fill = a.color('color', doc.tool.color || '#000000');
  const symOpt = a.str('sym', ''), symDef = symOpt === 'off' || symOpt === 'none' ? null : doc.settings.symmetry;
  const t = target(S);
  a.finish();
  const tfs = symTransforms(symDef, t.W, t.H);
  let n = 0;
  if (fill || grad) {
    // the original plus one mirrored/rotated copy per symmetry transform; mirrored copies keep the winding (points reversed)
    // and a gradient keeps its anchors (mapped through the same transform), so both halves are exact mirror images.
    const copies = [{ f: (x, y) => [x, y], flip: false }].concat(tfs);
    let gf = null, gt = null;
    if (grad) { const o = R.rasterize(polys.map((p) => p.pts), t.W, t.H, rule); gf = gfrom || (o ? [o.x, o.y] : [0, 0]); gt = gto || (o ? [o.x + o.w, o.y + o.h] : [t.W, t.H]); }
    for (const c of copies) {
      const cp = polys.map((p) => { const q = p.pts.map(([x, y]) => c.f(x, y)); return c.flip ? q.reverse() : q; });
      const cov = R.rasterize(cp, t.W, t.H, rule);
      if (!cov) continue;
      let paint = fill && t.maskMode ? maskColor(fill) : fill;
      if (grad) paint = R.makeGradient({ stops: grad, type: gtype, from: c.f(gf[0], gf[1]), to: c.f(gt[0], gt[1]) }, doc.swatches);
      R.paintCoverage(t.ctx, cov, paint, { opacity, blend, erase }); t.finish([cov.x, cov.y, cov.w, cov.h]); n++;
    }
  }
  if (stroke) {
    const b = B.makeBrush('pen', { size: sw, hardness: 1, spacing: 0.05, opacity }, MODES);
    const items = symItems(polys.map((p) => ({ stroke: new P.Stroke(closed ? p.pts.concat([p.pts[0]]).map((q) => ({ x: q[0], y: q[1], p: NaN })) : p.pts.map((q) => ({ x: q[0], y: q[1], p: NaN })), { defaultP: 1 }) })), symDef, t.W, t.H);
    const res = E.paintStrokes(t.ctx, Object.assign(b, { blend, mode: erase ? 'erase' : 'paint' }), items, t.maskMode ? maskColor(stroke) : stroke);
    t.finish(res.bbox); n++;
  }
  return `${a.name} L${t.l.id} ok${tfs.length ? ' (symmetry)' : ''}`;
}
function rectCmd(S) {
  const { a } = S;
  let v = a.pos.length ? a.nums(4, 'x y w h') : [a.num('x', 0), a.num('y', 0), a.num('w', 0), a.num('h', 0)];
  const r = a.num('r', 0, 0, 5000), rot = (a.num('rot', 0) * Math.PI) / 180;
  if (!(v[2] > 0 && v[3] > 0)) fail('rect needs w>0 h>0 (rect x y w h)');
  let pts = R.rectPoly(v[0], v[1], v[2], v[3], r);
  if (rot) { const cx = v[0] + v[2] / 2, cy = v[1] + v[3] / 2, c = Math.cos(rot), s = Math.sin(rot); pts = pts.map(([x, y]) => [cx + (x - cx) * c - (y - cy) * s, cy + (x - cx) * s + (y - cy) * c]); }
  return shapeFinish(S, [{ pts }], true);
}
function ellipseCmd(S) {
  const { a } = S;
  const v = a.pos.length ? a.nums(3, 'cx cy rx [ry]') : [a.num('cx', 0), a.num('cy', 0), a.num('rx', a.num('r', 0)), a.num('ry', undefined)];
  const rx = v[2], ry = v[3] == null || Number.isNaN(v[3]) ? rx : v[3];
  if (!(rx > 0 && ry > 0)) fail('ellipse cx cy rx [ry]');
  return shapeFinish(S, [{ pts: R.ellipsePoly(v[0], v[1], rx, ry, (a.num('rot', 0) * Math.PI) / 180) }], true);
}
function polygonCmd(S) {
  const { a } = S;
  const pts = P.parsePoints(a.raw('pts') !== undefined ? a.raw('pts') : a.pos.join(' ')).map((p) => [p.x, p.y]);
  if (pts.length < 3) fail('polygon needs >=3 points');
  return shapeFinish(S, [{ pts }], true);
}
function starCmd(S) {
  const { a } = S, v = a.nums(3, 'cx cy r');
  const n = Math.round(a.num('n', 5, 3, 64)), inner = a.num('inner', 0.5, 0.05, 1), rot = ((a.num('rot', -90)) * Math.PI) / 180;
  return shapeFinish(S, [{ pts: R.regularPoly(v[0], v[1], v[2], n, rot, inner >= 1 ? 0 : inner) }], true);
}
function shapeCmdD(S) {
  const { a } = S, d = a.req('d');
  const subs = P.parseSvgPath(d);
  const closed = subs.every((s) => s.closed);
  return shapeFinish(S, subs.map((s) => ({ pts: s.pts })), closed);
}
function sampleSource(S, ref, doc) {
  const W = doc.width, H = doc.height;
  if (ref === 'ref') { const rl = doc.layers.find((l) => l.ref); return rl ? sampleSource(S, String(rl.id), doc) : doc.pixels(doc.layer().id); }
  if (!ref || ref === 'layer') return doc.pixels(doc.layer().id);
  if (ref === 'all') return flatten(doc, [0, 0, W, H], {}).data;
  const l = doc.layer(ref);
  if (l.type === 'group') return renderChildren(doc, l.id, [0, 0, W, H], {});
  return doc.pixels(l.id);
}
function regionCov(S, t) {
  const sel = t.ctx.sel, W = t.W, H = t.H;
  let x0 = 0, y0 = 0, x1 = W, y1 = H;
  if (sel) { x0 = W; y0 = H; x1 = 0; y1 = 0; for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (sel[y * W + x]) { if (x < x0) x0 = x; if (x >= x1) x1 = x + 1; if (y < y0) y0 = y; if (y >= y1) y1 = y + 1; } if (x1 <= x0) return null; }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0, data: new Uint8Array((x1 - x0) * (y1 - y0)).fill(255) };
}
/** ColorDrop leak guard: close outline gaps up to ~2*gap px by eroding the flood region, keeping the seed's component, re-growing. */
function closeGaps(cov, W, H, at, gap) {
  const er = R.morphCoverage(cov, W, H, -gap, 0), sx = Math.floor(at[0]), sy = Math.floor(at[1]);
  const ex = sx - er.x, ey = sy - er.y;
  if (ex < 0 || ey < 0 || ex >= er.w || ey >= er.h || er.data[ey * er.w + ex] < 128) return cov;
  const rgba = new Uint8Array(W * H * 4);
  for (let j = 0; j < er.h; j++) for (let i = 0; i < er.w; i++) if (er.data[j * er.w + i] >= 128) { const o = ((er.y + j) * W + er.x + i) * 4; rgba[o] = rgba[o + 1] = rgba[o + 2] = rgba[o + 3] = 255; }
  const comp = R.floodFill(rgba, W, H, sx, sy, 10, true, null);
  if (!comp) return cov;
  const g = R.morphCoverage(comp, W, H, gap, 0);
  for (let j = 0; j < g.h; j++) for (let i = 0; i < g.w; i++) {
    const cx = g.x + i - cov.x, cy = g.y + j - cov.y, inside = cx >= 0 && cy >= 0 && cx < cov.w && cy < cov.h;
    g.data[j * g.w + i] = inside ? Math.min(g.data[j * g.w + i], cov.data[cy * cov.w + cx]) : 0;
  }
  return g;
}
function fillCmd(S) {
  const { doc, a } = S;
  const color = a.color('color', doc.tool.color || '#000000');
  const opacity = a.num('opacity', 1, 0, 1), blend = a.str('blend', 'normal');
  const tol = a.num('tol', 10, 0, 100), contig = a.bool('contig', true), grow = a.num('grow', 1, -50, 50), feather = a.num('feather', 0, 0, 50), aa = a.bool('aa', true), sample = a.str('sample', refDefault(doc)), gap = a.num('gap', 0, 0, 40);
  const at = a.has('at') ? a.list('at', 2) : a.pos.length ? a.nums(2, 'x,y') : null;
  const t = target(S);
  a.finish();
  const paint = t.maskMode ? maskColor(color) : color;
  let cov;
  if (at) {
    const src = t.maskMode ? t.ctx.data : sampleSource(S, sample, doc);
    cov = R.floodFill(src, t.W, t.H, at[0], at[1], tol, contig, null);
    if (!cov) return 'fill: nothing matched';
    if (gap > 0) cov = closeGaps(cov, t.W, t.H, at, gap);
    if (grow || feather) cov = R.morphCoverage(cov, t.W, t.H, grow, feather);
    if (aa && !feather) { const f = R.boxBlurCh(Float32Array.from(cov.data), cov.w, cov.h, 1, 1, 1); cov = { ...cov, data: Uint8Array.from(f, (v) => Math.min(255, Math.round(v * (cov.data.length ? 1.0 : 1)))) }; }
  } else cov = regionCov(S, t);
  if (!cov) return 'fill: empty selection';
  R.paintCoverage(t.ctx, cov, paint, { opacity, blend });
  t.finish([cov.x, cov.y, cov.w, cov.h]);
  return `fill L${t.l.id} ${at ? 'at ' + at.join(',') : 'region'} bbox=${rectStr([cov.x, cov.y, cov.w, cov.h])}`;
}
function clearCmd(S) {
  const { a } = S;
  const t = target(S);
  a.finish();
  const cov = regionCov(S, t);
  if (!cov) return 'clear: empty selection';
  if (t.maskMode) R.paintCoverage(t.ctx, cov, { r: 0, g: 0, b: 0, a: 1 }, {}); else R.paintCoverage(t.ctx, cov, { r: 0, g: 0, b: 0, a: 1 }, { erase: true });
  t.finish([cov.x, cov.y, cov.w, cov.h]);
  return `clear L${t.l.id}`;
}
function gradientCmd(S) {
  const { doc, a } = S;
  const type = a.str('type', 'linear'), from = a.list('from', 2), to = a.list('to', 2), stops = a.req('stops');
  if (!['linear', 'radial', 'angle', 'reflected', 'diamond'].includes(type)) fail('gradient type: linear|radial|angle|reflected|diamond');
  if (!from || !to) fail('gradient needs from=x,y to=x,y');
  const g = R.makeGradient({ stops, type, from, to, repeat: a.bool('repeat', false), dither: a.bool('dither', true), space: a.str('space', 'srgb'), smooth: a.bool('smooth', false) }, doc.swatches);
  const opacity = a.num('opacity', 1, 0, 1), blend = a.str('blend', 'normal');
  const t = target(S);
  a.finish();
  const cov = regionCov(S, t);
  if (!cov) return 'gradient: empty selection';
  R.paintCoverage(t.ctx, cov, g, { opacity, blend });
  t.finish([cov.x, cov.y, cov.w, cov.h]);
  return `gradient ${type} L${t.l.id}`;
}
// ---------- selection ----------
function selBounds(sel, W, H) {
  let x0 = W, y0 = H, x1 = -1, y1 = -1, n = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (sel[y * W + x] > 0) { n++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  return x1 < 0 ? null : [x0, y0, x1 - x0 + 1, y1 - y0 + 1, n];
}
function setSel(S, cov, mode, feather) {
  const { doc } = S, W = doc.width, H = doc.height;
  if (cov && feather > 0) cov = R.morphCoverage(cov, W, H, 0, feather);
  const full = new Uint8Array(W * H);
  if (cov) for (let j = 0; j < cov.h; j++) for (let i = 0; i < cov.w; i++) full[(cov.y + j) * W + cov.x + i] = cov.data[j * cov.w + i];
  const old = doc.selection();
  let res = full;
  if (old && mode !== 'replace') {
    res = new Uint8Array(W * H);
    for (let i = 0; i < res.length; i++) res[i] = mode === 'add' ? Math.max(old[i], full[i]) : mode === 'sub' ? Math.round((old[i] * (255 - full[i])) / 255) : Math.round((old[i] * full[i]) / 255);
  } else if (!old && mode === 'sub') { res = new Uint8Array(W * H); for (let i = 0; i < res.length; i++) res[i] = 255 - full[i]; }
  doc.setRes('S', res);
  const b = selBounds(res, W, H);
  return b ? `selection bbox=${b.slice(0, 4).join(',')} px=${b[4]}` : 'selection empty';
}
function selectCmd(S) {
  const { doc, a } = S, W = doc.width, H = doc.height;
  const sub = (a.pos[0] || '').toLowerCase();
  const mode = a.str('mode', 'replace'), feather = a.num('feather', 0, 0, 100);
  if (!['replace', 'add', 'sub', 'intersect'].includes(mode)) fail('mode=replace|add|sub|intersect');
  const rest = a.pos.slice(1).join(' ').split(/[,\s]+/).filter(Boolean).map(Number);
  const need = (n, u) => { if (rest.length < n || rest.some(Number.isNaN)) fail(`select ${sub} ${u}`); };
  const sel = doc.selection();
  switch (sub) {
    case 'none': case 'off': a.finish(); doc.setRes('S', null); return 'selection cleared';
    case 'all': { a.finish(); doc.setRes('S', new Uint8Array(W * H).fill(255)); return 'selected all'; }
    case 'save': case 'load': case 'delsaved': case 'saved': {
      const nm = String(a.pos[1] || '').toLowerCase().replace(/[^a-z0-9]/g, ''), saved = doc.settings.selections || (doc.settings.selections = {}); a.finish();
      if (sub === 'saved') return Object.keys(saved).length ? 'saved selections: ' + Object.keys(saved).join(' ') : 'no saved selections (select save NAME)';
      if (!nm) fail(`select ${sub} NAME`);
      if (sub === 'save') { if (!sel) fail('no selection to save'); doc.setRes('Xsel_' + nm, Uint8Array.from(sel)); saved[nm] = 1; return `selection saved as '${nm}'`; }
      if (sub === 'delsaved') { if (!saved[nm]) fail(`no saved selection '${nm}'`); doc.setRes('Xsel_' + nm, null); delete saved[nm]; return `saved selection '${nm}' deleted`; }
      const r = saved[nm] ? doc.getRes('Xsel_' + nm) : null;
      if (!r) fail(`no saved selection '${nm}' (select saved)`);
      if (r.data.length !== W * H) fail('saved selection was made at another canvas size');
      return setSel(S, { x: 0, y: 0, w: W, h: H, data: Uint8Array.from(r.data) }, mode, feather);
    }
    case 'invert': { a.finish(); const old = sel || new Uint8Array(W * H); const n = new Uint8Array(W * H); for (let i = 0; i < n.length; i++) n[i] = 255 - old[i]; doc.setRes('S', n); return 'selection inverted'; }
    case 'rect': { need(4, 'x y w h'); a.finish(); return setSel(S, R.rasterize([R.rectPoly(rest[0], rest[1], rest[2], rest[3], a.num('r', 0))], W, H), mode, feather); }
    case 'ellipse': { need(3, 'cx cy rx [ry]'); a.finish(); return setSel(S, R.rasterize([R.ellipsePoly(rest[0], rest[1], rest[2], rest[3] || rest[2], 0)], W, H), mode, feather); }
    case 'poly': { const pts = P.parsePoints(a.pos.slice(1).join(' ') || a.req('pts')).map((p) => [p.x, p.y]); a.raw('pts'); a.finish(); return setSel(S, R.rasterize([pts], W, H), mode, feather); }
    case 'path': { const subs = P.parseSvgPath(a.req('d')); a.finish(); return setSel(S, R.rasterize(subs.map((s) => s.pts), W, H), mode, feather); }
    case 'color': {
      need(2, 'x,y'); const tol = a.num('tol', 12, 0, 100), contig = a.bool('contig', true), sample = a.str('sample', refDefault(doc)); a.finish();
      const cov = R.floodFill(sampleSource(S, sample, doc), W, H, rest[0], rest[1], tol, contig, null);
      return cov ? setSel(S, cov, mode, feather) : 'nothing matched';
    }
    case 'alpha': case 'layer': {
      const l = doc.layer(a.pos[1] || a.str('layer')); a.finish();
      if (l.type === 'group') fail('select alpha: pick a pixel layer');
      const px = doc.pixels(l.id), data = new Uint8Array(W * H); for (let i = 0; i < data.length; i++) data[i] = px[i * 4 + 3];
      return setSel(S, { x: 0, y: 0, w: W, h: H, data }, mode, feather);
    }
    case 'grow': case 'shrink': {
      const n = Number(a.pos[1] || a.num('n', 2)); a.finish();
      if (!sel) fail('no selection'); const b = selBounds(sel, W, H); if (!b) fail('selection empty');
      const cov = { x: b[0], y: b[1], w: b[2], h: b[3], data: new Uint8Array(b[2] * b[3]) };
      for (let j = 0; j < b[3]; j++) for (let i = 0; i < b[2]; i++) cov.data[j * b[2] + i] = sel[(b[1] + j) * W + b[0] + i];
      return setSel(S, R.morphCoverage(cov, W, H, sub === 'grow' ? n : -n, 0), 'replace', 0);
    }
    case 'feather': {
      const n = Number(a.pos[1] || a.num('n', 4)); a.finish();
      if (!sel) fail('no selection'); return setSel(S, R.morphCoverage({ x: 0, y: 0, w: W, h: H, data: sel }, W, H, 0, n), 'replace', 0);
    }
    default: return fail('select all|none|invert|rect|ellipse|poly|path|color|alpha|grow|shrink|feather  (see: help selection)');
  }
}
// ---------- filters / transform ----------
function commitRegion(S, t, rect, out) {
  const { W, ctx } = t, [x0, y0, rw, rh] = rect, dc = new Uint8ClampedArray(ctx.data.buffer, ctx.data.byteOffset, ctx.data.length), sel = ctx.sel;
  ctx.beforeWrite(rect);
  for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) {
    const gi = (y0 + y) * W + x0 + x, o = gi * 4, q = (y * rw + x) * 4, m = sel ? sel[gi] / 255 : 1;
    if (m <= 0) continue;
    if (ctx.alphaLock) { const a0 = dc[o + 3]; if (!a0) continue; dc[o] += (out[q] - dc[o]) * m; dc[o + 1] += (out[q + 1] - dc[o + 1]) * m; dc[o + 2] += (out[q + 2] - dc[o + 2]) * m; continue; }
    if (m >= 1) { dc[o] = out[q]; dc[o + 1] = out[q + 1]; dc[o + 2] = out[q + 2]; dc[o + 3] = out[q + 3]; continue; }
    const a0 = dc[o + 3] / 255, a1 = out[q + 3] / 255, af = a0 + (a1 - a0) * m;
    if (af <= 0) { dc[o + 3] = 0; continue; }
    dc[o] = (dc[o] * a0 + (out[q] * a1 - dc[o] * a0) * m) / af; dc[o + 1] = (dc[o + 1] * a0 + (out[q + 1] * a1 - dc[o + 1] * a0) * m) / af; dc[o + 2] = (dc[o + 2] * a0 + (out[q + 2] * a1 - dc[o + 2] * a0) * m) / af; dc[o + 3] = af * 255;
  }
}
function filterCmd(S) {
  const { doc, a } = S, name = (a.pos[0] || '').toLowerCase();
  if (!name) fail(`filter <name> ...; filters: ${R.FILTERS.join(' ')}`);
  if (!R.FILTERS.includes(name)) fail(`unknown filter '${name}'; filters: ${R.FILTERS.join(' ')}`);
  const t = target(S);
  const sel = t.ctx.sel;
  let rect = [0, 0, t.W, t.H];
  if (sel) { const b = selBounds(sel, t.W, t.H); if (!b) fail('selection empty'); const m = a.num('margin', 0); rect = clipRect([b[0] - m, b[1] - m, b[2] + 2 * m, b[3] + 2 * m], t.W, t.H); }
  const pad = ['blur', 'sharpen', 'glow', 'motion', 'kuwahara', 'bloom'].includes(name) ? Math.ceil(a.num('radius', a.num('dist', 24)) * 1.5) : 0;
  const prect = clipRect([rect[0] - pad, rect[1] - pad, rect[2] + 2 * pad, rect[3] + 2 * pad], t.W, t.H);
  const [px, py, pw, ph] = prect, src = new Uint8Array(pw * ph * 4);
  for (let y = 0; y < ph; y++) src.set(t.ctx.data.subarray(((py + y) * t.W + px) * 4, ((py + y) * t.W + px + pw) * 4), y * pw * 4);
  a.origin = [px, py]; a.canvas = [t.W, t.H];
  const out = R.runFilter(name, src, pw, ph, a, doc.swatches);
  a.finish();
  const outR = new Uint8ClampedArray(rect[2] * rect[3] * 4);
  for (let y = 0; y < rect[3]; y++) outR.set(out.subarray(((rect[1] - py + y) * pw + (rect[0] - px)) * 4, ((rect[1] - py + y) * pw + (rect[0] - px) * 1 + rect[2]) * 4), y * rect[2] * 4);
  commitRegion(S, t, rect, outR);
  t.finish(rect);
  return `filter ${name} L${t.l.id} region=${rectStr(rect)}`;
}
function transformCmd(S, preset) {
  const { doc, a } = S;
  let mv = a.list('move', 2) || [0, 0], rot = a.num('rotate', 0), sc = a.list('scale'), flip = a.str('flip', ''), skew = a.list('skew') || [0, 0];
  const quadS = a.str('quad'), fromR = a.list('from', 4);
  if (preset === 'move') { const v = a.nums(2, 'dx dy'); mv = [v[0], v[1]]; }
  if (preset === 'rotate') rot = a.pos.length ? Number(a.pos[0]) : rot;
  if (preset === 'scale') sc = a.pos.length ? a.pos.join(',').split(',').map(Number) : sc;
  if (preset === 'flip') flip = a.pos[0] || flip;
  const t = target(S), W = t.W, H = t.H, sel = t.ctx.sel;
  let pivot = a.list('pivot', 2);
  if (!pivot) { if (sel) { const b = selBounds(sel, W, H); pivot = b ? [b[0] + b[2] / 2, b[1] + b[3] / 2] : [W / 2, H / 2]; } else pivot = [W / 2, H / 2]; }
  a.finish();
  let sx = sc ? sc[0] : 1, sy = sc ? (sc.length > 1 ? sc[1] : sc[0]) : 1;
  if (/h/.test(flip)) sx = -sx; if (/v/.test(flip)) sy = -sy;
  const th = (rot * Math.PI) / 180, c = Math.cos(th), s = Math.sin(th);
  let L = [c * sx, s * sx, -s * sy, c * sy]; // a b c d  (rotate . scale)
  if (skew[0] || skew[1]) { const kx = Math.tan((skew[0] * Math.PI) / 180), ky = Math.tan(((skew.length > 1 ? skew[1] : 0) * Math.PI) / 180); if (!Number.isFinite(kx) || !Number.isFinite(ky) || Math.abs(kx) > 1e3 || Math.abs(ky) > 1e3) fail('skew angle too close to 90 degrees'); L = [L[0] + L[2] * ky, L[1] + L[3] * ky, L[0] * kx + L[2], L[1] * kx + L[3]]; } // ... . shear[[1,kx],[ky,1]]
  const e = pivot[0] + mv[0] - (L[0] * pivot[0] + L[2] * pivot[1]), f = pivot[1] + mv[1] - (L[1] * pivot[0] + L[3] * pivot[1]);
  const src = t.ctx.data;
  let part = src, rest = null;
  if (sel) {
    part = new Uint8ClampedArray(src.length); rest = new Uint8ClampedArray(src.length);
    for (let i = 0; i < W * H; i++) { const m = sel[i] / 255; for (let k = 0; k < 3; k++) { part[i * 4 + k] = src[i * 4 + k]; rest[i * 4 + k] = src[i * 4 + k]; } part[i * 4 + 3] = src[i * 4 + 3] * m; rest[i * 4 + 3] = src[i * 4 + 3] * (1 - m); }
  }
  let res;
  if (quadS) {
    const q = R.splitTokens(quadS).join(' ').split(/[\s;|]+/).filter(Boolean).map((t) => t.split(',').map(Number));
    if (q.length !== 4 || q.some((p) => p.length !== 2 || p.some((v) => !Number.isFinite(v)))) fail('transform quad="x,y x,y x,y x,y" needs 4 corner points: top-left top-right bottom-right bottom-left');
    let rect = fromR;
    if (!rect) { const b = sel ? selBounds(sel, W, H) : null; rect = b || [0, 0, W, H]; }
    if (!(rect[2] > 0 && rect[3] > 0)) fail('transform from=x,y,w,h needs positive size');
    res = R.warpQuad(part, W, H, rect, q);
  } else res = R.affine(part, W, H, [L[0], L[1], L[2], L[3], e, f]);
  if (rest) { compositeLayer(rest, [0, 0, W, H], res, W, 0, 0, {}); res = rest; }
  const dc = new Uint8ClampedArray(src.buffer, src.byteOffset, src.length);
  t.ctx.beforeWrite([0, 0, W, H]);
  dc.set(res);
  t.finish([0, 0, W, H]);
  return `${a.name} L${t.l.id} ok`;
}
// ---------- layers ----------
function parseLayerList(doc, s) { return String(s).split(/[,\s]+/).filter(Boolean).map((r) => doc.layer(r)); }
function setLayerProps(doc, l, a) {
  const o = a.num('opacity', undefined, 0, 1);
  if (o !== undefined) l.opacity = o;
  const bl = a.str('blend');
  if (bl !== undefined) { if (!MODES.includes(bl)) fail(`blend '${bl}' invalid; use ${MODES.join('|')}`); l.blend = bl; }
  const v = a.bool('visible', undefined); if (v !== undefined) l.visible = v;
  const c = a.bool('clip', undefined); if (c !== undefined) l.clip = c;
  const lk = a.str('lock'); if (lk !== undefined) l.lock = /^(none|off|false|0)$/i.test(lk) ? false : /^alpha$/i.test(lk) ? 'alpha' : 'all';
  const nm = a.str('name'); if (nm !== undefined) l.name = nm;
  const col = a.bool('collapsed', undefined); if (col !== undefined) l.collapsed = col;
  const rf = a.bool('ref', undefined); if (rf !== undefined) { if (rf) for (const x of doc.layers) x.ref = false; l.ref = rf; } // Procreate 'Reference': fill/select sample this layer
}
const refDefault = (doc) => (doc.layers.some((l) => l.ref) ? 'ref' : 'layer');
function siblings(doc, l) { return doc.layers.filter((x) => x.parent === l.parent); }
function layerCmd(S) {
  const { doc, a } = S, W = doc.width, H = doc.height, sub = (a.pos[0] || 'list').toLowerCase();
  const ref = a.pos[1];
  switch (sub) {
    case 'list': a.finish(); return infoText(doc);
    case 'new': case 'add': {
      const name = a.str('name', a.pos[1]), blend = a.str('blend', 'normal'), parent = a.str('into'), above = a.str('above'), below = a.str('below');
      const o = { name, blend, opacity: a.num('opacity', 1, 0, 1), clip: a.bool('clip', false), visible: a.bool('visible', true), type: a.bool('group', false) ? 'group' : 'pixel' };
      if (!MODES.includes(blend)) fail(`blend '${blend}' invalid`);
      if (parent) o.parent = doc.layer(parent).id; if (above) o.above = doc.layer(above).id; if (below) o.below = doc.layer(below).id;
      const fillC = a.color('fill'); a.finish();
      const l = doc.addLayer(o);
      if (fillC && l.type === 'pixel') { const d = doc.pixels(l.id); for (let i = 0; i < W * H; i++) { d[i * 4] = fillC.r; d[i * 4 + 1] = fillC.g; d[i * 4 + 2] = fillC.b; d[i * 4 + 3] = fillC.a * 255; } }
      return `layer L${l.id} "${l.name}" created (active)`;
    }
    case 'group': {
      const ls = parseLayerList(doc, a.str('ids', a.pos.slice(1).join(' '))), name = a.str('name', 'Group'); a.finish();
      if (!ls.length) fail('layer group <ids...> [name=]');
      const top = ls.reduce((p, q) => (doc.layers.indexOf(q) > doc.layers.indexOf(p) ? q : p));
      const g = doc.addLayer({ type: 'group', name, above: top.id });
      doc.layers.splice(doc.layers.indexOf(g), 1);
      doc.layers.splice(doc.layers.indexOf(top) + 1, 0, g);
      g.parent = top.parent;
      for (const l of ls) l.parent = g.id;
      doc.activeId = g.id;
      return `group L${g.id} "${name}" of ${ls.map((l) => 'L' + l.id).join(',')}`;
    }
    case 'ungroup': {
      const g = doc.layer(ref); a.finish();
      if (g.type !== 'group') fail('not a group');
      for (const c of doc.children(g.id)) c.parent = g.parent;
      doc.layers.splice(doc.layers.indexOf(g), 1); doc.activeId = doc.layers.length ? doc.layers[doc.layers.length - 1].id : null;
      return `ungrouped ${g.name}`;
    }
    case 'select': { const l = doc.layer(ref); a.finish(); doc.activeId = l.id; return `active L${l.id} "${l.name}"`; }
    case 'del': case 'delete': case 'remove': { const l = doc.layer(ref); a.finish(); doc.removeLayer(l); return `deleted L${l.id} "${l.name}"`; }
    case 'rename': { const l = doc.layer(ref); l.name = a.pos.slice(2).join(' ') || a.req('name'); a.finish(); return `L${l.id} renamed "${l.name}"`; }
    case 'set': {
      const l = doc.layer(ref); setLayerProps(doc, l, a); a.finish();
      return `L${l.id} "${l.name}" blend=${l.blend} opacity=${fmt(l.opacity)} visible=${l.visible} clip=${l.clip} lock=${l.lock || 'none'}`;
    }
    case 'show': case 'hide': { const ls = parseLayerList(doc, a.pos.slice(1).join(' ') || String(doc.activeId)); a.finish(); for (const l of ls) l.visible = sub === 'show'; return `${sub} ${ls.map((l) => 'L' + l.id).join(',')}`; }
    case 'dup': case 'duplicate': {
      const l = doc.layer(ref), nm = a.str('name', l.name + ' copy'); a.finish();
      if (l.type === 'group') fail('duplicate group: not supported; group copies manually');
      const n = doc.addLayer({ name: nm, above: l.id, opacity: l.opacity, blend: l.blend, clip: l.clip, visible: l.visible });
      doc.pixels(n.id).set(doc.pixels(l.id));
      if (l.thick) { n.thick = true; const hr = doc.getRes('H' + l.id); if (hr) doc.putRes('H' + n.id, hr.data.slice(), hr.w, hr.h); }
      if (l.hasMask) { n.hasMask = true; n.maskOn = l.maskOn; doc.putRes('M' + n.id, doc.maskRes(l.id).data.slice()); }
      return `duplicated to L${n.id}`;
    }
    case 'move': {
      const l = doc.layer(ref), dir = a.pos[2], into = a.str('into'), above = a.str('above'), below = a.str('below'); a.finish();
      if (into) { const g = doc.layer(into); if (g.type !== 'group') fail('into= must be a group'); l.parent = g.id; return `L${l.id} moved into ${g.name}`; }
      const sibs = siblings(doc, l), pos = sibs.indexOf(l);
      let order = sibs.slice(); order.splice(pos, 1);
      let np = pos;
      if (above || below) { const r = doc.layer(above || below); if (r.parent !== l.parent) l.parent = r.parent; const o2 = siblings(doc, r).filter((x) => x !== l); np = o2.indexOf(r) + (above ? 1 : 0); order = o2; }
      else if (dir === 'up') np = Math.min(sibs.length - 1, pos + 1); else if (dir === 'down') np = Math.max(0, pos - 1); else if (dir === 'top') np = sibs.length - 1; else if (dir === 'bottom') np = 0; else fail('layer move <id> up|down|top|bottom|into=G|above=ID|below=ID');
      order.splice(np, 0, l);
      const idxs = doc.layers.map((x, i) => (x.parent === l.parent ? i : -1)).filter((i) => i >= 0);
      const arr = doc.layers.slice(); idxs.forEach((ix, k) => { arr[ix] = order[k]; }); doc.layers = arr;
      return `L${l.id} now at position ${np + 1}/${order.length}`;
    }
    case 'clear': { const l = doc.layer(ref); a.finish(); if (l.type !== 'pixel') fail('not a pixel layer'); doc.touchAll('L' + l.id); doc.pixels(l.id).fill(0); return `cleared L${l.id}`; }
    case 'merge': {
      const l = doc.layer(ref); a.finish();
      if (l.type === 'group') {
        const px = renderChildren(doc, l.id, [0, 0, W, H], {}), idx = doc.layers.indexOf(l);
        const n = doc.addLayer({ name: l.name, parent: l.parent, opacity: l.opacity, blend: l.blend === 'pass' ? 'normal' : l.blend });
        doc.layers.splice(doc.layers.indexOf(n), 1); doc.pixels(n.id).set(px);
        for (const d of doc.descendants(l.id)) doc.layers = doc.layers.filter((x) => x !== d);
        doc.layers.splice(doc.layers.indexOf(l), 1, n); doc.activeId = n.id;
        return `group rasterised to L${n.id}`;
      }
      const sibs = siblings(doc, l), lower = sibs[sibs.indexOf(l) - 1];
      if (!lower || lower.type !== 'pixel') fail('merge: no pixel layer below');
      doc.touchAll('L' + lower.id);
      const m = l.hasMask && l.maskOn ? doc.maskRes(l.id).data : null;
      const dst = new Uint8ClampedArray(doc.pixels(lower.id).buffer, doc.pixels(lower.id).byteOffset, W * H * 4);
      const litSrc = l.thick ? require('./media').relight(doc, l, doc.getRes('L' + l.id), [0, 0, W, H]) : null; // merge what you see: impasto lighting is baked in
      compositeLayer(dst, [0, 0, W, H], litSrc || doc.pixels(l.id), W, 0, 0, { opacity: l.opacity, blend: l.blend, mask: m, maskStride: W });
      doc.removeLayer(l); doc.activeId = lower.id;
      return `merged into L${lower.id}`;
    }
    case 'flatten': {
      a.finish();
      const bgc = a.has('bg') ? parseColor(a.str('bg')) : null;
      const px = flatten(doc, [0, 0, W, H], {}).data;
      if (bgc) overBg(px, W, H, bgc);
      doc.layers = []; const n = doc.addLayer({ name: 'Flattened' }); doc.pixels(n.id).set(px);
      return `flattened to L${n.id}`;
    }
    default: return fail('layer new|del|dup|select|rename|set|show|hide|move|merge|flatten|group|ungroup|clear|list');
  }
}
function maskCmd(S) {
  const { doc, a } = S, W = doc.width, H = doc.height, sub = (a.pos[0] || '').toLowerCase();
  const KW = /^(white|black|sel|selection|alpha|on|off|true|false|1|0)$/i;
  const l = doc.layer(a.pos[1] && !KW.test(a.pos[1]) ? a.pos[1] : a.str('layer'));
  if (l.type === 'group' && sub !== 'enable' && sub !== 'disable' && sub !== 'del') fail('masks on groups: only enable/disable/del supported');
  switch (sub) {
    case 'add': {
      a.finish(); if (l.hasMask) fail('layer already has a mask');
      const how = (a.pos.find((p) => /^(white|black|sel|selection|alpha)$/.test(p)) || 'white');
      const d = new Uint8Array(W * H);
      if (how === 'white') d.fill(255);
      else if (how === 'sel' || how === 'selection') { const s = doc.selection(); if (s) d.set(s); else d.fill(255); }
      else if (how === 'alpha') { const px = doc.pixels(l.id); for (let i = 0; i < W * H; i++) d[i] = px[i * 4 + 3]; }
      doc.putRes('M' + l.id, d); l.hasMask = true; l.maskOn = true;
      return `mask added to L${l.id} (${how}); paint on it with: mask edit on`;
    }
    case 'del': case 'delete': a.finish(); if (!l.hasMask) fail('no mask'); l.hasMask = false; doc.tool.maskEdit = false; return `mask removed from L${l.id}`;
    case 'apply': {
      a.finish(); if (!l.hasMask) fail('no mask');
      doc.touchAll('L' + l.id); const px = doc.pixels(l.id), m = doc.maskRes(l.id).data;
      for (let i = 0; i < W * H; i++) px[i * 4 + 3] = (px[i * 4 + 3] * m[i]) / 255;
      l.hasMask = false; doc.tool.maskEdit = false; return `mask applied to L${l.id}`;
    }
    case 'invert': { a.finish(); if (!l.hasMask) fail('no mask'); doc.touchAll('M' + l.id); const m = doc.maskRes(l.id).data; for (let i = 0; i < m.length; i++) m[i] = 255 - m[i]; return 'mask inverted'; }
    case 'enable': case 'disable': a.finish(); l.maskOn = sub === 'enable'; return `mask ${sub}d`;
    case 'edit': { const on = !/^(off|0|false)$/i.test(a.pos.slice(1).find((x) => KW.test(x)) || 'on'); a.finish(); if (on && !l.hasMask) fail('layer has no mask'); doc.activeId = l.id; doc.tool.maskEdit = on; return on ? `painting now targets the MASK of L${l.id} (white=show, black=hide); mask edit off to return` : 'painting targets layer pixels'; }
    default: return fail('mask add [white|black|sel|alpha] | del | apply | invert | enable | disable | edit on|off');
  }
}
// ---------- canvas ----------
function remapAll(doc, nw, nh, mapPixel, mapMask) {
  const keys = [];
  for (const l of doc.layers) { if (l.type === 'pixel') keys.push('L' + l.id); if (l.hasMask) keys.push('M' + l.id); if (doc.hasRes('H' + l.id)) keys.push('H' + l.id); }
  if (doc.hasRes('S')) keys.push('S');
  for (const k of keys) {
    const r = doc.getRes(k); if (!r) continue;
    doc.touchAll(k);
    doc.putRes(k, k[0] === 'L' ? mapPixel(r.data) : mapMask(r.data), nw, nh);
  }
  doc.width = nw; doc.height = nh;
}
function cropCmd(S) {
  const { doc, a } = S, ow = doc.width, oh = doc.height;
  let [x, y, w, h] = a.pos.length >= 4 ? a.nums(4, 'x y w h') : [a.num('x', 0), a.num('y', 0), a.num('w', ow), a.num('h', oh)];
  if (a.name === 'canvassize') {
    const nw = a.pos.length ? Number(a.pos[0]) : a.num('w', ow), nh = a.pos.length > 1 ? Number(a.pos[1]) : a.num('h', oh), an = a.str('anchor', 'center');
    w = nw; h = nh; x = /left|^l|w/.test(an) ? 0 : /right|e$/.test(an) ? ow - nw : Math.round((ow - nw) / 2); y = /top|^t|n/.test(an) && !/center/.test(an) ? 0 : /bottom|s$/.test(an) ? oh - nh : Math.round((oh - nh) / 2);
  }
  a.finish();
  w = Math.round(w); h = Math.round(h); x = Math.round(x); y = Math.round(y);
  if (!(w >= 1 && h >= 1 && w * h <= 100e6)) fail('bad crop size');
  const mk = (ch) => (src) => { const out = new Uint8Array(w * h * ch); for (let j = 0; j < h; j++) { const sy = j + y; if (sy < 0 || sy >= oh) continue; for (let i = 0; i < w; i++) { const sx = i + x; if (sx < 0 || sx >= ow) continue; for (let k = 0; k < ch; k++) out[(j * w + i) * ch + k] = src[(sy * ow + sx) * ch + k]; } } return out; };
  remapAll(doc, w, h, mk(4), mk(1));
  return `canvas now ${w}x${h}`;
}
function resizeCmd(S) {
  const { doc, a } = S, ow = doc.width, oh = doc.height;
  let w, h; const sc = a.num('scale');
  if (sc) { w = Math.round(ow * sc); h = Math.round(oh * sc); } else { const v = a.pos.length ? a.nums(1) : [a.num('w', ow), a.num('h')]; w = Math.round(v[0]); h = Math.round(v[1] || (v[0] * oh) / ow); }
  const kernel = a.str('kernel', 'linear'); a.finish();
  if (!(w >= 1 && h >= 1 && w * h <= 100e6)) fail('bad size');
  remapAll(doc, w, h, (d) => Uint8Array.from(R.resample(d, ow, oh, w, h, kernel)), (d) => { const t = new Uint8Array(ow * oh * 4); for (let i = 0; i < ow * oh; i++) { t[i * 4] = t[i * 4 + 1] = t[i * 4 + 2] = d[i]; t[i * 4 + 3] = 255; } const r = R.resample(t, ow, oh, w, h, kernel), o = new Uint8Array(w * h); for (let i = 0; i < w * h; i++) o[i] = r[i * 4]; return o; });
  return `canvas resampled to ${w}x${h}`;
}
// ---------- analysis ----------
function pickCmd(S) {
  const { doc, a } = S, at = a.pos.length ? a.nums(2, 'x,y') : a.list('at', 2), sample = a.str('sample', 'all'), rad = Math.round(a.num('r', 0, 0, 50));
  a.finish();
  if (!at) fail('pick x,y [sample=all|layer|<id>] [r=radius]');
  const src = sampleSource(S, sample, doc), W = doc.width, H = doc.height;
  let sr = 0, sg = 0, sb = 0, sa = 0, n = 0;
  for (let y = Math.round(at[1]) - rad; y <= Math.round(at[1]) + rad; y++) for (let x = Math.round(at[0]) - rad; x <= Math.round(at[0]) + rad; x++) { if (x < 0 || y < 0 || x >= W || y >= H) continue; const o = (y * W + x) * 4, al = src[o + 3] / 255; sr += src[o] * al; sg += src[o + 1] * al; sb += src[o + 2] * al; sa += al; n++; }
  if (!n) fail('pick point outside canvas');
  const A = sa / n, r = sa ? sr / sa : 0, g = sa ? sg / sa : 0, b = sa ? sb / sa : 0, [h, s, l] = rgb2hsl(r, g, b);
  return `pick ${at.join(',')} ${toHex({ r, g, b, a: A })} rgba(${Math.round(r)},${Math.round(g)},${Math.round(b)},${A.toFixed(2)}) hsl(${Math.round(h)},${Math.round(s * 100)}%,${Math.round(l * 100)}%)`;
}
function paletteCmd(S) {
  const { doc, a } = S, n = Math.round(a.num('n', 6, 1, 32)), sample = a.str('sample', 'all'), rect = a.list('rect', 4);
  a.finish();
  const src = sampleSource(S, sample, doc), W = doc.width, H = doc.height, rc = clipRect(rect || [0, 0, W, H], W, H);
  const buckets = new Map(); let tot = 0;
  for (let y = rc[1]; y < rc[1] + rc[3]; y++) for (let x = rc[0]; x < rc[0] + rc[2]; x++) {
    const o = (y * W + x) * 4; if (src[o + 3] < 128) continue; tot++;
    const k = (src[o] >> 4) * 256 + (src[o + 1] >> 4) * 16 + (src[o + 2] >> 4), e = buckets.get(k) || [0, 0, 0, 0];
    e[0] += src[o]; e[1] += src[o + 1]; e[2] += src[o + 2]; e[3]++; buckets.set(k, e);
  }
  const arr = [...buckets.values()].sort((p, q) => q[3] - p[3]), out = [];
  for (const e of arr) { const c = [e[0] / e[3], e[1] / e[3], e[2] / e[3]]; if (out.every((o) => Math.hypot(o.c[0] - c[0], o.c[1] - c[1], o.c[2] - c[2]) > 40)) out.push({ c, n: e[3] }); else out.find((o) => Math.hypot(o.c[0] - c[0], o.c[1] - c[1], o.c[2] - c[2]) <= 40).n += e[3]; if (out.length >= n * 3) break; }
  out.sort((p, q) => q.n - p.n);
  return 'palette: ' + (out.slice(0, n).map((o) => `${toHex({ r: o.c[0], g: o.c[1], b: o.c[2], a: 1 })} ${((100 * o.n) / (tot || 1)).toFixed(1)}%`).join('  ') || '(canvas empty)');
}
function infoText(doc) {
  const sel = doc.selection(), W = doc.width, H = doc.height;
  const sb = sel ? selBounds(sel, W, H) : null, t = doc.tool, sym = doc.settings.symmetry;
  const lines = [`canvas ${W}x${H} dpi=${doc.dpi} bg=${doc.background || 'none'} | active=L${doc.activeId} | selection=${sel ? (sb ? 'bbox ' + sb.slice(0, 4).join(',') : 'empty') : 'none'} | history ${doc.hist.cursor}/${doc.hist.entries.length}`,
    `brush=${t.brush || 'round'} color=${t.color || '#000000'} overrides=${JSON.stringify(t.overrides || {})} sym=${sym ? sym.mode : 'off'} maskEdit=${!!t.maskEdit}`, 'layers (top first):'];
  const walk = (pid, ind) => { for (const l of doc.layers.filter((x) => x.parent === pid).reverse()) { lines.push(`${l.id === doc.activeId ? '*' : ' '}${' '.repeat(ind)}L${l.id} "${l.name}" ${l.type}${l.type === 'group' ? '' : ''} blend=${l.blend} op=${fmt(l.opacity)}${l.visible ? '' : ' hidden'}${l.clip ? ' clip' : ''}${l.lock ? ' lock=' + l.lock : ''}${l.hasMask ? ' mask' + (l.maskOn ? '' : '(off)') : ''}`); if (l.type === 'group') walk(l.id, ind + 2); } };
  walk(null, 0);
  return lines.join('\n');
}
// ---------- IO ----------
const ensureDir = (f) => fs.mkdirSync(path.dirname(path.resolve(f)), { recursive: true });
const ids = (doc, s) => (s === undefined ? undefined : new Set(parseLayerList(doc, s).map((l) => l.id)));
function viewCmd(S) {
  const { doc, a } = S;
  const guideOn = a.bool('guide', false);
  const out = path.resolve(a.str('out', path.join(S.dir, 'out', 'view.png')));
  let rect = a.list('rect', 4), zoom = a.num('zoom', undefined, 0.01, 64);
  const at = a.list('at', 2), size = a.str('size');
  if (!rect && at) {
    const [vw, vh] = size ? size.split(/[x,]/).map(Number) : [640, 480], z = zoom || 4;
    rect = [at[0] - vw / z / 2, at[1] - vh / z / 2, vw / z, vh / z];
    zoom = z;
  }
  if (rect) { const r = clipRect(rect, doc.width, doc.height); if (!r) fail('view rect outside canvas'); rect = r; }
  const gridS = a.str('grid', 'auto'), grid = gridS === 'auto' ? 'auto' : Number(gridS);
  const only = ids(doc, a.str('layers')), hide = ids(doc, a.str('hide'));
  const maskId = a.bool('mask', false) ? doc.layer(a.str('layer')).id : undefined;
  const v = renderView(doc, { guide: guideOn ? doc.settings.guide || null : null, rect, zoom, max: a.num('max', 900, 16, 4096), grid, rulers: a.has('rulers') ? a.bool('rulers') : undefined, bg: a.str('bg', 'checker'), selection: a.bool('selection', true), only, hide, layerMask: maskId, force: only });
  a.finish();
  ensureDir(out);
  writeOutput(out, encodePNG(v.rgba, v.width, v.height, 4));
  return `view ${out} ${v.width}x${v.height} zoom=${+v.zoom.toFixed(3)} region=${v.rect.join(',')} content_origin=${v.margin.join(',')} grid=${v.step || 'off'}  (canvas_x = ${v.rect[0]} + (px-${v.margin[0]})/${+v.zoom.toFixed(3)}; canvas_y = ${v.rect[1]} + (py-${v.margin[1]})/${+v.zoom.toFixed(3)})`;
}
function exportCmd(S) {
  const { doc, a } = S, W = doc.width, H = doc.height;
  const file = a.pos[0] || a.req('out');
  const ext = path.extname(file).toLowerCase().replace('.', '') || 'png';
  const scale = a.num('scale', 1, 0.01, 16), q = a.num('quality', 92, 1, 100), bgS = a.str('bg'), rect = a.list('rect', 4), only = ids(doc, a.str('layers'));
  a.finish();
  const out = path.resolve(file); ensureDir(out);
  if (ext === 'psd') { writeOutput(out, writePSD(doc)); return `exported ${out} (PSD, ${doc.layers.length} layers)`; }
  const rc = clipRect(rect || [0, 0, W, H], W, H);
  const fl = flatten(doc, rc, { only, force: only });
  let data = fl.data, w = rc[2], h = rc[3];
  const bg = bgS ? parseColor(bgS, doc.swatches) : ext === 'jpg' || ext === 'jpeg' ? parseColor(doc.background || '#ffffff') : doc.background && !bgS ? null : null;
  if (bg) overBg(data, w, h, bg);
  if (scale !== 1) { const nw = Math.max(1, Math.round(w * scale)), nh = Math.max(1, Math.round(h * scale)); data = R.resample(data, w, h, nw, nh, scale > 1 ? 'linear' : 'linear'); w = nw; h = nh; }
  if (ext === 'png') writeOutput(out, encodePNG(data, w, h, 4, { dpi: doc.dpi > 72 ? doc.dpi : 0 }));
  else if (ext === 'jpg' || ext === 'jpeg') writeOutput(out, encodeJPEG(data, w, h, q, [255, 255, 255]));
  else fail(`export: unsupported format '.${ext}' (png, jpg, psd)`);
  return `exported ${out} ${w}x${h} (${ext.toUpperCase()}${bg ? ', flattened' : ''})`;
}
function importCmd(S) {
  const { doc, a } = S, file = a.pos[0] || a.req('file');
  const img = loadImage(file), x = Math.round(a.num('x', 0)), y = Math.round(a.num('y', 0)), sc = a.num('scale', 1, 0.01, 50), name = a.str('name', path.basename(file)), fit = a.bool('fit', false);
  a.finish();
  let { width: w, height: h, data } = img;
  let s = sc;
  if (fit) s = Math.min(doc.width / w, doc.height / h);
  if (s !== 1) { const nw = Math.max(1, Math.round(w * s)), nh = Math.max(1, Math.round(h * s)); data = R.resample(data, w, h, nw, nh, 'linear'); w = nw; h = nh; }
  const l = doc.addLayer({ name }), px = doc.pixels(l.id), W = doc.width, H = doc.height;
  const ox = fit ? Math.round((W - w) / 2) : x, oy = fit ? Math.round((H - h) / 2) : y;
  for (let j = 0; j < h; j++) { const dy = j + oy; if (dy < 0 || dy >= H) continue; for (let i = 0; i < w; i++) { const dx = i + ox; if (dx < 0 || dx >= W) continue; const so = (j * w + i) * 4, d = (dy * W + dx) * 4; px[d] = data[so]; px[d + 1] = data[so + 1]; px[d + 2] = data[so + 2]; px[d + 3] = data[so + 3]; } }
  return `imported ${path.basename(file)} ${img.width}x${img.height} as L${l.id}`;
}
function historyCmd(S) {
  const { doc, a } = S; a.finish();
  const H = doc.hist;
  return `history (${H.cursor}/${H.entries.length} applied):\n` + (H.entries.map((e, i) => `${i < H.cursor ? ' ' : '~'}${String(i + 1).padStart(3)} ${e.label}`).slice(-40).join('\n') || '(empty)');
}
function bgCmd(S) {
  const { doc, a } = S, v = a.pos[0] || a.str('color'); a.finish();
  if (!v || v === 'none') { doc.background = null; return 'document background: none (transparent)'; }
  doc.background = toHex(parseColor(v, doc.swatches)); return `document background ${doc.background} (used by view/jpg/psd composite)`;
}
const COMMANDS = {
  brush: { fn: brushCmd }, signal: { fn: signalCmd }, guide: { fn: guideCmd }, generate: { fn: generateCmd }, tile: { fn: tileCmd }, offset: { fn: offsetCmd }, harmony: { fn: harmonyCmd }, histogram: { fn: histogramCmd }, text: { fn: textCmd }, copy: { fn: copyCmd }, cut: { fn: copyCmd }, canvas: { fn: canvasCmd }, warp: { fn: warpCmd }, quickshape: { fn: (S) => strokeCmd(S, 'quickshape') }, color: { fn: colorCmd }, swatch: { fn: swatchCmd }, symmetry: { fn: symCmd },
  stroke: { fn: (S) => strokeCmd(S, 'stroke') }, line: { fn: (S) => strokeCmd(S, 'line') }, poly: { fn: (S) => strokeCmd(S, 'poly') }, dot: { fn: dotCmd },
  rect: { fn: rectCmd }, ellipse: { fn: ellipseCmd }, polygon: { fn: polygonCmd }, star: { fn: starCmd }, shape: { fn: shapeCmdD },
  fill: { fn: fillCmd }, gradient: { fn: gradientCmd }, clear: { fn: clearCmd },
  select: { fn: selectCmd }, filter: { fn: filterCmd },
  transform: { fn: (S) => transformCmd(S) }, move: { fn: (S) => transformCmd(S, 'move') }, rotate: { fn: (S) => transformCmd(S, 'rotate') }, scale: { fn: (S) => transformCmd(S, 'scale') }, flip: { fn: (S) => transformCmd(S, 'flip') },
  layer: { fn: layerCmd }, mask: { fn: maskCmd },
  crop: { fn: cropCmd }, canvassize: { fn: cropCmd }, resize: { fn: resizeCmd }, bg: { fn: bgCmd },
  pick: { fn: pickCmd }, palette: { fn: paletteCmd }, info: { fn: (S) => { S.a.finish(); return infoText(S.doc); } }, history: { fn: historyCmd },
  view: { fn: viewCmd }, export: { fn: exportCmd }, import: { fn: importCmd },
  undo: { fn: (S) => { const n = S.a.pos[0] ? Number(S.a.pos[0]) : 1; S.a.finish(); const r = S.doc.undo(n); return r.length ? `undid ${r.length}: ${r.join(' | ')}` : 'nothing to undo'; }, raw: true },
  redo: { fn: (S) => { const n = S.a.pos[0] ? Number(S.a.pos[0]) : 1; S.a.finish(); const r = S.doc.redo(n); return r.length ? `redid ${r.length}: ${r.join(' | ')}` : 'nothing to redo'; }, raw: true },
};
Object.assign(COMMANDS, require('./media').build({ parseLayerList })); // light, texture (ArtRage-style lighting + canvas)
Object.assign(COMMANDS, require('./anime').build({ target, commitRegion, parseLayerList })); // celshade, rimlight, lineart, eye, animesetup (Pixiv-style toolkit)
Object.assign(COMMANDS, require('./form').build({ parseLayerList })); // form: volumetric shading of a flat silhouette (0.6)
Object.assign(COMMANDS, require('./strands').build({ parseLayerList })); // strands: procedural hair / fur / fibre strands (0.7)
Object.assign(COMMANDS, require('./depth').build({ parseLayerList })); // castshadow, dof: layers placed in one space (0.7)
Object.assign(COMMANDS, require('./sweep').build()); // tube, coil, braid: z-buffered sweep solids (0.8)
Object.assign(COMMANDS, require('./face').build()); // face: head proportion landmarks + construction overlay (0.8)
Object.assign(COMMANDS, require('./portrait').build({ target, commitRegion })); // brow, contour (+ `eye style=real`): realistic portrait helpers (0.8.1)
const ALIASES = { gen: 'generate', colordrop: 'fill', quick: 'quickshape', guides: 'guide', signals: 'signal', ctl: 'signal', deselect: ['select', 'none'], eraser: null, polyline: 'poly', circle: 'ellipse', pen: 'stroke', paint: 'stroke', bucket: 'fill', layers: ['layer', 'list'], size: null };
module.exports = { COMMANDS, ALIASES, infoText, selBounds };
