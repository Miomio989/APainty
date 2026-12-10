'use strict';
// Brush engine: dab stamping along strokes in "buffer" mode (paint/erase with stroke-level opacity)
// or "direct" mode (wet mixing, smudge, local filters) operating on a float working copy.
// Black Ink-style extras: expression controllers on any parameter, gradient / autopick / image-based colour,
// geometric + generative tips, a per-pixel shader hook, procedural patterns and digital post-processing.
const { clamp, lerp, smoothstep, mulberry32, grainValue, fbm } = require('./util');
const { mixPaint, rgb2hsl, hsl2rgb, lum } = require('./color');
const { blendPixel } = require('./blend');
const { clipRect, fail } = require('./util');
const X = require('./expr');
const MAX_DABS = 3000000;

const TIP_N = 160;
const tipCache = new Map();
function genBristle(nb, seed, line) {
  const N = TIP_N, a = new Float32Array(N * N), tone = new Float32Array(N * N), rng = mulberry32(seed + 77);
  const rb = line ? Math.min(0.09, Math.max(0.02, 1.35 / nb)) : Math.sqrt(0.8 / nb);
  const bs = [];
  for (let i = 0; i < nb; i++) {
    let x, y, tries = 0;
    do {
      if (line) { x = (rng() - 0.5) * 0.3; y = -0.95 + ((bs.length + rng() * 0.9) / nb) * 1.9; }
      else { const r = Math.sqrt(rng()) * (1 - rb * 0.7), t = rng() * 2 * Math.PI; x = r * Math.cos(t); y = r * Math.sin(t); }
      tries++;
    } while (tries < 14 && bs.some((q) => Math.hypot(q[0] - x, q[1] - y) < rb * (line ? 0.9 : 1.15)));
    const ry = rb * (0.8 + 0.4 * rng());
    bs.push([x, y, ry, rng(), line ? 0.6 : ry]);
  }
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const u = ((i + 0.5) / N) * 2 - 1, v = ((j + 0.5) / N) * 2 - 1;
    let best = 0, bt = 0.5;
    for (const q of bs) {
      const dx = u - q[0], dy = v - q[1];
      if (dx > q[4] || dx < -q[4] || dy > q[2] || dy < -q[2]) continue;
      const nd = Math.sqrt((dx / q[4]) * (dx / q[4]) + (dy / q[2]) * (dy / q[2]));
      const e = clamp((1 - nd) / 0.5, 0, 1);
      if (e > best) { best = e; bt = q[3]; }
    }
    a[j * N + i] = best * best * (3 - 2 * best); tone[j * N + i] = bt;
  }
  return { N, a, tone };
}
function genNoiseTip(kind, seed) {
  const N = TIP_N, a = new Float32Array(N * N), tone = new Float32Array(N * N);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const u = ((i + 0.5) / N) * 2 - 1, v = ((j + 0.5) / N) * 2 - 1, r = Math.sqrt(u * u + v * v);
    if (r >= 1) continue;
    const n = fbm(u * (kind === 'sponge' ? 3.5 : 6) + 10, v * (kind === 'sponge' ? 3.5 : 6) + 10, seed, 3);
    const base = 1 - smoothstep(0.55, 1.0, r);
    a[j * N + i] = kind === 'sponge' ? smoothstep(0.46, 0.56, n) * (1 - smoothstep(0.7, 1, r)) : smoothstep(0.38, 0.62, n * 0.8 + base * 0.5);
    tone[j * N + i] = n;
  }
  return { N, a, tone };
}
function genNoiseTip(kind, seed) {
  const N = TIP_N, a = new Float32Array(N * N), tone = new Float32Array(N * N);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const u = ((i + 0.5) / N) * 2 - 1, v = ((j + 0.5) / N) * 2 - 1, r = Math.sqrt(u * u + v * v);
    if (r >= 1) continue;
    const n = fbm(u * (kind === 'sponge' ? 3.5 : 6) + 10, v * (kind === 'sponge' ? 3.5 : 6) + 10, seed, 3);
    const base = 1 - smoothstep(0.55, 1.0, r);
    a[j * N + i] = kind === 'sponge' ? smoothstep(0.46, 0.56, n) * (1 - smoothstep(0.7, 1, r)) : smoothstep(0.38, 0.62, n * 0.8 + base * 0.5);
    tone[j * N + i] = n;
  }
  return { N, a, tone };
}

