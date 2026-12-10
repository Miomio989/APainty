'use strict';
// Geometry input: point lists, SVG path data, Catmull-Rom smoothing, arclength-parameterised strokes, pressure profiles.
const { clamp, smoothstep, fail } = require('./util');

function nums(str) {
  const m = String(str).match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g);
  return m ? m.map(Number) : [];
}
/** "x,y[,p] x,y[,p] ..." or flat "x y x y" -> [{x,y,p}] (p = NaN if absent). */
const COORD_LIMIT = 100000;
function parsePoints(str) {
  str = String(str).trim();
  const out = [];
  if (!str) fail('empty point list');
  if (str.includes(',') && /[\s;|]/.test(str.replace(/,\s*/g, ',').trim()) || (str.includes(',') && str.split(",").length <= 3 && !/\s/.test(str.replace(/,\s*/g, ',')))) {
    for (const tok of str.replace(/,\s+/g, ',').split(/[\s;|]+/).filter(Boolean)) {
      const n = nums(tok);
      if (n.length < 2) fail(`bad point '${tok}' (expected x,y or x,y,pressure)`);
      out.push({ x: n[0], y: n[1], p: n.length > 2 ? n[2] : NaN });
    }
  } else {
    const n = nums(str);
    if (n.length % 2) fail('odd number of coordinates in point list');
    for (let i = 0; i < n.length; i += 2) out.push({ x: n[i], y: n[i + 1], p: NaN });
  }
  for (const p of out) if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) fail('non-finite coordinate');
  for (const p of out) if (Math.abs(p.x) > COORD_LIMIT || Math.abs(p.y) > COORD_LIMIT) fail(`coordinate ${p.x},${p.y} is out of range (|v| <= ${COORD_LIMIT}); canvas max is 16384px`);
  return out;
}

