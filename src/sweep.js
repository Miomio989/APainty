'use strict';
// Sweep solids (0.8): real 3D-ish tubes, drill curls and plaits - the things flat polygons + `form` cannot do.
//
//   tube  pts=".." r="14,9"                       a tapered round tube along a curve (fingers, limbs, tails, ropes)
//   coil  pts=".." r="9,5" radius="30,12"         a helix wound round the curve (drill curls / ringlets / springs)
//   braid pts=".." r="8,4" amp="9,4"              a three-strand plait along the curve
//
// All three generate dense sphere centres (x, y, depth z, radius) and share ONE renderer: a supersampled depth buffer
// (the frontmost sphere wins per sample, so coils and plaits occlude themselves correctly), deferred shading of the
// winners (wrapped Lambert with cool shadows / warm lights, optional cel bands, subsurface band, Blinn or anisotropic
// Kajiya-Kay hair highlight, fine hair-line striation along the tube), horizon-based ambient occlusion from the depth
// buffer (crevices between turns / under crossing strands get dark, convex flanks do not), box-filter downsampling and
// an optional coloured, weighted outline. The result is one new normal layer (one undo step).
const { clamp, lerp, smoothstep, fail } = require('./util');
const { rgb2hsl, hsl2rgb, parseColor } = require('./color');
const { densify, parsePoints } = require('./strands');

const pullHue = (h, target, f) => { const d = ((target - h + 540) % 360) - 180; return h + d * f; };
const h1 = (n) => { n = Math.imul(n ^ (n >>> 15), 0x2c1b3c6d); n = Math.imul(n ^ (n >>> 12), 0x297a2d39); return ((n ^ (n >>> 15)) >>> 0) / 4294967296; };
const vn1 = (x, seed) => { const i = Math.floor(x), f = x - i, u = f * f * (3 - 2 * f), s = seed * 104729; return lerp(h1(i * 7919 + s), h1((i + 1) * 7919 + s), u); };
const MAX_SPHERES = 600000;

/** "14,9,4" -> f(t) piecewise-linear over t in 0..1 */
function profile(str, what) {
  const v = String(str).split(/[,\s]+/).filter(Boolean).map(Number);
  if (!v.length || v.some((x) => !Number.isFinite(x))) fail(`${what}: expected numbers like 12,8,3, got '${str}'`);
  return (t) => { if (v.length === 1) return v[0]; const f = clamp(t, 0, 1) * (v.length - 1), i = Math.min(v.length - 2, Math.floor(f)); return lerp(v[i], v[i + 1], f - i); };
}
const tipScale = (t, tip) => (tip > 0 && t > 1 - tip ? lerp(1, 0.1, smoothstep(0, 1, (t - (1 - tip)) / tip)) : 1);

/** Arc-length sampler of a Catmull-Rom guide: at(s) -> position + unit normal. */
function sampler(pts) {
  const d = densify(pts, 0.5), P = d.pts;
  const at = (s) => {
    let lo = 0, hi = P.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (P[m].s <= s) lo = m; else hi = m; }
    const a = P[lo], b = P[hi], f = b.s > a.s ? clamp((s - a.s) / (b.s - a.s), 0, 1) : 0;
    const nx = lerp(a.nx, b.nx, f), ny = lerp(a.ny, b.ny, f), nl = Math.hypot(nx, ny) || 1;
    return { x: lerp(a.x, b.x, f), y: lerp(a.y, b.y, f), nx: nx / nl, ny: ny / nl };
  };
  return { at, length: d.length };
}