const TEX_TIPS = new Set(['bristle', 'hair', 'chalk', 'sponge', 'blob', 'droplet', 'spark']);
function genShapeTip(kind, seed) {
  const N = TIP_N, a = new Float32Array(N * N), tone = new Float32Array(N * N), rng = mulberry32(seed + 303);
  if (kind === 'blob') {
    const k = 5 + Math.floor(rng() * 3), bl = [];
    for (let i = 0; i < k; i++) bl.push([(rng() - 0.5) * 0.9, (rng() - 0.5) * 0.9, 0.2 + rng() * 0.2]);
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const u = ((i + 0.5) / N) * 2 - 1, v = ((j + 0.5) / N) * 2 - 1;
      let f = 0; for (const q of bl) f += (q[2] * q[2]) / ((u - q[0]) ** 2 + (v - q[1]) ** 2 + 1e-4);
      a[j * N + i] = smoothstep(0.85, 1.2, f) * (1 - smoothstep(0.88, 1, Math.hypot(u, v))); tone[j * N + i] = clamp(f * 0.3, 0, 1);
    }
  } else if (kind === 'droplet') {
    const ds = [[0, 0, 0.5, 0.5]], k = 4 + Math.floor(rng() * 4);
    for (let i = 0; i < k; i++) { const an = rng() * Math.PI * 2, dist = 0.6 + rng() * 0.26; ds.push([Math.cos(an) * dist, Math.sin(an) * dist, 0.05 + rng() * 0.08, rng()]); }
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const u = ((i + 0.5) / N) * 2 - 1, v = ((j + 0.5) / N) * 2 - 1;
      let best = 0, tn = 0.5;
      for (const q of ds) { const e = 1 - smoothstep(q[2] - 0.025, q[2], Math.hypot(u - q[0], v - q[1])); if (e > best) { best = e; tn = q[3]; } }
      a[j * N + i] = best; tone[j * N + i] = tn;
    }
  } else { // spark
    const nr = 7 + Math.floor(rng() * 5), rays = [];
    for (let i = 0; i < nr; i++) rays.push([rng() * Math.PI * 2, 0.55 + rng() * 0.45]);
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const u = ((i + 0.5) / N) * 2 - 1, v = ((j + 0.5) / N) * 2 - 1, r = Math.hypot(u, v), th = Math.atan2(v, u);
      if (r >= 1) continue;
      let val = 0; for (const q of rays) val = Math.max(val, Math.pow(Math.max(0, Math.cos(th - q[0])), 80) * (1 - smoothstep(0, q[1], r)));
      a[j * N + i] = clamp(val * 1.6 + Math.pow(1 - r, 5), 0, 1); tone[j * N + i] = 1 - r;
    }
  }
  return { N, a, tone };
}
function getTip(b) {
  if (!TEX_TIPS.has(b.tip)) return null;
  const key = b.tip + ':' + b.bristles + ':' + (b.seed % 1000);
  let t = tipCache.get(key);
  if (!t) {
    t = b.tip === 'bristle' ? genBristle(b.bristles, b.seed, false) : b.tip === 'hair' ? genBristle(b.bristles, b.seed, true)
      : b.tip === 'blob' || b.tip === 'droplet' || b.tip === 'spark' ? genShapeTip(b.tip, b.seed) : genNoiseTip(b.tip, b.seed);
    tipCache.set(key, t);
  }
  return t;
}

/** Boundary radius (circumradius 1) of a regular n-gon at angle th (vertex at th=0). */
function polyRadius(th, n) { const sec = (Math.PI * 2) / n; let a = th % sec; if (a < 0) a += sec; return Math.cos(Math.PI / n) / Math.cos(a - sec / 2); }
/** Boundary radius of an n-point star (outer radius 1, valley radius k, straight edges, tip at th=0). */
function starRadius(th, n, k) {
  const per = (Math.PI * 2) / n; let f = th % per; if (f < 0) f += per; if (f > per / 2) f = per - f;
  const ey = k * Math.sin(per / 2), ex = k * Math.cos(per / 2) - 1;
  return ey / (Math.cos(f) * ey - Math.sin(f) * ex);
}
/** Iterate pixels of a dab. fn(localIndex, alpha, tone, x, y, u, v) with u,v = position in tip space (-1..1). */
function dabPixels(D, bx0, by0, bw, bh, fn) {
  const R = D.rad + 1.5;
  const x0 = Math.max(bx0, Math.floor(D.cx - R)), x1 = Math.min(bx0 + bw, Math.ceil(D.cx + R));
  const y0 = Math.max(by0, Math.floor(D.cy - R)), y1 = Math.min(by0 + bh, Math.ceil(D.cy + R));
  const cs = D.cos, sn = D.sin, rnd = D.rnd, rad = D.rad, tex = D.tex, shape = D.shape, aa = D.aa;
  const w = Math.max(rad * (1 - D.hard), 1), nsd = D.sides, inr = D.inner;
  for (let y = y0; y < y1; y++) {
    const dy = y + 0.5 - D.cy;
    for (let x = x0; x < x1; x++) {
      const dx = x + 0.5 - D.cx;
      const u = dx * cs + dy * sn, v = (-dx * sn + dy * cs) / rnd;
      let a, tone = 0.5;
      if (!tex) {
        let d;
        if (shape === 0) d = Math.sqrt(u * u + v * v);
        else if (shape === 1) d = Math.max(Math.abs(u), Math.abs(v));
        else if (shape === 2) d = Math.sqrt(u * u + v * v) / polyRadius(Math.atan2(v, u), nsd);
        else if (shape === 3) d = Math.sqrt(u * u + v * v) / starRadius(Math.atan2(v, u), nsd, inr);
        else if (shape === 4) d = Math.sqrt(u * u + v * v);
        else d = Math.min(Math.max(Math.abs(u), Math.abs(v) / inr), Math.max(Math.abs(u) / inr, Math.abs(v)));
        a = (rad + 0.5 - d) / w;
        if (a <= 0) continue;
        if (a > 1) a = 1; else a = a * a * (3 - 2 * a);
        if (shape === 4) { const ia = clamp((d - inr * rad + 0.5) / 1.2, 0, 1); a *= ia * ia * (3 - 2 * ia); if (a <= 0) continue; }
      } else {
        const fu = (u / rad) * 0.5 + 0.5, fv = (v / rad) * 0.5 + 0.5;
        if (fu <= 0 || fu >= 1 || fv <= 0 || fv >= 1) continue;
        const N = tex.N, gx = fu * N - 0.5, gy = fv * N - 0.5;
        const ix = Math.floor(gx), iy = Math.floor(gy), tx = gx - ix, ty = gy - iy;
        const i0 = clamp(ix, 0, N - 1), i1 = clamp(ix + 1, 0, N - 1), j0 = clamp(iy, 0, N - 1), j1 = clamp(iy + 1, 0, N - 1);
        const A = tex.a, T = tex.tone;
        const a00 = A[j0 * N + i0], a10 = A[j0 * N + i1], a01 = A[j1 * N + i0], a11 = A[j1 * N + i1];
        a = (a00 * (1 - tx) + a10 * tx) * (1 - ty) + (a01 * (1 - tx) + a11 * tx) * ty;
        if (a <= 0.002) continue;
        tone = (T[j0 * N + i0] * (1 - tx) + T[j0 * N + i1] * tx) * (1 - ty) + (T[j1 * N + i0] * (1 - tx) + T[j1 * N + i1] * tx) * ty;
      }
      if (!aa) { if (a < 0.5) continue; a = 1; }
      fn((y - by0) * bw + (x - bx0), a, tone, x, y, u / rad, v / rad);
    }
  }
}
function boxBlur(src, w, h, r, passes) {
  let a = Float32Array.from(src), b = new Float32Array(src.length);
  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < h; y++) { // horizontal
      let acc = 0; const o = y * w;
      for (let x = -r; x <= r; x++) acc += a[o + clamp(x, 0, w - 1)];
      for (let x = 0; x < w; x++) { b[o + x] = acc / (2 * r + 1); acc += a[o + Math.min(w - 1, x + r + 1)] - a[o + Math.max(0, x - r)]; }
    }
    for (let x = 0; x < w; x++) { // vertical
      let acc = 0;
      for (let y = -r; y <= r; y++) acc += b[clamp(y, 0, h - 1) * w + x];
      for (let y = 0; y < h; y++) { a[y * w + x] = acc / (2 * r + 1); acc += b[Math.min(h - 1, y + r + 1) * w + x] - b[Math.max(0, y - r) * w + x]; }
    }
  }
  return a;
}

