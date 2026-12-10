'use strict';
// Procreate-style helpers: QuickShape recognition, drawing-guide snapping, colour harmony, pixel text font.
const { fail, clamp } = require('./util');
const { rgb2hsl, hsl2rgb, toHex } = require('./color');

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
function pathLen(p) { let l = 0; for (let i = 1; i < p.length; i++) l += dist(p[i - 1], p[i]); return l; }
function dpSimplify(p, eps) { // Douglas-Peucker on an open polyline
  if (p.length < 3) return p.slice();
  const a = p[0], z = p[p.length - 1], dx = z.x - a.x, dy = z.y - a.y, len = Math.hypot(dx, dy) || 1e-9;
  let mi = -1, md = 0;
  for (let i = 1; i < p.length - 1; i++) { const d = Math.abs((p[i].x - a.x) * dy - (p[i].y - a.y) * dx) / len; if (d > md) { md = d; mi = i; } }
  if (md <= eps) return [a, z];
  return dpSimplify(p.slice(0, mi + 1), eps).slice(0, -1).concat(dpSimplify(p.slice(mi), eps));
}
function dpClosed(p, eps) { // ring: p[0] == p[last]; split at the farthest vertex so DP is well defined
  let f = 1, fd = -1; for (let i = 1; i < p.length - 1; i++) { const d = dist(p[0], p[i]); if (d > fd) { fd = d; f = i; } }
  return dpSimplify(p.slice(0, f + 1), eps).slice(0, -1).concat(dpSimplify(p.slice(f), eps));
}
function fitCircle(p) { // Kasa algebraic fit
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, sz = 0, sxz = 0, syz = 0; const n = p.length;
  for (const q of p) { const z = q.x * q.x + q.y * q.y; sx += q.x; sy += q.y; sxx += q.x * q.x; syy += q.y * q.y; sxy += q.x * q.y; sz += z; sxz += q.x * z; syz += q.y * z; }
  const A = [[sxx, sxy, sx], [sxy, syy, sy], [sx, sy, n]], B = [sxz, syz, sz];
  const det = (m) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
  const D = det(A); if (Math.abs(D) < 1e-9) return null;
  const col = (k) => A.map((r, i) => r.map((v, j) => (j === k ? B[i] : v))), a = det(col(0)) / D, b = det(col(1)) / D, c = det(col(2)) / D;
  const cx = a / 2, cy = b / 2, r2 = c + cx * cx + cy * cy; if (r2 <= 0) return null;
  return { cx, cy, r: Math.sqrt(r2) };
}
const ellipsePts = (cx, cy, rx, ry, rot, n = 96) => Array.from({ length: n + 1 }, (_, i) => { const t = (i / n) * Math.PI * 2, x = Math.cos(t) * rx, y = Math.sin(t) * ry; return { x: cx + x * Math.cos(rot) - y * Math.sin(rot), y: cy + x * Math.sin(rot) + y * Math.cos(rot) }; });