/** Sphere centre generators. Each returns [strand, ...]; strand = array of {x,y,z,r,u,v}. */
function genTube(g, o) {
  const rp = profile(o.r, 'tube r='), out = [];
  const L = g.length, minR = Math.max(0.3, Math.min(rp(0), rp(0.5), rp(1)) * 0.35), ds = clamp(minR * 0.3, 0.08, 0.45);
  for (let s = 0; s <= L + 1e-6; s += ds) { const t = Math.min(1, s / L), p = g.at(Math.min(s, L)); out.push({ x: p.x, y: p.y, z: 0, r: Math.max(0.2, rp(t) * tipScale(t, o.tip)), u: t, v: 0 }); }
  return [out];
}
function genCoil(g, o) {
  const rp = profile(o.r, 'coil r='), Rp = profile(o.radius, 'coil radius='), L = g.length, r0 = Math.max(0.5, rp(0)), pitch0 = o.pitch || 2.3 * r0;
  const out = []; let phi = (o.phase * Math.PI) / 180, s = 0;
  while (s <= L) {
    const t = s / L, k = tipScale(t, o.tip), r = Math.max(0.2, rp(t) * k), R = Math.max(0, Rp(t) * Math.pow(k, 0.8)), p = g.at(s);
    const pitch = pitch0 * lerp(1, r / r0, o.tighten), w = (Math.PI * 2) / pitch, lat = R * Math.sin(phi);
    out.push({ x: p.x + p.nx * lat, y: p.y + p.ny * lat, z: R * Math.cos(phi) * o.depth, r, u: t, v: 0 });
    const ds = clamp((0.12 * r) / Math.sqrt(1 + (R * w) * (R * w)), 0.03, 0.5);
    phi += ds * w; s += ds;
    if (out.length > MAX_SPHERES) fail('coil: too many samples - larger r= or a shorter guide');
  }
  return [out];
}
function genBraid(g, o) {
  const rp = profile(o.r, 'braid r='), Ap = profile(o.amp, 'braid amp='), L = g.length, r0 = Math.max(0.5, rp(0));
  const pitch0 = o.pitch || 9 * r0, S = [[], [], []]; let psi = (o.phase * Math.PI) / 180, s = 0;
  while (s <= L) {
    const t = s / L, k = tipScale(t, o.tip), r = Math.max(0.2, rp(t) * k), A = Ap(t) * Math.pow(k, 0.9), p = g.at(s), w = (Math.PI * 2) / (pitch0 * lerp(1, r / r0, o.tighten));
    for (let i = 0; i < 3; i++) {
      // plait, not rope: the strand moving INWARD always passes in front, outward behind -> depth ~ -sin(2 psi) (frequency doubled; a helix, depth ~ cos(psi), would be a twisted rope)
      const ph = psi + (i * Math.PI * 2) / 3, c = -Math.sin(2 * ph), lat = A * Math.sin(ph);
      S[i].push({ x: p.x + p.nx * lat, y: p.y + p.ny * lat, z: A * c * o.depth, r: r * (1 + 0.14 * c), u: t, v: (i - 1) * o.vary });
    }
    const ds = clamp(0.1 * r, 0.04, 0.4); psi += ds * w; s += ds;
    if (S[0].length * 3 > MAX_SPHERES) fail('braid: too many samples - larger r= or a shorter guide');
  }
  return S;
}