const DIRECT = new Set(['mix', 'smudge', 'blur', 'sharpen', 'dodge', 'burn', 'saturate', 'desaturate']);
const SHAPES = { round: 0, square: 1, pixel: 1, poly: 2, diamond: 2, triangle: 2, star: 3, ring: 4, cross: 5 };
const CTL_NAMES = ['size', 'flow', 'angle', 'roundness', 'hardness', 'spacing', 'scatter', 'offset', 'hue', 'sat', 'light'];

/** Compile a brush's controllers / shader / colour gradient. Throws clean errors for bad expressions or stops. */
function prepare(b, signals, swatches) {
  signals = signals || {};
  const P = { ctl: {}, V: new Array(X.VARS_DAB.length).fill(0), shade: null, cmap: null, stops: null, crng: mulberry32((b.seed | 0) + 991) };
  let all = JSON.stringify(signals);
  for (const nm of CTL_NAMES) { const src = b['ctl' + nm]; if (src) { P.ctl[nm] = X.compile(src, X.VARS_DAB, signals); all += ' ' + src; } }
  if (b.shade) { P.shade = X.compile(b.shade, X.VARS_SHADE, signals); all += ' ' + b.shade; }
  if (b.cgrad) {
    P.stops = require('./raster').parseStops(b.cgrad, swatches || {});
    P.cmap = X.compile(b.cmap || 't', X.VARS_DAB, signals); all += ' ' + (b.cmap || '');
  }
  P.needDir = !!P.ctl.offset || /\bdir\b/.test(all); P.needCurv = /\bcurv\b/.test(all); P.needRand = /\brand\b/.test(all);
  P.colorDyn = !!(P.stops || b.cpick !== 'off' || P.ctl.hue || P.ctl.sat || P.ctl.light || b.jittercolor);
  return P;
}
function cv(P, name, base) { const f = P.ctl[name]; if (!f) return base; P.V[0] = base; return f.apply(null, P.V); }
function curvature(st, s) {
  const L = 8, a = st.dir(Math.max(0, s - L), L), b = st.dir(Math.min(st.total, s + L), L);
  let d = b - a; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI;
  return clamp((d / Math.PI) * 2, -1, 1);
}
/** Walk dabs along a stroke item; fn(dab). */
function walk(b, it, rng, P, fn) {
  const st = it.stroke, total = st.total, V = P.V;
  let tin = 0, tout = 0;
  if (b.taper) { const t = String(b.taper).split(/[,\s]+/).map(Number).filter((v) => !Number.isNaN(v)); tin = t[0] || 0; tout = t.length > 1 ? t[1] : t[0] || 0; }
  const off = (b.angle * Math.PI) / 180;
  let s = 0, n = 0;
  for (;;) {
    const pt = st.at(s), t = total > 0 ? s / total : 0.5, sp = st.speedAt(s);
    const p = clamp(pt[2], 0, 1), pc = Math.pow(p, b.pcurve);
    let tf = 1;
    if (tin > 0) tf *= 0.05 + 0.95 * smoothstep(0, tin, t);
    if (tout > 0) tf *= 0.05 + 0.95 * smoothstep(0, tout, 1 - t);
    const sizeF = Math.max(0.03, (1 - b.psize * (1 - pc)) * tf);
    let nominal = b.size * sizeF;
    let alpha = b.flow * (1 - b.pflow * (1 - pc)) * (1 - b.popacity * (1 - pc));
    const dirR = b.follow || P.needDir ? st.dir(s, Math.max(2, nominal * 0.6)) : 0;
    V[1] = pc; V[2] = sp; V[3] = s; V[4] = total; V[5] = t; V[6] = n; V[7] = n / 60; V[8] = pt[0]; V[9] = pt[1];
    V[10] = (dirR * 180) / Math.PI; V[11] = P.needCurv ? curvature(st, s) : 0; V[12] = P.needRand ? P.crng() : 0; V[13] = b.seed; V[14] = nominal;
    if (P.ctl.size) { nominal = clamp(cv(P, 'size', nominal), 0.3, 4000); V[14] = nominal; }
    if (P.ctl.flow) alpha = clamp(cv(P, 'flow', alpha), 0, 1);
    const rndv = P.ctl.roundness ? clamp(cv(P, 'roundness', b.roundness), 0.05, 1) : b.roundness;
    const hard = P.ctl.hardness ? clamp(cv(P, 'hardness', b.hardness), 0, 1) : b.hardness;
    const spc = P.ctl.spacing ? clamp(cv(P, 'spacing', b.spacing), 0.01, 3) : b.spacing;
    const scat = P.ctl.scatter ? clamp(cv(P, 'scatter', b.scatter), 0, 30) : b.scatter;
    const offp = P.ctl.offset ? clamp(cv(P, 'offset', 0), -4000, 4000) : 0;
    const hueS = P.ctl.hue ? cv(P, 'hue', 0) : 0, satS = P.ctl.sat ? cv(P, 'sat', 0) : 0, ligS = P.ctl.light ? cv(P, 'light', 0) : 0;
    let ang = b.follow ? dirR + off : it.ang ? (it.ang(b.angle) * Math.PI) / 180 : off;
    if (P.ctl.angle) ang = (cv(P, 'angle', (ang * 180) / Math.PI) * Math.PI) / 180;
    const bx = offp ? pt[0] - Math.sin(dirR) * offp : pt[0], by = offp ? pt[1] + Math.cos(dirR) * offp : pt[1];
    for (let k = 0; k < b.count; k++) {
      let size = nominal;
      if (b.jitter) size *= 1 - b.jitter * rng() * 0.85;
      let a2 = ang, al2 = alpha, x = bx, y = by;
      if (b.jitterangle) a2 += (rng() * 2 - 1) * Math.PI * b.jitterangle;
      if (b.jitteropacity) al2 *= 1 - b.jitteropacity * rng();
      if (scat) { const r = Math.sqrt(rng()) * scat * nominal, th = rng() * 2 * Math.PI; x += r * Math.cos(th); y += r * Math.sin(th); }
      fn({ x, y, rad: Math.max(0.3, size / 2), ang: a2, alpha: al2, p: pc, size, t, rnd: rndv, hard, hue: hueS, sat: satS, light: ligS });
      n++;
    }
    if (n > MAX_DABS) fail(`stroke needs more than ${MAX_DABS} dabs (path ~${Math.round(total)}px long, size ${b.size}, spacing ${b.spacing}); split it, raise spacing or lower count`);
    if (s >= total) break;
    const step = Math.max(0.5, spc * nominal * Math.max(0.15, rndv)), prev = s;
    s += step;
    if (s > total) { if (total - prev > step * 0.45) s = total; else break; }
  }
  return n;
}
function evalStops(stops, t) {
  if (t <= stops[0].pos) return [stops[0].c.r, stops[0].c.g, stops[0].c.b];
  for (let i = 0; i < stops.length - 1; i++) {
    const A = stops[i], B = stops[i + 1];
    if (t <= B.pos) { const f = B.pos > A.pos ? (t - A.pos) / (B.pos - A.pos) : 1; return [lerp(A.c.r, B.c.r, f), lerp(A.c.g, B.c.g, f), lerp(A.c.b, B.c.b, f)]; }
  }
  const c = stops[stops.length - 1].c; return [c.r, c.g, c.b];
}
/** Final coverage shaping: patterns, bands, dither, hard edges. Af is modified in place. */
function postProcess(Af, bw, bh, bx, by, b, cx, cy) {
  const pat = b.pattern !== 'none', ang = (b.pangle * Math.PI) / 180, aaw = clamp(1 / b.pscale, 0.02, 0.35);
  for (let j = 0; j < bh; j++) for (let i = 0; i < bw; i++) {
    const q = j * bw + i;
    let v = Af[q];
    if (v <= 0.0005) continue;
    if (v > 1) v = 1;
    const gx = bx + i, gy = by + j;
    if (pat) {
      const f = X.patternField(b.pattern, gx + 0.5, gy + 0.5, b.pscale, ang, cx, cy);
      let m;
      if (b.pmode === 'threshold') m = smoothstep(f - aaw, f + aaw, v * (1 + aaw * 2)) * smoothstep(0, 0.08, v);
      else m = v * (1 - smoothstep(b.pduty - aaw, b.pduty + aaw, f));
      v = lerp(v, m, b.pamount);
    }
    if (b.levels > 0) v = Math.round(v * b.levels) / b.levels;
    if (b.dither > 0) v = lerp(v, v > X.bayer(gx, gy) ? 1 : 0, b.dither);
    if (!b.aa) v = v >= 0.5 ? 1 : 0;
    Af[q] = v;
  }
}