/** Recognise a rough hand-drawn path and return clean geometry. kind: auto|line|arc|ellipse|circle|rect|polygon|triangle */
function recognize(p, kind, closeHint) {
  if (p.length < 2) fail('quickshape needs at least 2 points');
  { const L0 = pathLen(p), step = Math.max(1, L0 / 90), q = [p[0]]; // keep the given corner points, add evenly spaced ones between
    for (let i = 1; i < p.length; i++) { const a = p[i - 1], b = p[i], n = Math.floor(dist(a, b) / step); for (let k = 1; k <= n; k++) q.push({ x: a.x + ((b.x - a.x) * k) / (n + 1), y: a.y + ((b.y - a.y) * k) / (n + 1) }); q.push(b); }
    p = q; }
  const L = pathLen(p) || 1e-9, xs = p.map((q) => q.x), ys = p.map((q) => q.y);
  const bx0 = Math.min(...xs), bx1 = Math.max(...xs), by0 = Math.min(...ys), by1 = Math.max(...ys), D = Math.hypot(bx1 - bx0, by1 - by0) || 1;
  const closed = closeHint !== undefined ? closeHint : dist(p[0], p[p.length - 1]) < 0.15 * L;
  kind = (kind || 'auto').toLowerCase();
  const line = () => ({ pts: [p[0], p[p.length - 1]], info: `line ${Math.round(dist(p[0], p[p.length - 1]))}px` });
  if (kind === 'line') return line();
  if (!closed && kind !== 'ellipse' && kind !== 'circle' && kind !== 'rect' && kind !== 'polygon' && kind !== 'triangle') {
    const a = p[0], z = p[p.length - 1], chord = dist(a, z) || 1e-9;
    let dev = 0; for (const q of p) dev = Math.max(dev, Math.abs((q.x - a.x) * (z.y - a.y) - (q.y - a.y) * (z.x - a.x)) / chord);
    if (kind === 'auto' && dev < 0.06 * chord) return line();
    const c = fitCircle(p);
    let res = 9;
    if (c) { res = 0; for (const q of p) res += (Math.hypot(q.x - c.cx, q.y - c.cy) - c.r) ** 2; res = Math.sqrt(res / p.length) / c.r; }
    const asArc = () => {
      const a0 = Math.atan2(a.y - c.cy, a.x - c.cx); let sweep = 0, prev = a0;
      for (const q of p) { let ang = Math.atan2(q.y - c.cy, q.x - c.cx), d = ang - prev; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; sweep += d; prev = ang; }
      const n = Math.max(8, Math.ceil((Math.abs(sweep) * c.r) / 3));
      return { pts: Array.from({ length: n + 1 }, (_, i) => ({ x: c.cx + c.r * Math.cos(a0 + (sweep * i) / n), y: c.cy + c.r * Math.sin(a0 + (sweep * i) / n) })), info: `arc r=${Math.round(c.r)} centre=${Math.round(c.cx)},${Math.round(c.cy)} sweep=${Math.round((sweep * 180) / Math.PI)}deg` };
    };
    if (c && (kind === 'arc' || (kind === 'auto' && res < 0.03 && c.r < 8 * D))) return asArc();
    if (kind === 'auto') {
      const sp = dpSimplify(p, 0.04 * D);
      if (sp.length >= 3 && sp.length <= 8) {
        let sharp = true;
        for (let i = 1; i < sp.length - 1; i++) { const a1 = Math.atan2(sp[i].y - sp[i - 1].y, sp[i].x - sp[i - 1].x), a2 = Math.atan2(sp[i + 1].y - sp[i].y, sp[i + 1].x - sp[i].x); let d = Math.abs(a2 - a1); if (d > Math.PI) d = 2 * Math.PI - d; if (d < 0.6) sharp = false; }
        if (sharp) return { pts: sp, info: `polyline ${sp.length - 1} segments` };
      }
      if (c && res < 0.07 && c.r < 8 * D) return asArc();
    }
    return { pts: p, info: 'free curve (no shape recognised)' };
  }
  // closed shapes
  const ring = p.slice(); ring.push(p[0]);
  const tight = dpClosed(ring, 0.025 * D);
  let long = 0; for (let i = 1; i < tight.length; i++) { const l = dist(tight[i - 1], tight[i]); if (l > 0.11 * L) long += l; }
  const polyLike = kind === 'rect' || kind === 'polygon' || kind === 'triangle' || (kind === 'auto' && long / L > 0.75);
  if (polyLike) {
    let V = dpClosed(ring, 0.04 * D); V = V.slice(0, -1);
    if (kind === 'triangle') V = dpClosed(ring, 0.1 * D).slice(0, -1).slice(0, 3);
    const closeV = (V2) => V2.concat([V2[0]]);
    if (V.length === 4 || kind === 'rect') {
      if (V.length !== 4) V = [{ x: bx0, y: by0 }, { x: bx1, y: by0 }, { x: bx1, y: by1 }, { x: bx0, y: by1 }];
      const ang = (i) => { const a = V[i], b = V[(i + 1) % 4], c = V[(i + 2) % 4]; const v1 = [a.x - b.x, a.y - b.y], v2 = [c.x - b.x, c.y - b.y]; return Math.acos(clamp((v1[0] * v2[0] + v1[1] * v2[1]) / (Math.hypot(...v1) * Math.hypot(...v2) || 1), -1, 1)); };
      const rect = [0, 1, 2, 3].every((i) => Math.abs(ang(i) - Math.PI / 2) < 0.3);
      if (rect || kind === 'rect') {
        const th = Math.atan2(V[1].y - V[0].y, V[1].x - V[0].x), tilt = Math.abs(((th * 180) / Math.PI) % 90);
        if (tilt < 9 || tilt > 81 || kind === 'rect') return { pts: closeV([{ x: bx0, y: by0 }, { x: bx1, y: by0 }, { x: bx1, y: by1 }, { x: bx0, y: by1 }]), info: `rectangle ${Math.round(bx1 - bx0)}x${Math.round(by1 - by0)} at ${Math.round(bx0)},${Math.round(by0)}` };
        return { pts: closeV(V), info: `rotated rectangle (${(th * 180 / Math.PI).toFixed(0)}deg)` };
      }
    }
    if (V.length >= 3 && V.length <= 10) return { pts: closeV(V), info: V.length === 3 ? 'triangle' : `polygon ${V.length} corners` };
  }
  // ellipse by principal axes
  const cx = (bx0 + bx1) / 2, cy = (by0 + by1) / 2;
  let mx = 0, my = 0; for (const q of p) { mx += q.x; my += q.y; } mx /= p.length; my /= p.length;
  let sxx = 0, syy = 0, sxy = 0; for (const q of p) { sxx += (q.x - mx) ** 2; syy += (q.y - my) ** 2; sxy += (q.x - mx) * (q.y - my); }
  let rot = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const cr = Math.cos(rot), sr = Math.sin(rot); let ua = 0, va = 0;
  for (const q of p) { ua = Math.max(ua, Math.abs((q.x - mx) * cr + (q.y - my) * sr)); va = Math.max(va, Math.abs(-(q.x - mx) * sr + (q.y - my) * cr)); }
  const rs = p.map((q) => Math.hypot((((q.x - mx) * cr + (q.y - my) * sr) / ua), ((-(q.x - mx) * sr + (q.y - my) * cr) / va))), mean = rs.reduce((s, v) => s + v, 0) / rs.length, sd = Math.sqrt(rs.reduce((s, v) => s + (v - mean) ** 2, 0) / rs.length) / mean;
  if (kind === 'ellipse' || kind === 'circle' || kind === 'auto' && sd < 0.2) {
    if (kind === 'circle' || Math.abs(ua - va) / Math.max(ua, va) < 0.12) { const r = (ua + va) / 2; return { pts: ellipsePts(mx, my, r, r, 0), info: `circle r=${Math.round(r)} centre=${Math.round(mx)},${Math.round(my)}` }; }
    if (Math.abs(Math.sin(2 * rot)) < 0.3) return { pts: ellipsePts(cx, cy, (bx1 - bx0) / 2, (by1 - by0) / 2, 0), info: `ellipse rx=${Math.round((bx1 - bx0) / 2)} ry=${Math.round((by1 - by0) / 2)} centre=${Math.round(cx)},${Math.round(cy)}` };
    return { pts: ellipsePts(mx, my, ua, va, rot), info: `ellipse rx=${Math.round(ua)} ry=${Math.round(va)} rot=${Math.round((rot * 180) / Math.PI)}deg centre=${Math.round(mx)},${Math.round(my)}` };
  }
  return { pts: ring, info: 'closed free curve (no shape recognised)' };
}

