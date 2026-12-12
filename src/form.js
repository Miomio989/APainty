'use strict';
// Volumetric form shading (0.6): the step that turns a flat silhouette into a lit 3D-ish volume, the way an illustrator
// "rounds" a flat colour block with a soft airbrush - but derived from the shape, so every layer is consistent.
//
//   form [layer=ID] [src=IDs] [dir= elev=] [round= depth=] ...   -> clipped Shade / Light / Spec layers above `layer`
//
// Pipeline: silhouette alpha -> exact Euclidean distance transform (inside distance) -> LOCAL thickness (sliding max of
// that distance, so a thin strand becomes a round tube and a big torso a big cushion, with one `round=` setting)
// -> circular "inflate" profile h = M*sqrt(1-(1-d/M)^2) (+ optional bump noise) -> smoothing -> normals -> Lambert +
// Blinn terms against one directional light -> per-pixel colour (shadow = darker, cooler, richer; light = warmer, paler;
// reflected light on the shadow side, edge turn-away darkening, optional hard bands for cel / anime looks).
const { clamp, lerp, smoothstep, fail, fbm } = require('./util');
const { rgb2hsl, hsl2rgb } = require('./color');
const { flatten } = require('./render');
const E = () => require('./engine');

/** Felzenszwalb-Huttenlocher 1-D squared distance transform (scratch arrays reused). */
function dt1d(f, n, d, v, z) {
  let k = 0;
  v[0] = 0; z[0] = -Infinity; z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) { k--; s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]); }
    k++; v[k] = q; z[k] = s; z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) { while (z[k + 1] < q) k++; const dq = q - v[k]; d[q] = dq * dq + f[v[k]]; }
}
/** Distance (px) from every inside pixel to the nearest outside pixel; outside = 0. Pixels beyond the canvas border do NOT count as outside. */
function insideDistance(inside, w, h) {
  const BIG = 1e12, g = new Float64Array(w * h), n = Math.max(w, h);
  const f = new Float64Array(n), d = new Float64Array(n), v = new Int32Array(n), z = new Float64Array(n + 1);
  for (let i = 0; i < w * h; i++) g[i] = inside[i] ? BIG : 0;
  for (let x = 0; x < w; x++) { for (let y = 0; y < h; y++) f[y] = g[y * w + x]; dt1d(f, h, d, v, z); for (let y = 0; y < h; y++) g[y * w + x] = d[y]; }
  for (let y = 0; y < h; y++) { for (let x = 0; x < w; x++) f[x] = g[y * w + x]; dt1d(f, w, d, v, z); for (let x = 0; x < w; x++) g[y * w + x] = d[x]; }
  const out = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = g[i] >= BIG ? 1e6 : Math.sqrt(g[i]);
  return out;
}
/** Sliding-window maximum (monotonic deque), window = 2r+1, separable -> square window. */
function maxFilter(src, w, h, r) {
  if (r < 1) return Float32Array.from(src);
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h), dq = new Int32Array(Math.max(w, h) + 1);
  const pass = (get, set, n) => {
    let head = 0, tail = 0;
    for (let i = 0; i < n + r; i++) {
      if (i < n) { const v = get(i); while (tail > head && get(dq[tail - 1]) <= v) tail--; dq[tail++] = i; }
      const c = i - r; // window centre
      if (c >= 0) { while (dq[head] < c - r) head++; set(c, get(dq[head])); }
    }
  };
  for (let y = 0; y < h; y++) pass((i) => src[y * w + i], (i, v) => { tmp[y * w + i] = v; }, w);
  for (let x = 0; x < w; x++) pass((i) => tmp[i * w + x], (i, v) => { out[i * w + x] = v; }, h);
  return out;
}