function arcPoints(x1, y1, rx, ry, phiDeg, fa, fs, x2, y2, out) {
  if (rx === 0 || ry === 0) { out.push([x2, y2]); return; }
  rx = Math.abs(rx); ry = Math.abs(ry);
  const phi = (phiDeg * Math.PI) / 180, c = Math.cos(phi), s = Math.sin(phi);
  const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
  const x1p = c * dx + s * dy, y1p = -s * dx + c * dy;
  const lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lam > 1) { rx *= Math.sqrt(lam); ry *= Math.sqrt(lam); }
  const num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p, den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
  let co = den === 0 ? 0 : Math.sqrt(Math.max(0, num / den));
  if (fa === fs) co = -co;
  const cxp = (co * rx * y1p) / ry, cyp = (-co * ry * x1p) / rx;
  const cx = c * cxp - s * cyp + (x1 + x2) / 2, cy = s * cxp + c * cyp + (y1 + y2) / 2;
  const ang = (ux, uy, vx, vy) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  const th1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dth = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!fs && dth > 0) dth -= 2 * Math.PI; else if (fs && dth < 0) dth += 2 * Math.PI;
  const n = clamp(Math.ceil((Math.abs(dth) * Math.max(rx, ry)) / 2), 4, 600);
  for (let i = 1; i <= n; i++) {
    const t = th1 + (dth * i) / n;
    out.push([c * rx * Math.cos(t) - s * ry * Math.sin(t) + cx, s * rx * Math.cos(t) + c * ry * Math.sin(t) + cy]);
  }
}
/** Parse SVG path data into flattened subpaths: [{pts:[[x,y],...], closed}] */
function parseSvgPath(d) {
  const toks = String(d).match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g);
  if (!toks) fail('empty path data');
  const subs = [];
  let cur = null, x = 0, y = 0, sx = 0, sy = 0, cmd = '', i = 0, lc = null, lq = null;
  const num = () => { const t = toks[i++]; if (t === undefined || /^[a-zA-Z]$/.test(t)) fail(`path: expected number near '${t === undefined ? 'end' : t}'`); return parseFloat(t); };
  const flag = () => { const t = toks[i++]; if (t === undefined) fail('path: bad arc flag'); if (t === '0' || t === '1') return +t; return fail('path: bad arc flag'); };
  const start = (px, py) => { cur = { pts: [[px, py]], closed: false }; subs.push(cur); };
  while (i < toks.length) {
    if (/^[a-zA-Z]$/.test(toks[i])) cmd = toks[i++];
    else if (!cmd) fail('path must start with M');
    const rel = cmd === cmd.toLowerCase(), C = cmd.toUpperCase();
    if (C === 'Z') { if (cur) { cur.closed = true; x = sx; y = sy; } lc = lq = null; continue; }
    if (C === 'M') {
      const nx = num() + (rel ? x : 0), ny = num() + (rel ? y : 0);
      x = sx = nx; y = sy = ny; start(x, y); cmd = rel ? 'l' : 'L'; lc = lq = null; continue;
    }
    if (!cur) start(x, y);
    if (C === 'L') { x = num() + (rel ? x : 0); y = num() + (rel ? y : 0); cur.pts.push([x, y]); lc = lq = null; }
    else if (C === 'H') { x = num() + (rel ? x : 0); cur.pts.push([x, y]); lc = lq = null; }
    else if (C === 'V') { y = num() + (rel ? y : 0); cur.pts.push([x, y]); lc = lq = null; }
    else if (C === 'C' || C === 'S') {
      let x1, y1;
      if (C === 'C') { x1 = num() + (rel ? x : 0); y1 = num() + (rel ? y : 0); }
      else if (lc) { x1 = 2 * x - lc[0]; y1 = 2 * y - lc[1]; } else { x1 = x; y1 = y; }
      const x2 = num() + (rel ? x : 0), y2 = num() + (rel ? y : 0), x3 = num() + (rel ? x : 0), y3 = num() + (rel ? y : 0);
      const len = Math.hypot(x1 - x, y1 - y) + Math.hypot(x2 - x1, y2 - y1) + Math.hypot(x3 - x2, y3 - y2);
      const n = clamp(Math.ceil(len / 1.5), 6, 500);
      for (let k = 1; k <= n; k++) {
        const t = k / n, u = 1 - t;
        cur.pts.push([u * u * u * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3, u * u * u * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3]);
      }
      lc = [x2, y2]; lq = null; x = x3; y = y3;
    } else if (C === 'Q' || C === 'T') {
      let x1, y1;
      if (C === 'Q') { x1 = num() + (rel ? x : 0); y1 = num() + (rel ? y : 0); }
      else if (lq) { x1 = 2 * x - lq[0]; y1 = 2 * y - lq[1]; } else { x1 = x; y1 = y; }
      const x2 = num() + (rel ? x : 0), y2 = num() + (rel ? y : 0);
      const len = Math.hypot(x1 - x, y1 - y) + Math.hypot(x2 - x1, y2 - y1);
      const n = clamp(Math.ceil(len / 1.5), 5, 400);
      for (let k = 1; k <= n; k++) { const t = k / n, u = 1 - t; cur.pts.push([u * u * x + 2 * u * t * x1 + t * t * x2, u * u * y + 2 * u * t * y1 + t * t * y2]); }
      lq = [x1, y1]; lc = null; x = x2; y = y2;
    } else if (C === 'A') {
      const rx = num(), ry = num(), rot = num(), fa = flag(), fs = flag();
      const ex = num() + (rel ? x : 0), ey = num() + (rel ? y : 0);
      arcPoints(x, y, rx, ry, rot, fa, fs, ex, ey, cur.pts); x = ex; y = ey; lc = lq = null;
    } else fail(`path: unsupported command '${cmd}'`);
  }
  for (const s of subs) if (s.closed) s.pts.push([s.pts[0][0], s.pts[0][1]]);
  return subs;
}
/** Uniform Catmull-Rom through vertices [{x,y,p}] -> dense vertex list (pressure interpolated linearly). */
function catmull(P) {
  if (P.length < 3) return P.slice();
  const out = [P[0]];
  for (let i = 0; i < P.length - 1; i++) {
    const p0 = P[Math.max(0, i - 1)], p1 = P[i], p2 = P[i + 1], p3 = P[Math.min(P.length - 1, i + 2)];
    const len = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    const n = clamp(Math.ceil(len / 1.5), 2, 300);
    for (let k = 1; k <= n; k++) {
      const t = k / n, t2 = t * t, t3 = t2 * t;
      const f = (a, b, c, d) => 0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
      out.push({ x: f(p0.x, p1.x, p2.x, p3.x), y: f(p0.y, p1.y, p2.y, p3.y), p: Number.isNaN(p1.p) || Number.isNaN(p2.p) ? NaN : p1.p + (p2.p - p1.p) * t, sp: p1.sp === undefined || p2.sp === undefined ? undefined : p1.sp + (p2.sp - p1.sp) * t });
    }
  }
  return out;
}
/** Pen speed per input vertex from point spacing (constant sampling rate => denser points = slower). 0.5 = average. */
function annotateSpeed(v) {
  const n = v.length;
  if (n < 2) { for (const q of v) q.sp = 0.5; return v; }
  const seg = []; let sum = 0;
  for (let i = 0; i < n - 1; i++) { const d = Math.hypot(v[i + 1].x - v[i].x, v[i + 1].y - v[i].y); seg.push(d); sum += d; }
  const mean = sum / seg.length || 1;
  for (let i = 0; i < n; i++) {
    const a = i > 0 ? seg[i - 1] : seg[0], b = i < n - 1 ? seg[i] : seg[n - 2];
    v[i].sp = clamp(((a + b) / 2 / mean) * 0.5, 0, 1);
  }
  return v;
}
/** Stabilise a dense polyline: gaussian smoothing over arclength (sigma px), endpoints pinned. Keeps pressure/speed. */
function smoothVerts(v, sigma) {
  const n = v.length;
  if (n < 3 || !(sigma > 0.3)) return v;
  const cum = new Float64Array(n);
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + Math.hypot(v[i].x - v[i - 1].x, v[i].y - v[i - 1].y);
  const out = new Array(n), reach = sigma * 2.6;
  for (let i = 0; i < n; i++) {
    const edge = Math.min(cum[i], cum[n - 1] - cum[i]);
    if (edge < 1e-6) { out[i] = v[i]; continue; }
    const sg = Math.min(sigma, edge / 1.5 + 0.01); // shrink the kernel near the ends so they stay put
    let sw = 0, sx = 0, sy = 0;
    for (let j = i; j >= 0 && cum[i] - cum[j] <= reach; j--) { const w = Math.exp(-0.5 * ((cum[i] - cum[j]) / sg) ** 2); sw += w; sx += w * v[j].x; sy += w * v[j].y; }
    for (let j = i + 1; j < n && cum[j] - cum[i] <= reach; j++) { const w = Math.exp(-0.5 * ((cum[j] - cum[i]) / sg) ** 2); sw += w; sx += w * v[j].x; sy += w * v[j].y; }
    out[i] = { x: sx / sw, y: sy / sw, p: v[i].p, sp: v[i].sp };
  }
  return out;
}
/** Named or numeric pressure profile -> f(t in 0..1) */
function profile(spec) {
  if (spec == null || spec === '') return null;
  const s = String(spec).trim().toLowerCase();
  const named = {
    flat: () => 1,
    bell: (t) => Math.sin(Math.PI * t) * 0.9 + 0.1,
    rise: (t) => 0.1 + 0.9 * t,
    fall: (t) => 1 - 0.9 * t,
    natural: (t) => (0.3 + 0.7 * smoothstep(0, 0.18, t)) * (0.35 + 0.65 * smoothstep(0, 0.28, 1 - t)),
    pulse: (t) => 0.55 + 0.45 * Math.sin(t * Math.PI * 6),
    // Japanese "iri-nuki" (入り抜き): sharp entry, full body, long tapering exit - the typical anime line art stroke
    nuki: (t) => (0.12 + 0.88 * Math.pow(smoothstep(0, 0.1, t), 0.7)) * (0.06 + 0.94 * Math.pow(smoothstep(0, 0.55, 1 - t), 1.3)),
    // soft entry and exit, heavier in the middle (G-pen "kabura"-style hair strands)
    swell: (t) => 0.2 + 0.8 * Math.pow(Math.sin(Math.PI * Math.min(1, Math.max(0, t))), 0.6),
  };
  if (named[s]) return named[s];
  const v = nums(s);
  if (!v.length) fail(`bad pressure '${spec}' (use flat|bell|rise|fall|natural|pulse or list like 0.2,1,0.3)`);
  if (v.length === 1) return () => v[0];
  return (t) => { const f = clamp(t, 0, 1) * (v.length - 1), i = Math.min(v.length - 2, Math.floor(f)); return v[i] + (v[i + 1] - v[i]) * (f - i); };
}
/** Arclength-parameterised polyline with per-vertex pressure (NaN where unspecified). */
class Stroke {
  constructor(verts, opts) {
    opts = opts || {};
    const v = [];
    for (const q of verts) { const l = v[v.length - 1]; if (!l || Math.hypot(q.x - l.x, q.y - l.y) > 1e-6) v.push({ x: q.x, y: q.y, p: q.p, sp: q.sp }); else if (!Number.isNaN(q.p)) l.p = q.p; }
    this.n = v.length;
    this.xs = new Float64Array(v.length); this.ys = new Float64Array(v.length); this.cum = new Float64Array(v.length);
    for (let i = 0; i < v.length; i++) { this.xs[i] = v[i].x; this.ys[i] = v[i].y; if (i) this.cum[i] = this.cum[i - 1] + Math.hypot(v[i].x - v[i - 1].x, v[i].y - v[i - 1].y); }
    this.total = this.n ? this.cum[this.n - 1] : 0;
    this.sps = new Float64Array(v.length); this.hasSp = v.some((q) => q.sp !== undefined);
    for (let i = 0; i < v.length; i++) this.sps[i] = v[i].sp === undefined ? 0.5 : v[i].sp;
    // fill pressure
    const known = v.map((q, i) => (Number.isNaN(q.p) ? -1 : i)).filter((i) => i >= 0);
    this.hasP = known.length > 0;
    this.ps = new Float64Array(v.length);
    if (known.length) {
      for (let i = 0; i < v.length; i++) {
        let a = -1, b = -1;
        for (const k of known) { if (k <= i) a = k; if (k >= i) { b = k; break; } }
        if (a < 0) this.ps[i] = v[b].p; else if (b < 0 || a === b) this.ps[i] = v[a].p;
        else this.ps[i] = v[a].p + (v[b].p - v[a].p) * ((this.cum[i] - this.cum[a]) / (this.cum[b] - this.cum[a]));
      }
    }
    this.prof = opts.profile || null;
    this.defaultP = opts.defaultP == null ? 1 : opts.defaultP;
    this.seg = 0;
  }
  at(s) {
    const n = this.n;
    if (n === 1) return [this.xs[0], this.ys[0], this._p(0, 0, 0)];
    s = clamp(s, 0, this.total);
    if (s < this.cum[this.seg]) this.seg = 0;
    while (this.seg < n - 2 && this.cum[this.seg + 1] < s) this.seg++;
    const i = this.seg, d = this.cum[i + 1] - this.cum[i], f = d > 0 ? (s - this.cum[i]) / d : 0;
    return [this.xs[i] + (this.xs[i + 1] - this.xs[i]) * f, this.ys[i] + (this.ys[i + 1] - this.ys[i]) * f, this._p(i, f, s)];
  }
  /** pen speed 0..1 at arclength s (derived from the spacing of the input points; 0.5 = uniform sampling). Call after at(s). */
  speedAt(s) { if (this.n === 1) return this.sps[0]; const i = this.seg, j = Math.min(this.n - 1, i + 1), d = this.cum[j] - this.cum[i], f = d > 0 ? clamp((s - this.cum[i]) / d, 0, 1) : 0; return this.sps[i] + (this.sps[j] - this.sps[i]) * f; }
  _p(i, f, s) {
    if (this.hasP) return this.ps[i] + ((this.ps[Math.min(this.n - 1, i + 1)] - this.ps[i]) * f);
    if (this.prof) return this.prof(this.total > 0 ? s / this.total : 0.5);
    return this.defaultP;
  }
  /** direction (radians) around arclength s using +-L window */
  dir(s, L) {
    const a = this.at(Math.max(0, s - L)), b = this.at(Math.min(this.total, s + L));
    const dx = b[0] - a[0], dy = b[1] - a[1];
    return dx === 0 && dy === 0 ? 0 : Math.atan2(dy, dx);
  }
  bounds() {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < this.n; i++) { x0 = Math.min(x0, this.xs[i]); x1 = Math.max(x1, this.xs[i]); y0 = Math.min(y0, this.ys[i]); y1 = Math.max(y1, this.ys[i]); }
    return [x0, y0, x1, y1];
  }
}
/** Reject absurd coordinates early (they would otherwise create billions of dabs). */
function checkRange(pts) { for (const q of pts) { const x = Array.isArray(q) ? q[0] : q.x, y = Array.isArray(q) ? q[1] : q.y; if (!(Math.abs(x) <= COORD_LIMIT && Math.abs(y) <= COORD_LIMIT)) fail(`coordinate ${x},${y} is out of range (|v| <= ${COORD_LIMIT}); canvas max is 16384px`); } }
module.exports = { annotateSpeed, smoothVerts, checkRange, nums, parsePoints, parseSvgPath, catmull, profile, Stroke, arcPoints };