// ---------- drawing guides ----------
const GUIDES = ['grid', 'iso', 'persp'];
function guideDirs(g, a) {
  if (g.kind === 'grid') { const r = ((g.angle || 0) * Math.PI) / 180; return [r, r + Math.PI / 2]; }
  if (g.kind === 'iso') return [Math.PI / 2, Math.PI / 6, -Math.PI / 6];
  const d = (g.vps || []).map((v) => Math.atan2(v[1] - a.y, v[0] - a.x));
  if (d.length <= 2) d.push(Math.PI / 2);
  if (d.length === 2 && g.vps.length === 1) d.push(0);
  return d;
}
/** Assisted drawing: straighten a roughly straight stroke onto the nearest guide direction through its start. */
function assistSnap(v, g) {
  if (!g || !g.assist || v.length < 2) return v;
  const a = v[0], z = v[v.length - 1], dx = z.x - a.x, dy = z.y - a.y, len = Math.hypot(dx, dy);
  if (len < 3) return v;
  let dev = 0; for (const q of v) dev = Math.max(dev, Math.abs((q.x - a.x) * dy - (q.y - a.y) * dx) / len);
  if (dev > 0.25 * len) return v;
  const ang = Math.atan2(dy, dx); let best = null, bd = 9;
  for (const d of guideDirs(g, a)) { const df = Math.abs((((ang - d + Math.PI * 1.5) % Math.PI) + Math.PI) % Math.PI - Math.PI / 2); if (df < bd) { bd = df; best = d; } }
  const ux = Math.cos(best), uy = Math.sin(best);
  return v.map((q) => { const t = (q.x - a.x) * ux + (q.y - a.y) * uy; return { x: a.x + ux * t, y: a.y + uy * t, p: q.p, sp: q.sp }; });
}
/** Guide line segments inside rect for the view overlay: [[x1,y1,x2,y2],...] */
function guideLines(g, W, H) {
  const out = [], big = W + H;
  if (g.kind === 'grid') { const s = Math.max(2, g.size || 64); for (let x = 0; x <= W; x += s) out.push([x, 0, x, H]); for (let y = 0; y <= H; y += s) out.push([0, y, W, y]); }
  else if (g.kind === 'iso') { const s = Math.max(4, g.size || 64), dx = s * Math.sqrt(3), t = Math.tan(Math.PI / 6); for (let x = -H / t; x <= W + H / t; x += dx) { out.push([x, 0, x + H / t, H]); out.push([x, 0, x - H / t, H]); } for (let x = 0; x <= W; x += dx) out.push([x, 0, x, H]); }
  else if (g.kind === 'persp') for (const vp of g.vps || []) { const n = g.rays || 24; for (let i = 0; i < n; i++) { const t = (i / n) * Math.PI * 2; out.push([vp[0], vp[1], vp[0] + Math.cos(t) * big, vp[1] + Math.sin(t) * big]); } }
  return out;
}