/** Height field + normals for a silhouette. Returns { nx, ny, nz, d, M } (Float32Arrays, canvas sized). */
function inflate(A, w, h, o) {
  const N = w * h, inside = new Uint8Array(N);
  for (let i = 0; i < N; i++) inside[i] = A[i] >= 0.5 ? 1 : 0;
  const d = insideDistance(inside, w, h);
  for (let i = 0; i < N; i++) if (inside[i]) d[i] = Math.max(0.5, d[i] - 0.5 + (A[i] - 0.5)); // sub-pixel edge from the anti-aliased alpha
  const M = maxFilter(d, w, h, Math.ceil(o.round)), H = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    if (!inside[i]) continue;
    const m = clamp(M[i], 1.5, o.round), t = Math.min(1, d[i] / m);
    H[i] = o.depth * m * Math.sqrt(Math.max(0, 1 - (1 - t) * (1 - t)));
  }
  if (o.bump > 0) for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * w + x; if (inside[i]) H[i] += o.bump * Math.min(M[i], o.round) * (fbm((x + o.ox) / o.bscale, (y + o.oy) / o.bscale, o.seed, 3) - 0.5) * 1.6; }
  const sm = Math.max(1, Math.round(o.smooth)), Hs = E().boxBlur(H, w, h, sm, 2);
  const nx = new Float32Array(N), ny = new Float32Array(N), nz = new Float32Array(N);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - 1), y1 = Math.min(h - 1, y + 1);
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!inside[i] && A[i] < 0.01) continue;
      const x0 = Math.max(0, x - 1), x1 = Math.min(w - 1, x + 1);
      const hx = (Hs[y * w + x1] - Hs[y * w + x0]) / (x1 - x0), hy = (Hs[y1 * w + x] - Hs[y0 * w + x]) / (y1 - y0);
      const k = 1 / Math.sqrt(1 + hx * hx + hy * hy);
      nx[i] = -hx * k; ny[i] = -hy * k; nz[i] = k;
    }
  }
  return { nx, ny, nz, d, M };
}

const pullHue = (hh, target, f) => { const dd = ((target - hh + 540) % 360) - 180; return hh + dd * f; };
const band = (a, steps, soft) => { // smooth quantisation of a 0..1 amount into `steps` flat bands
  if (steps < 1) return a;
  const x = a * steps, fl = Math.floor(x), fr = x - fl, k = smoothstep(0.5 - soft, 0.5 + soft, fr);
  return Math.min(1, (fl + k) / steps);
};