/** Depth-buffer render of all strands -> {x0,y0,w,h,rgba (float, alpha 0..1 in [3])} */
function render(strands, o, W, H) {
  const flat = []; let zlo = Infinity, zhi = -Infinity, rsum = 0;
  strands.forEach((st, si) => {
    for (let i = 0; i < st.length; i++) {
      const a = st[Math.max(0, i - 1)], b = st[Math.min(st.length - 1, i + 1)];
      const tx = b.x - a.x, ty = b.y - a.y, tz = b.z - a.z, tl = Math.hypot(tx, ty, tz) || 1;
      const q = st[i]; q.tx = tx / tl; q.ty = ty / tl; q.tz = tz / tl; q.si = si; flat.push(q);
      zlo = Math.min(zlo, q.z); zhi = Math.max(zhi, q.z); rsum += q.r;
    }
  });
  if (!flat.length) return null;
  const rAvg = rsum / flat.length, pad = Math.ceil(o.ow + 2);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const q of flat) { x0 = Math.min(x0, q.x - q.r); y0 = Math.min(y0, q.y - q.r); x1 = Math.max(x1, q.x + q.r); y1 = Math.max(y1, q.y + q.r); }
  x0 = Math.max(0, Math.floor(x0) - pad); y0 = Math.max(0, Math.floor(y0) - pad); x1 = Math.min(W, Math.ceil(x1) + pad); y1 = Math.min(H, Math.ceil(y1) + pad);
  const bw = x1 - x0, bh = y1 - y0;
  if (bw <= 0 || bh <= 0) return null;
  const ss = o.ss, gw = bw * ss, gh = bh * ss, zbuf = new Float32Array(gw * gh).fill(-1e9), wi = new Int32Array(gw * gh).fill(-1);
  // pass 1: depth + winner
  for (let k = 0; k < flat.length; k++) {
    const q = flat[k], R = q.r * ss, cx = (q.x - x0) * ss, cy = (q.y - y0) * ss, R2 = R * R, r2 = q.r * q.r;
    const ya = Math.max(0, Math.floor(cy - R)), yb = Math.min(gh - 1, Math.ceil(cy + R)), xa = Math.max(0, Math.floor(cx - R)), xb = Math.min(gw - 1, Math.ceil(cx + R));
    for (let gy = ya; gy <= yb; gy++) {
      const dy = gy + 0.5 - cy, dy2 = dy * dy;
      if (dy2 > R2) continue;
      for (let gx = xa; gx <= xb; gx++) {
        const dx = gx + 0.5 - cx, d2 = dx * dx + dy2;
        if (d2 > R2) continue;
        const z = q.z + Math.sqrt(Math.max(0, r2 - d2 / (ss * ss))), j = gy * gw + gx;
        if (z > zbuf[j]) { zbuf[j] = z; wi[j] = k; }
      }
    }
  }
  // pass 2: deferred shading
  const el = (o.elev * Math.PI) / 180, da = (o.dir * Math.PI) / 180, Lx = Math.cos(da) * Math.cos(el), Ly = -Math.sin(da) * Math.cos(el), Lz = Math.sin(el);
  let hx = Lx, hy = Ly, hz = Lz + 1; const hl = Math.hypot(hx, hy, hz); hx /= hl; hy /= hl; hz /= hl;
  const col = new Float32Array(gw * gh * 3), zspan = zhi - zlo, rho1 = Math.max(1, rAvg * 0.45), rho2 = Math.max(1.5, rAvg * 1.0);
  const dirs = []; for (let i = 0; i < 8; i++) dirs.push([Math.cos((i * Math.PI) / 4), Math.sin((i * Math.PI) / 4)]);
  const palCache = new Map();
  const pal = (u, v) => { // palette colour + per-strand tone -> shadow / base / light / sss / spec colours
    const key = Math.round(u * 255) + ':' + v, hit = palCache.get(key); if (hit) return hit;
    const n = o.palette.length, f = clamp(u, 0, 1) * (n - 1), i = Math.min(Math.max(0, n - 2), Math.floor(f)), A = o.palette[i], B = o.palette[Math.min(n - 1, i + 1)], m = n > 1 ? f - i : 0;
    const hsl = rgb2hsl(lerp(A.r, B.r, m), lerp(A.g, B.g, m), lerp(A.b, B.b, m)); hsl[2] = clamp(hsl[2] * (1 + v), 0.02, 0.98);
    const sh = hsl2rgb(pullHue(hsl[0], o.toward, o.shift), clamp(hsl[1] * (1 + o.sat), 0, 1), hsl[2] * (1 - o.dark));
    const lt = hsl2rgb(pullHue(hsl[0], o.lhue, 0.16), hsl[1], clamp(hsl[2] + (1 - hsl[2]) * 0.5 * o.light, 0, 0.98));
    const sk = hsl2rgb(pullHue(hsl[0], 8, 0.7), clamp(hsl[1] * 1.25 + 0.15, 0, 1), clamp(hsl[2] * 0.97, 0, 1));
    const sp = hsl2rgb(hsl[0], clamp(hsl[1] * 0.35, 0, 1), clamp(hsl[2] + (1 - hsl[2]) * 0.8, 0, 1));
    const res = { base: hsl2rgb(hsl[0], hsl[1], hsl[2]), sh, lt, sk, sp }; palCache.set(key, res); return res;
  };
  const ss2 = ss * ss, c = [0, 0, 0];
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
    const j = gy * gw + gx, k = wi[j];
    if (k < 0) continue;
    const q = flat[k], X = x0 + (gx + 0.5) / ss, Y = y0 + (gy + 0.5) / ss, dx = X - q.x, dy = Y - q.y, r = q.r;
    const dz = Math.sqrt(Math.max(0, r * r - dx * dx - dy * dy)), nx = dx / r, ny = dy / r, nz = Math.max(0.02, dz / r);
    const P = pal(q.u, q.v);
    let tone = 1, sp2 = 1; // fine hair-line striation across the tube
    if (o.grain > 0) {
      const tl = Math.hypot(q.tx, q.ty), off = tl > 0.2 ? (dx * -q.ty + dy * q.tx) / tl : dx, nse = vn1((off / (2 * r)) * o.lines + q.si * 7.31, 3) + 0.5 * vn1((off / (2 * r)) * o.lines * 2.7, 5) - 0.75;
      tone = 1 + nse * o.grain * 1.1; sp2 = clamp(1 + nse * 1.6, 0.2, 1.8);
    }
    const ndl = nx * Lx + ny * Ly + nz * Lz;
    let dif = clamp((ndl + o.wrap) / (1 + o.wrap), 0, 1);
    if (o.steps > 0) { const n = o.steps, f = dif * n, i = Math.min(n - 1, Math.floor(f)); dif = clamp((i + smoothstep(0.5 - o.soft, 0.5 + o.soft, f - i)) / (n - 1 || 1), 0, 1); }
    const mS = smoothstep(0.1, 0.62, dif), mL = smoothstep(0.58, 1, dif) * o.light;
    for (let i = 0; i < 3; i++) { const m = lerp(P.sh[i], P.base[i], mS); c[i] = lerp(m, P.lt[i], mL); }
    if (o.sss > 0) { const w = Math.exp(-(((ndl - 0.02) / 0.26) ** 2)) * (1 - smoothstep(0.1, 0.9, dif) * 0.4) * o.sss * 0.7; for (let i = 0; i < 3; i++) c[i] = lerp(c[i], P.sk[i], w); }
    if (o.bounce > 0) { const b = smoothstep(0, 1, clamp(-ndl, 0, 1)) * (1 - nz * 0.4) * o.bounce * 0.5; for (let i = 0; i < 3; i++) c[i] = lerp(c[i], P.base[i], b); }
    if (o.spec > 0) {
      let sv;
      if (o.aniso) { const th = q.tx * hx + q.ty * hy + q.tz * hz, sn = Math.sqrt(Math.max(0, 1 - th * th)); sv = Math.pow(sn, o.gloss); } else sv = Math.pow(Math.max(0, nx * hx + ny * hy + nz * hz), o.gloss);
      sv *= o.spec * smoothstep(-0.15, 0.3, ndl) * sp2;
      if (o.steps > 0) sv = smoothstep(0.35, 0.5, sv) * o.spec * 1.4;
      const m = clamp(sv, 0, 1); for (let i = 0; i < 3; i++) c[i] = lerp(c[i], P.sp[i], m);
    }
    let occ = 0; // horizon-based AO from the depth buffer
    if (o.ao > 0) {
      const zc = zbuf[j]; let n = 0, sum = 0;
      for (const rho of [rho1, rho2]) for (const dd of dirs) {
        const ox = dd[0] * rho, oy = dd[1] * rho, gx2 = Math.round(gx + ox * ss), gy2 = Math.round(gy + oy * ss); n++;
        if (gx2 < 0 || gy2 < 0 || gx2 >= gw || gy2 >= gh) continue;
        const zn = zbuf[gy2 * gw + gx2]; if (zn < -1e8) continue;
        const delta = zn - (zc - (nx * ox + ny * oy) / nz);
        sum += smoothstep(0.05 * rho, 0.6 * rho, delta) * (1 - smoothstep(1.6 * rho, 3 * rho, delta));
      }
      occ = sum / n;
    }
    const zn0 = zspan > 1e-6 ? (q.z - zlo) / zspan : 1, k2 = 1 - clamp(o.ao * occ * 1.6, 0, 0.85) * 0.75 - o.occl * (1 - zn0) * 0.5, cool = 1 - k2;
    col[j * 3] = clamp(c[0] * tone * k2, 0, 255); col[j * 3 + 1] = clamp(c[1] * tone * k2, 0, 255); col[j * 3 + 2] = clamp(c[2] * tone * (k2 + cool * 0.12), 0, 255); // occluded areas go a little cooler
  }
  // downsample
  const out = new Float32Array(bw * bh * 4);
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
    let n = 0, r = 0, g = 0, b = 0;
    for (let sy = 0; sy < ss; sy++) for (let sx = 0; sx < ss; sx++) { const j = (y * ss + sy) * gw + x * ss + sx; if (wi[j] >= 0) { n++; r += col[j * 3]; g += col[j * 3 + 1]; b += col[j * 3 + 2]; } }
    const i = (y * bw + x) * 4; if (n) { out[i] = r / n; out[i + 1] = g / n; out[i + 2] = b / n; out[i + 3] = n / ss2; }
  }
  // outline: weighted, coloured from the neighbouring body (or a fixed colour)
  if (o.ow > 0) {
    const rad = Math.ceil(o.ow + 0.5), offs = []; for (let oy = -rad; oy <= rad; oy++) for (let ox = -rad; ox <= rad; ox++) { const w = clamp(o.ow + 0.5 - Math.hypot(ox, oy), 0, 1); if (w > 0) offs.push([ox, oy, w]); }
    const res = new Float32Array(out);
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
      const i = (y * bw + x) * 4, a = out[i + 3]; if (a >= 1) continue;
      let best = 0, bj = -1;
      for (const [ox, oy, w] of offs) { const xx = x + ox, yy = y + oy; if (xx < 0 || yy < 0 || xx >= bw || yy >= bh) continue; const v = out[(yy * bw + xx) * 4 + 3] * w; if (v > best) { best = v; bj = (yy * bw + xx) * 4; } }
      if (bj < 0) continue;
      let oc = o.outline; if (!oc) { const hs = rgb2hsl(out[bj], out[bj + 1], out[bj + 2]), rc = hsl2rgb(pullHue(hs[0], o.toward, 0.12), clamp(hs[1] * 1.1 + 0.05, 0, 1), hs[2] * 0.42); oc = { r: rc[0], g: rc[1], b: rc[2] }; }
      const oa = best * (1 - a), na = a + oa; if (na <= 0) continue;
      res[i] = (out[i] * a + oc.r * oa) / na; res[i + 1] = (out[i + 1] * a + oc.g * oa) / na; res[i + 2] = (out[i + 2] * a + oc.b * oa) / na; res[i + 3] = na;
    }
    out.set(res);
  }
  return { x0, y0, w: bw, h: bh, rgba: out, count: flat.length };
}