/**
 * Paint strokes.
 * ctx: {W,H,data:Uint8Array RGBA, sel:Uint8Array|null, alphaLock, beforeWrite(rect), flatten(rect)->Uint8ClampedArray,
 *       sampleLayer(ref)->RGBA full canvas, signals, swatches}
 * b: normalised brush; items: [{stroke, ang?}] ; color {r,g,b,a}
 */
function paintStrokes(ctx, b, items, color) {
  const { W, H } = ctx;
  if (b.mode === 'liquify' || b.mode === 'clone' || b.mode === 'filter') return require('./fxbrush').paint(ctx, b, items, color);
  if (b.mode === 'bristle' || b.mode === 'knife') return require('./media').paint(ctx, b, items, color);
  const rng = mulberry32(Math.floor(b.seed * 7919) + 13);
  const P = prepare(b, ctx.signals, ctx.swatches);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const it of items) { const bd = it.stroke.bounds(); x0 = Math.min(x0, bd[0]); y0 = Math.min(y0, bd[1]); x1 = Math.max(x1, bd[2]); y1 = Math.max(y1, bd[3]); }
  let pad = b.size * 0.5 * (1 + 0.05) + b.size * b.scatter + 3 + b.bleed * 2 + b.snap;
  if (P.ctl.size || P.ctl.offset || P.ctl.scatter) { // controllers can move/grow dabs: measure the real extent with a dry run
    const P2 = prepare(b, ctx.signals, ctx.swatches), r2 = mulberry32(Math.floor(b.seed * 7919) + 13);
    let e0 = Infinity, f0 = Infinity, e1 = -Infinity, f1 = -Infinity;
    for (const it of items) walk(b, it, r2, P2, (d) => { const r = d.rad * 1.06 + 1.5; e0 = Math.min(e0, d.x - r); e1 = Math.max(e1, d.x + r); f0 = Math.min(f0, d.y - r); f1 = Math.max(f1, d.y + r); });
    x0 = e0; y0 = f0; x1 = e1; y1 = f1; pad = 3 + b.bleed * 2 + b.snap;
  }
  const bb = clipRect([x0 - pad, y0 - pad, x1 - x0 + 2 * pad, y1 - y0 + 2 * pad], W, H);
  if (!bb) return { bbox: null, dabs: 0 };
  const [bx, by, bw, bh] = bb;
  const dc = new Uint8ClampedArray(ctx.data.buffer, ctx.data.byteOffset, ctx.data.length);
  const sel = ctx.sel;
  const tip = getTip(b);
  const D = { cx: 0, cy: 0, rad: 1, cos: 1, sin: 0, rnd: b.roundness, shape: SHAPES[b.tip] || 0, sides: b.tip === 'diamond' ? 4 : b.tip === 'triangle' ? 3 : b.sides, inner: b.inner, tex: tip, hard: b.hardness, aa: !!b.aa };
  const snap = b.snap;
  const setD = (d) => {
    D.cx = snap > 0 ? (Math.floor(d.x / snap) + 0.5) * snap : d.x; D.cy = snap > 0 ? (Math.floor(d.y / snap) + 0.5) * snap : d.y;
    D.rad = d.rad; D.cos = Math.cos(d.ang); D.sin = Math.sin(d.ang); D.rnd = d.rnd; D.hard = d.hard;
  };
  let G = null;
  if (b.grain > 0) {
    G = new Float32Array(bw * bh);
    const gf = require('./media').grainFn(ctx, b); // shared canvas grain (texture command) overrides the brush's own grain
    for (let j = 0; j < bh; j++) for (let i = 0; i < bw; i++) G[j * bw + i] = gf(bx + i, by + j);
  }
  const grainMul = (i, p) => { const thr = 1 - clamp(0.3 + 0.55 * p, 0, 1); return lerp(1, smoothstep(thr - 0.15, thr + 0.15, G[i]), b.grain); };
  const base = [color.r, color.g, color.b];
  let dabs = 0;
  // ---- colour sources ----
  let sampler = null, startColor = null;
  if (b.cpick !== 'off') {
    const ref = b.csrc || 'all', out4 = [0, 0, 0, 0];
    if (ref === 'all') {
      const f = ctx.flatten(bb);
      sampler = (x, y) => { const o = (clamp(Math.floor(y) - by, 0, bh - 1) * bw + clamp(Math.floor(x) - bx, 0, bw - 1)) * 4; out4[0] = f[o]; out4[1] = f[o + 1]; out4[2] = f[o + 2]; out4[3] = f[o + 3]; return out4; };
    } else {
      const data = ref === 'layer' || !ctx.sampleLayer ? ctx.data : ctx.sampleLayer(ref);
      sampler = (x, y) => { const o = (clamp(Math.floor(y), 0, H - 1) * W + clamp(Math.floor(x), 0, W - 1)) * 4; out4[0] = data[o]; out4[1] = data[o + 1]; out4[2] = data[o + 2]; out4[3] = data[o + 3]; return out4; };
    }
  }
  const dabColor = (d) => {
    let c = base;
    if (P.stops) { P.V[0] = 0; c = evalStops(P.stops, clamp(P.cmap.apply(null, P.V), 0, 1)); }
    if (sampler) {
      let s4;
      if (b.cpick === 'start') { if (!startColor) { const q = sampler(d.x, d.y); startColor = q[3] > 12 ? [q[0], q[1], q[2]] : null; if (!startColor) startColor = false; } if (startColor) c = startColor; }
      else { const q = sampler(d.x, d.y); if (q[3] > 12) c = [q[0], q[1], q[2]]; }
    }
    if (d.hue || d.sat || d.light || b.jittercolor) {
      const h = rgb2hsl(c[0], c[1], c[2]), j = b.jittercolor;
      let hh = h[0] + d.hue, ss = h[1] + d.sat, ll = h[2] + d.light;
      if (j) { hh += (rng() * 2 - 1) * 25 * j; ss += (rng() * 2 - 1) * 0.2 * j; ll += (rng() * 2 - 1) * 0.15 * j; }
      c = hsl2rgb(hh, clamp(ss, 0, 1), clamp(ll, 0, 1));
    }
    return c;
  };
  const shadeMul = (u, v, x, y) => {
    const V = P.V, m = P.shade(u, v, Math.sqrt(u * u + v * v), Math.atan2(v, u), x, y, V[1], V[2], V[3], V[4], V[5], V[13], V[14], V[12]);
    return m < 0 ? 0 : m > 1 ? 1 : m;
  };
  const cx0 = items[0].stroke.xs[0], cy0 = items[0].stroke.ys[0];

  if (!DIRECT.has(b.mode)) {
    // ---------- buffer mode ----------
    const erase = b.mode === 'erase', build = b.build;
    const A = new Float32Array(bw * bh);
    const C = erase ? null : new Float32Array(bw * bh * 3);
    const Hh = !erase && b.relief > 0 ? new Float32Array(bw * bh) : null;
    for (const it of items) {
      dabs += walk(b, it, rng, P, (d) => {
        setD(d);
        const col = erase ? null : dabColor(d);
        const toneAmt = b.tone * 140;
        dabPixels(D, bx, by, bw, bh, (i, a, tone, x, y, u, v) => {
          let sa = a * d.alpha;
          if (G) sa *= grainMul(i, d.p);
          if (P.shade) sa *= shadeMul(u, v, x, y);
          if (sa <= 0.0005) return;
          const A0 = A[i], tv = C && toneAmt ? (tone - 0.5) * toneAmt : 0, j = i * 3;
          if (build === 'max') {
            if (sa < A0) return;
            A[i] = sa;
            if (C) { C[j] = clamp(col[0] + tv, 0, 255) * sa; C[j + 1] = clamp(col[1] + tv, 0, 255) * sa; C[j + 2] = clamp(col[2] + tv, 0, 255) * sa; }
          } else if (build === 'add') {
            A[i] = A0 + sa;
            if (C) { C[j] += clamp(col[0] + tv, 0, 255) * sa; C[j + 1] += clamp(col[1] + tv, 0, 255) * sa; C[j + 2] += clamp(col[2] + tv, 0, 255) * sa; }
          } else {
            A[i] = A0 + sa * (1 - A0);
            if (C) { const k = 1 - sa; C[j] = C[j] * k + clamp(col[0] + tv, 0, 255) * sa; C[j + 1] = C[j + 1] * k + clamp(col[1] + tv, 0, 255) * sa; C[j + 2] = C[j + 2] * k + clamp(col[2] + tv, 0, 255) * sa; }
          }
          if (Hh) Hh[i] += ((tip ? 0.35 + 0.65 * tone : a) * a - Hh[i]) * sa;
        });
      });
    }
    // post effects on coverage
    let Af = A;
    if (b.wet > 0 || b.bleed > 0) {
      let S = A;
      if (b.bleed > 0) S = boxBlur(A, bw, bh, Math.max(1, Math.round(b.bleed)), 2);
      const rr = Math.max(2, Math.round(b.size * 0.08));
      const Ab = b.wet > 0 ? boxBlur(S, bw, bh, rr, 2) : null;
      Af = new Float32Array(A.length);
      for (let i = 0; i < A.length; i++) {
        let v = S[i];
        if (Ab) v = v * (1 + b.wet * 2.2 * Math.max(0, v - Ab[i]));
        Af[i] = Math.min(1, v);
      }
    }
    if (b.granul > 0 || b.bloom > 0) {
      if (Af === A) Af = Float32Array.from(A);
      require('./media').waterFx(Af, bw, bh, bx, by, b, ctx);
    }
    if (b.pattern !== 'none' || b.levels > 0 || b.dither > 0 || !b.aa) {
      if (Af === A) Af = Float32Array.from(A);
      postProcess(Af, bw, bh, bx, by, b, cx0, cy0);
    }
    ctx.beforeWrite(bb);
    const op = b.opacity;
    const sh = Hh ? Hh : null, k = b.relief * 3.2;
    for (let j = 0; j < bh; j++) {
      for (let i = 0; i < bw; i++) {
        const q = j * bw + i, a0 = Math.min(1, Af[q]);
        if (a0 <= 0.002) continue;
        let sa = a0 * op;
        const gi = (by + j) * W + bx + i;
        if (sel) sa *= sel[gi] / 255;
        if (sa <= 0.001) continue;
        const o = gi * 4;
        if (erase) { if (!ctx.alphaLock) dc[o + 3] = dc[o + 3] * (1 - sa); continue; }
        const aa = A[q] > 0 ? A[q] : 1;
        let r = C[q * 3] / aa, g = C[q * 3 + 1] / aa, bl = C[q * 3 + 2] / aa;
        if (sh) {
          const hl = i > 0 ? sh[q - 1] : sh[q], hr = i < bw - 1 ? sh[q + 1] : sh[q], hu = j > 0 ? sh[q - bw] : sh[q], hd = j < bh - 1 ? sh[q + bw] : sh[q];
          const s = clamp((hl - hr + hu - hd) * k, -0.6, 0.6);
          if (s > 0) { r += (255 - r) * s; g += (255 - g) * s; bl += (255 - bl) * s; } else { r += r * s; g += g * s; bl += bl * s; }
        }
        if (ctx.alphaLock) { const a0d = dc[o + 3]; if (a0d === 0) continue; blendPixel(dc, o, r, g, bl, sa, b.blend); dc[o + 3] = a0d; }
        else blendPixel(dc, o, r, g, bl, sa, b.blend);
      }
    }
    return { bbox: bb, dabs };
  }
  // ---------- direct mode ----------
  const Wf = new Float32Array(bw * bh * 4), T = new Uint8Array(bw * bh);
  for (let j = 0; j < bh; j++) for (let i = 0; i < bw; i++) {
    const o = ((by + j) * W + bx + i) * 4, q = (j * bw + i) * 4, a = ctx.data[o + 3] / 255;
    Wf[q] = ctx.data[o] * a; Wf[q + 1] = ctx.data[o + 1] * a; Wf[q + 2] = ctx.data[o + 2] * a; Wf[q + 3] = a;
  }
  let pick = Wf;
  if (b.sample === 'all' && ctx.flatten && (b.mode === 'mix' || b.mode === 'smudge')) {
    const f = ctx.flatten(bb);
    pick = new Float32Array(bw * bh * 4);
    for (let q = 0; q < bw * bh; q++) { const a = f[q * 4 + 3] / 255; pick[q * 4] = f[q * 4] * a; pick[q * 4 + 1] = f[q * 4 + 1] * a; pick[q * 4 + 2] = f[q * 4 + 2] * a; pick[q * 4 + 3] = a; }
  }
  let carried = [base[0], base[1], base[2]], carried4 = null;
  const tmp = [0, 0, 0], toneAmt = b.tone * 140;
  const mode = b.mode;
  const kr = clamp(Math.round(b.size * 0.08), 1, 4);
  for (const it of items) {
    dabs += walk(b, it, rng, P, (d) => {
      setD(d);
      if (mode === 'mix' || mode === 'smudge') {
        let sw = 0, sa = 0, sr = 0, sg = 0, sb = 0;
        dabPixels(D, bx, by, bw, bh, (i, a) => { const q = i * 4; sw += a; sa += a * pick[q + 3]; sr += a * pick[q]; sg += a * pick[q + 1]; sb += a * pick[q + 2]; });
        if (mode === 'mix') {
          const ca = sw > 0 ? sa / sw : 0;
          if (sa > 0.02 * sw && b.load < 1) {
            const kk = (1 - b.load) * Math.min(1, ca * 1.5);
            const m = mixPaint(carried, [sr / sa, sg / sa, sb / sa], kk, tmp);
            carried = [m[0], m[1], m[2]];
          }
          if (b.reload > 0) { carried[0] = lerp(carried[0], base[0], b.reload); carried[1] = lerp(carried[1], base[1], b.reload); carried[2] = lerp(carried[2], base[2], b.reload); }
          const col = dabColor(d);
          if (P.colorDyn) { carried[0] = lerp(carried[0], col[0], 0.5); carried[1] = lerp(carried[1], col[1], 0.5); carried[2] = lerp(carried[2], col[2], 0.5); }
          const mixAmt = b.mix * 0.75;
          dabPixels(D, bx, by, bw, bh, (i, a, tone, x, y, u, v) => {
            let s = a * d.alpha * b.opacity;
            if (G) s *= grainMul(i, d.p);
            if (P.shade) s *= shadeMul(u, v, x, y);
            if (s <= 0.0005) return;
            const q = i * 4, A0 = Wf[q + 3];
            const tv = toneAmt ? (tone - 0.5) * toneAmt : 0;
            let cr = carried[0] + tv, cg = carried[1] + tv, cb = carried[2] + tv;
            if (mixAmt > 0 && A0 > 0.01) { const pa = pick[q + 3], mm = mixAmt * Math.min(1, pa * 1.2); if (pa > 0.01) { cr = lerp(cr, pick[q] / pa, mm); cg = lerp(cg, pick[q + 1] / pa, mm); cb = lerp(cb, pick[q + 2] / pa, mm); } }
            cr = clamp(cr, 0, 255); cg = clamp(cg, 0, 255); cb = clamp(cb, 0, 255);
            const k = 1 - s;
            Wf[q] = Wf[q] * k + cr * s; Wf[q + 1] = Wf[q + 1] * k + cg * s; Wf[q + 2] = Wf[q + 2] * k + cb * s; Wf[q + 3] = A0 * k + s;
            T[i] = 1;
          });
        } else { // smudge
          const mr = sw > 0 ? sr / sw : 0, mg = sw > 0 ? sg / sw : 0, mb = sw > 0 ? sb / sw : 0, ma = sw > 0 ? sa / sw : 0;
          if (!carried4) carried4 = [mr, mg, mb, ma];
          const c4 = carried4;
          dabPixels(D, bx, by, bw, bh, (i, a) => {
            const s = a * d.alpha * b.smudge;
            if (s <= 0.0005) return;
            const q = i * 4, k = 1 - s;
            Wf[q] = Wf[q] * k + c4[0] * s; Wf[q + 1] = Wf[q + 1] * k + c4[1] * s; Wf[q + 2] = Wf[q + 2] * k + c4[2] * s; Wf[q + 3] = Wf[q + 3] * k + c4[3] * s;
            T[i] = 1;
          });
          c4[0] = lerp(mr, c4[0], b.length); c4[1] = lerp(mg, c4[1], b.length); c4[2] = lerp(mb, c4[2], b.length); c4[3] = lerp(ma, c4[3], b.length);
        }
        return;
      }
      // local filter brushes
      dabPixels(D, bx, by, bw, bh, (i, a, tone, x, y, u, v) => {
        let s = a * d.alpha * b.opacity;
        if (G) s *= grainMul(i, d.p);
        if (P.shade) s *= shadeMul(u, v, x, y);
        if (s <= 0.0005) return;
        const q = i * 4;
        if (mode === 'blur' || mode === 'sharpen') {
          let sr = 0, sg = 0, sb = 0, sa = 0, n = 0;
          const lx = x - bx, ly = y - by;
          for (let yy = Math.max(0, ly - kr); yy <= Math.min(bh - 1, ly + kr); yy++) for (let xx = Math.max(0, lx - kr); xx <= Math.min(bw - 1, lx + kr); xx++) { const p = (yy * bw + xx) * 4; sr += Wf[p]; sg += Wf[p + 1]; sb += Wf[p + 2]; sa += Wf[p + 3]; n++; }
          sr /= n; sg /= n; sb /= n; sa /= n;
          if (mode === 'blur') { Wf[q] = lerp(Wf[q], sr, s); Wf[q + 1] = lerp(Wf[q + 1], sg, s); Wf[q + 2] = lerp(Wf[q + 2], sb, s); Wf[q + 3] = lerp(Wf[q + 3], sa, s); }
          else { const kk = s * 1.2; Wf[q] = clamp(Wf[q] + (Wf[q] - sr) * kk, 0, 255 * Wf[q + 3]); Wf[q + 1] = clamp(Wf[q + 1] + (Wf[q + 1] - sg) * kk, 0, 255 * Wf[q + 3]); Wf[q + 2] = clamp(Wf[q + 2] + (Wf[q + 2] - sb) * kk, 0, 255 * Wf[q + 3]); }
        } else {
          const A0 = Wf[q + 3];
          if (A0 <= 0.001) return;
          let r = Wf[q] / A0, g = Wf[q + 1] / A0, bl = Wf[q + 2] / A0;
          if (mode === 'dodge') { r += (255 - r) * s; g += (255 - g) * s; bl += (255 - bl) * s; }
          else if (mode === 'burn') { r *= 1 - s; g *= 1 - s; bl *= 1 - s; }
          else { const l = lum(r, g, b === undefined ? 0 : bl), f = mode === 'saturate' ? 1 + s : 1 - s; r = clamp(l + (r - l) * f, 0, 255); g = clamp(l + (g - l) * f, 0, 255); bl = clamp(l + (bl - l) * f, 0, 255); }
          Wf[q] = clamp(r, 0, 255) * A0; Wf[q + 1] = clamp(g, 0, 255) * A0; Wf[q + 2] = clamp(bl, 0, 255) * A0;
        }
        T[i] = 1;
      });
    });
  }
  ctx.beforeWrite(bb);
  for (let j = 0; j < bh; j++) for (let i = 0; i < bw; i++) {
    const q0 = j * bw + i;
    if (!T[q0]) continue;
    const gi = (by + j) * W + bx + i, o = gi * 4, q = q0 * 4;
    const m = sel ? sel[gi] / 255 : 1;
    if (m <= 0) continue;
    const oa = dc[o + 3] / 255, or = dc[o] * oa, og = dc[o + 1] * oa, ob = dc[o + 2] * oa;
    let fa = oa + (Wf[q + 3] - oa) * m, fr = or + (Wf[q] - or) * m, fg = og + (Wf[q + 1] - og) * m, fb = ob + (Wf[q + 2] - ob) * m;
    if (ctx.alphaLock) { if (oa === 0) continue; if (fa <= 0.001) continue; dc[o] = fr / fa; dc[o + 1] = fg / fa; dc[o + 2] = fb / fa; continue; }
    if (fa <= 0.0005) { dc[o + 3] = 0; continue; }
    dc[o] = fr / fa; dc[o + 1] = fg / fa; dc[o + 2] = fb / fa; dc[o + 3] = fa * 255;
  }
  return { bbox: bb, dabs };
}
module.exports = { paintStrokes, boxBlur, dabPixels, walk, prepare, DIRECT, evalStops };