function build(hp) {
  const { parseLayerList } = hp;
  const formCmd = (S) => {
    const { doc, a } = S, W = doc.width, H = doc.height, N = W * H, l = doc.layer(a.str('layer'));
    if (l.type !== 'pixel') fail(`form: layer L${l.id} is a group; pick the pixel layer that holds the shape (flat colour)`);
    const diag = Math.max(W, H);
    const dir = a.num('dir', 135, -360, 360), elev = a.num('elev', 50, 5, 85);
    const round = a.num('round', Math.max(6, diag * 0.1), 2, 400), depth = a.num('depth', 1, 0.1, 4), smooth = a.num('smooth', clamp(round * 0.08, 1.5, 8), 1, 100);
    const bump = a.num('bump', 0, 0, 1), bscale = a.num('bscale', 24, 2, 400), seed = a.num('seed', 5, 0, 1e6);
    const shadeK = a.num('shade', 1, 0, 1), lightK = a.num('light', 0.6, 0, 1), specK = a.num('spec', 0, 0, 1), gloss = a.num('gloss', 40, 2, 400);
    const bounce = a.num('bounce', 0.3, 0, 1), edge = a.num('edge', 0.12, 0, 1), thresh = a.num('thresh', 0.55, -0.5, 1), lthresh = a.num('lthresh', 0.15, 0, 0.95), gamma = a.num('gamma', 1, 0.3, 3);
    const steps = Math.round(a.num('steps', 0, 0, 6)), soft = a.num('soft', 0.12, 0.01, 0.5), blur = a.num('blur', 0, 0, 30);
    const mode = a.str('mode', 'color'), tint = a.has('color') ? a.color('color') : null, toward = a.num('toward', 255, 0, 360), shift = a.num('shift', 0.1, 0, 1), dark = a.num('dark', 0.34, 0, 0.9), satB = a.num('sat', 0.1, -1, 1);
    const lcol = a.has('lcolor') ? a.color('lcolor') : null, lhue = a.num('lhue', 48, 0, 360), lshift = a.num('lshift', 0.16, 0, 1), lift = a.num('lift', 0.5, 0, 1);
    const specCol = a.color('speccolor', '#fff6e0'), only = new Set(a.str('parts', specK > 0 ? 'shade,light,spec' : 'shade,light').split(/[,\s]+/).filter(Boolean));
    const sss = a.num('sss', 0, 0, 1), inset = a.num('inset', 0, 0, 60), clip = a.bool('clip', true), name = a.str('name', 'Form'), srcS = a.str('src');
    if (!['color', 'tint'].includes(mode)) fail('form: mode=color|tint');
    for (const p of only) if (!['shade', 'light', 'spec'].includes(p)) fail(`form: parts= takes shade,light,spec (got '${p}')`);
    a.finish();

    const src = doc.pixels(l.id);
    let sil = src;
    if (srcS) sil = flatten(doc, [0, 0, W, H], { only: new Set(parseLayerList(doc, srcS).map((x) => x.id)) }).data;
    // work on the silhouette's bounding box only (+ margin for the filters); shapes touching the canvas border keep that border (not an edge)
    let x0 = W, y0 = H, x1 = -1, y1 = -1;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (sil[(y * W + x) * 4 + 3] > 2) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    if (x1 < 0) fail(`form: ${srcS ? 'src layers are' : `layer L${l.id} is`} empty - paint the flat shape first`);
    const mg = Math.ceil(smooth * 2) + 4, bx = Math.max(0, x0 - mg), by = Math.max(0, y0 - mg), bw = Math.min(W, x1 + 1 + mg) - bx, bh = Math.min(H, y1 + 1 + mg) - by, NB = bw * bh;
    const A = new Float32Array(NB), fidx = (i) => (by + ((i / bw) | 0)) * W + bx + (i % bw); // sub index -> canvas index
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) A[y * bw + x] = sil[((by + y) * W + bx + x) * 4 + 3] / 255;
    const { nx, ny, nz, d, M } = inflate(A, bw, bh, { round, depth, smooth, bump, bscale, seed, ox: bx, oy: by });

    const az = (dir * Math.PI) / 180, ce = Math.cos((elev * Math.PI) / 180), Lx = Math.cos(az) * ce, Ly = -Math.sin(az) * ce, Lz = Math.sin((elev * Math.PI) / 180);
    let hx = Lx, hy = Ly, hz = Lz + 1; const hl = Math.hypot(hx, hy, hz); hx /= hl; hy /= hl; hz /= hl; // Blinn half vector (viewer on +z)
    const sa = new Float32Array(NB), la = new Float32Array(NB), pa = new Float32Array(NB), bo = new Float32Array(NB);
    for (let i = 0; i < NB; i++) {
      if (A[i] < 0.01) continue;
      const lam = nx[i] * Lx + ny[i] * Ly + nz[i] * Lz;
      let s = clamp((thresh - lam) / (thresh + 0.6), 0, 1);
      s = smoothstep(0, 1, Math.pow(s, gamma));
      const m = Math.max(2, Math.min(M[i], round)), rim = 1 - smoothstep(0, 0.75, d[i] / m);
      s = 1 - (1 - s) * (1 - edge * rim * rim);
      const rel = (lam - Lz) / Math.max(1 - Lz, 1e-3); // 0 = faces the viewer like flat ground, 1 = faces the light head-on
      let lt = clamp((rel - lthresh) / (1 - lthresh), 0, 1);
      lt = smoothstep(0, 1, Math.pow(lt, gamma));
      // reflected light: on the side that turns away from the light, close to the silhouette
      const away = clamp(-(nx[i] * Lx + ny[i] * Ly) / Math.max(ce, 1e-3), 0, 1);
      bo[i] = bounce * away * away * (1 - smoothstep(0, 0.6, d[i] / m)) * smoothstep(0.1, 0.6, s);
      const keep = inset > 0 ? smoothstep(inset - 0.5, inset + 1.5, d[i]) : 1; // keep the baked-in outline / rim untouched
      sa[i] = band(s, steps, soft) * shadeK * keep; la[i] = band(lt, steps, soft) * lightK * (1 - s) * keep;
      if (specK > 0) { const nh = Math.max(0, nx[i] * hx + ny[i] * hy + nz[i] * hz); pa[i] = clamp(smoothstep(0.35, 0.8, Math.pow(nh, gloss * 0.15)) * specK, 0, 1) * (1 - 0.6 * s) * keep; }
    }
    const blurIf = (arr) => { if (blur <= 0 && !steps) return arr; const b = E().boxBlur(arr, bw, bh, Math.max(1, Math.round(blur || 1)), steps ? 1 : 2); for (let i = 0; i < NB; i++) if (A[i] < 0.01) b[i] = 0; return b; };
    const SA = blurIf(sa), LA = blurIf(la), PA = blurIf(pa), sel = doc.selection();

    let prev = l; const made = [];
    const mk = (suffix, blendMode) => { const n = doc.addLayer({ name: `${name} ${suffix}`, blend: blendMode, clip, above: prev.id }); prev = n; made.push(`L${n.id} ${suffix}`); return doc.pixels(n.id); };
    const put = (out, i, r, g, b, al) => { if (al <= 0.003) return; const fi = fidx(i); if (sel) al *= sel[fi] / 255; if (!clip) al *= A[i]; if (al <= 0.003) return; const o = fi * 4; out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = Math.round(clamp(al, 0, 1) * 255); };
    if (only.has('shade')) {
      const out = mk('shade', 'normal');
      for (let i = 0; i < NB; i++) {
        const al = SA[i]; if (al <= 0.003) continue;
        const o = fidx(i) * 4, br = src[o], bg = src[o + 1], bb = src[o + 2];
        let c;
        if (tint) c = [(br * tint.r) / 255, (bg * tint.g) / 255, (bb * tint.b) / 255];
        else if (mode === 'tint') c = [br * 0.62, bg * 0.6, bb * 0.7];
        else { const q = rgb2hsl(br, bg, bb); c = hsl2rgb(pullHue(q[0], toward, shift), clamp(q[1] * (1 + satB) + 0.03, 0, 1), clamp(q[2] * (1 - dark), 0.02, 1)); }
        if (sss > 0) { // subsurface scattering: light bleeds through skin, so the terminator turns warm red instead of grey
          const w = sss * clamp(4 * al * (1 - al), 0, 1);
          if (w > 0.01) { const q = rgb2hsl(br, bg, bb), sc = hsl2rgb(pullHue(q[0], 6, 0.6), clamp(q[1] * 1.3 + 0.14, 0, 1), clamp(q[2] * (1 - dark * 0.55), 0.02, 1)); c = c.map((v, j) => lerp(v, sc[j], w)); }
        }
        let k = 0;
        if (bo[i] > 0.01) { const q = rgb2hsl(br, bg, bb), bc = hsl2rgb(q[0], clamp(q[1] * 1.2 + 0.05, 0, 1), clamp(q[2] * 0.9 + 0.04, 0, 1)); k = clamp(bo[i], 0, 0.9); c = c.map((v, j) => lerp(v, bc[j], k)); }
        put(out, i, c[0], c[1], c[2], al * (1 - 0.35 * k));
      }
    }
    if (only.has('light')) {
      const out = mk('light', 'normal');
      for (let i = 0; i < NB; i++) {
        const al = LA[i]; if (al <= 0.003) continue;
        const o = fidx(i) * 4, q = rgb2hsl(src[o], src[o + 1], src[o + 2]);
        const c = lcol ? [lcol.r, lcol.g, lcol.b] : hsl2rgb(pullHue(q[0], lhue, lshift), clamp(q[1] * 1.04, 0, 1), clamp(q[2] + (1 - q[2]) * lift * smoothstep(0.05, 0.4, q[2]), 0, 1));
        put(out, i, c[0], c[1], c[2], al);
      }
    }
    if (only.has('spec') && specK > 0) {
      const out = mk('spec', 'normal');
      for (let i = 0; i < NB; i++) { if (PA[i] > 0.003) put(out, i, specCol.r, specCol.g, specCol.b, PA[i]); }
    }
    if (!made.length) fail('form: nothing to create (parts= is empty)');
    return `form on L${l.id}: ${made.join(', ')} (light from ${dir}deg elev ${elev}, round ${round.toFixed(1)}px${steps ? `, ${steps} bands` : ', smooth'}${clip ? ', clipped' : ''})`;
  };
  return { form: { fn: formCmd } };
}

module.exports = { build, insideDistance, maxFilter, inflate };