function build() {
  const make = (kind) => (S) => {
    const { doc, a } = S, W = doc.width, H = doc.height;
    const pts = parsePoints(a.req('pts'), `${kind}: pts`); if (pts.length < 2) fail(`${kind}: pts needs at least 2 points`);
    const o = {
      r: a.str('r', kind === 'tube' ? '12' : kind === 'coil' ? '8,5' : '7,4'), radius: a.str('radius', ''), amp: a.str('amp', ''), pitch: a.num('pitch', 0, 0, 2000), phase: a.num('phase', 0, -3600, 3600),
      tip: a.num('tip', kind === 'tube' ? 0 : 0.14, 0, 0.9), tighten: a.num('tighten', 1, 0, 1), depth: a.num('depth', 1, 0, 3), vary: a.num('vary', 0.04, 0, 0.4),
      dir: a.num('dir', 135, -720, 720), elev: a.num('elev', 50, 3, 90), dark: a.num('dark', 0.34, 0, 0.9), shift: a.num('shift', 0.14, 0, 1), toward: a.num('toward', 255, 0, 360), sat: a.num('sat', 0.08, -1, 1),
      light: a.num('light', 0.4, 0, 1), lhue: a.num('lhue', 48, 0, 360), spec: a.num('spec', 0.25, 0, 1), gloss: a.num('gloss', 40, 1, 600), aniso: a.bool('aniso', false), sss: a.num('sss', 0, 0, 1),
      wrap: a.num('wrap', 0.15, 0, 1), steps: Math.round(a.num('steps', 0, 0, 6)), soft: a.num('soft', 0.1, 0.01, 0.5), grain: a.num('grain', 0, 0, 1), lines: a.num('lines', 10, 1, 120), ao: a.num('ao', 0.7, 0, 1),
      occl: a.num('occl', 0.2, 0, 1), bounce: a.num('bounce', 0.3, 0, 1), ss: Math.round(a.num('ss', 3, 1, 4)), ow: a.num('ow', a.has('outline') ? 1.2 : 0, 0, 8),
    };
    const name = a.str('name', kind[0].toUpperCase() + kind.slice(1)), blend = a.str('blend', 'normal'), opacity = a.num('opacity', 1, 0, 1);
    const listed = a.str('colors', a.str('color', '')); if (!listed) fail(`${kind}: give color=#hex or colors="#a #b" (along the length)`);
    o.palette = String(listed).split(/\s+/).filter(Boolean).map((t) => parseColor(t, a.swatches));
    o.outline = a.has('outline') && a.str('outline') !== 'auto' ? a.color('outline') : null;
    if (!o.radius) o.radius = String(parseFloat(o.r) * 3.2);
    if (!o.amp) o.amp = String(parseFloat(o.r) * 1.05);
    a.finish();
    const g = sampler(pts); if (g.length < 1) fail(`${kind}: the guide is a single point`);
    const strands = kind === 'tube' ? genTube(g, o) : kind === 'coil' ? genCoil(g, o) : genBraid(g, o);
    const res = render(strands, o, W, H);
    if (!res) fail(`${kind}: nothing to draw inside the canvas`);
    const out = doc.addLayer({ name, blend, opacity }), buf = doc.pixels(out.id), sel = doc.selection();
    for (let y = 0; y < res.h; y++) for (let x = 0; x < res.w; x++) {
      const i = (y * res.w + x) * 4, al = res.rgba[i + 3]; if (al <= 0.003) continue;
      const j = (y + res.y0) * W + x + res.x0; let aa = al; if (sel) aa *= sel[j] / 255; if (aa <= 0.003) continue;
      const d = j * 4; buf[d] = Math.round(res.rgba[i]); buf[d + 1] = Math.round(res.rgba[i + 1]); buf[d + 2] = Math.round(res.rgba[i + 2]); buf[d + 3] = Math.round(aa * 255);
    }
    return `${kind}: ${strands.length} strand${strands.length > 1 ? 's' : ''}, ${res.count} spheres, ${res.w}x${res.h}px -> L${out.id} "${name}"`;
  };
  return { tube: { fn: make('tube') }, coil: { fn: make('coil') }, braid: { fn: make('braid') } };
}
module.exports = { build, render, profile, sampler, genTube, genCoil, genBraid };