// ---------- colour harmony ----------
const SCHEMES = { complementary: [0, 180], split: [0, 150, 210], splitcomplementary: [0, 150, 210], analogous: [-30, 0, 30], triadic: [0, 120, 240], tetradic: [0, 60, 180, 240], rectangle: [0, 60, 180, 240], square: [0, 90, 180, 270] };
function harmony(c, scheme, n) {
  const h = rgb2hsl(c.r, c.g, c.b);
  scheme = String(scheme || 'complementary').toLowerCase().replace(/[-_ ]/g, '');
  if (scheme === 'monochrome' || scheme === 'mono') { const k = n || 5; return Array.from({ length: k }, (_, i) => hex(hsl2rgb(h[0], h[1], clamp(0.12 + (0.78 * i) / Math.max(1, k - 1), 0, 1)))); }
  if (!SCHEMES[scheme]) fail(`harmony scheme: ${Object.keys(SCHEMES).join('|')}|monochrome`);
  return SCHEMES[scheme].map((d) => hex(hsl2rgb((h[0] + d + 360) % 360, h[1], h[2])));
}
const hex = (rgb) => toHex({ r: rgb[0], g: rgb[1], b: rgb[2], a: 1 });

// ---------- 5x7 pixel font ----------
const FONT_SRC = {
  A: '.###.|#...#|#...#|#####|#...#|#...#|#...#', B: '####.|#...#|#...#|####.|#...#|#...#|####.', C: '.####|#....|#....|#....|#....|#....|.####', D: '####.|#...#|#...#|#...#|#...#|#...#|####.',
  E: '#####|#....|#....|####.|#....|#....|#####', F: '#####|#....|#....|####.|#....|#....|#....', G: '.####|#....|#....|#.###|#...#|#...#|.###.', H: '#...#|#...#|#...#|#####|#...#|#...#|#...#',
  I: '#####|..#..|..#..|..#..|..#..|..#..|#####', J: '..###|...#.|...#.|...#.|...#.|#..#.|.##..', K: '#...#|#..#.|#.#..|##...|#.#..|#..#.|#...#', L: '#....|#....|#....|#....|#....|#....|#####',
  M: '#...#|##.##|#.#.#|#.#.#|#...#|#...#|#...#', N: '#...#|##..#|#.#.#|#..##|#...#|#...#|#...#', O: '.###.|#...#|#...#|#...#|#...#|#...#|.###.', P: '####.|#...#|#...#|####.|#....|#....|#....',
  Q: '.###.|#...#|#...#|#...#|#.#.#|#..#.|.##.#', R: '####.|#...#|#...#|####.|#.#..|#..#.|#...#', S: '.####|#....|#....|.###.|....#|....#|####.', T: '#####|..#..|..#..|..#..|..#..|..#..|..#..',
  U: '#...#|#...#|#...#|#...#|#...#|#...#|.###.', V: '#...#|#...#|#...#|#...#|#...#|.#.#.|..#..', W: '#...#|#...#|#...#|#.#.#|#.#.#|##.##|#...#', X: '#...#|#...#|.#.#.|..#..|.#.#.|#...#|#...#',
  Y: '#...#|#...#|.#.#.|..#..|..#..|..#..|..#..', Z: '#####|....#|...#.|..#..|.#...|#....|#####',
  0: '.###.|#...#|#..##|#.#.#|##..#|#...#|.###.', 1: '..#..|.##..|..#..|..#..|..#..|..#..|.###.', 2: '.###.|#...#|....#|...#.|..#..|.#...|#####', 3: '####.|....#|....#|.###.|....#|....#|####.',
  4: '...#.|..##.|.#.#.|#..#.|#####|...#.|...#.', 5: '#####|#....|####.|....#|....#|#...#|.###.', 6: '.###.|#....|#....|####.|#...#|#...#|.###.', 7: '#####|....#|...#.|..#..|.#...|.#...|.#...',
  8: '.###.|#...#|#...#|.###.|#...#|#...#|.###.', 9: '.###.|#...#|#...#|.####|....#|....#|.###.',
  '.': '.....|.....|.....|.....|.....|.##..|.##..', ',': '.....|.....|.....|.....|.##..|..#..|.#...', ':': '.....|.##..|.##..|.....|.##..|.##..|.....', ';': '.....|.##..|.##..|.....|.##..|..#..|.#...',
  '!': '..#..|..#..|..#..|..#..|..#..|.....|..#..', '?': '.###.|#...#|....#|...#.|..#..|.....|..#..', '-': '.....|.....|.....|#####|.....|.....|.....', '+': '.....|..#..|..#..|#####|..#..|..#..|.....',
  '=': '.....|.....|#####|.....|#####|.....|.....', '/': '....#|....#|...#.|..#..|.#...|#....|#....', '(': '...#.|..#..|.#...|.#...|.#...|..#..|...#.', ')': '.#...|..#..|...#.|...#.|...#.|..#..|.#...',
  "'": '..#..|..#..|.#...|.....|.....|.....|.....', '"': '.#.#.|.#.#.|.....|.....|.....|.....|.....', _: '.....|.....|.....|.....|.....|.....|#####', '*': '.....|#.#.#|.###.|#####|.###.|#.#.#|.....',
  '%': '##..#|##..#|...#.|..#..|.#...|#..##|#..##', '#': '.#.#.|.#.#.|#####|.#.#.|#####|.#.#.|.#.#.', '@': '.###.|#...#|#.###|#.#.#|#.###|#....|.####', '&': '.##..|#..#.|#.#..|.#...|#.#.#|#..#.|.##.#',
  '<': '...#.|..#..|.#...|#....|.#...|..#..|...#.', '>': '.#...|..#..|...#.|....#|...#.|..#..|.#...', '[': '.###.|.#...|.#...|.#...|.#...|.#...|.###.', ']': '.###.|...#.|...#.|...#.|...#.|...#.|.###.',
  ' ': '.....|.....|.....|.....|.....|.....|.....',
};
const FONT = {}; for (const [k, v] of Object.entries(FONT_SRC)) FONT[k] = v.split('|');
module.exports = { recognize, dpSimplify, fitCircle, assistSnap, guideDirs, guideLines, GUIDES, harmony, SCHEMES, FONT };
