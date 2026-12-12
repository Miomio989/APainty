'use strict';
// Procreate-style adjustments & effects: colour balance, recolor, bloom, glitch, halftone, chromatic aberration,
// perspective (zoom/spin) blur, twirl/bulge, perlin noise. Loaded lazily by raster.runFilter.
const { fail, clamp, lerp, smoothstep, mulberry32, vnoise, fbm } = require('./util');
const { rgb2hsl, hsl2rgb, lum } = require('./color');
const raster = () => require('./raster');
const NAMES = ['colorbalance', 'recolor', 'bloom', 'glitch', 'halftone', 'chroma', 'zoomblur', 'spinblur', 'twirl', 'bulge', 'perlin', 'scales'];

/** premultiplied float RGBA (rgb 0..255 * a, a 0..1) nearest/bilinear sampling */
function bil(f, w, h, x, y, o) {
  x -= 0.5; y -= 0.5;
  const x0 = Math.floor(x), y0 = Math.floor(y), tx = x - x0, ty = y - y0;
  o[0] = o[1] = o[2] = o[3] = 0;
  for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) {
    const xx = x0 + i, yy = y0 + j;
    if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
    const wt = (i ? tx : 1 - tx) * (j ? ty : 1 - ty), p = (yy * w + xx) * 4;
    o[0] += f[p] * wt; o[1] += f[p + 1] * wt; o[2] += f[p + 2] * wt; o[3] += f[p + 3] * wt;
  }
}
const centre = (a, w, h) => { const c = a.list('center', 2); const og = a.origin || [0, 0]; return c ? [c[0] - og[0], c[1] - og[1]] : [w / 2, h / 2]; };
const toneName = (s) => (/^sh/.test(s) ? 'shadows' : /^hi/.test(s) ? 'highlights' : 'midtones');

function run(name, src, w, h, a, swatches) {
  const R = raster(), n = w * h, out = new Uint8ClampedArray(src);
  switch (name) {
    case 'colorbalance': {
      const tones = { shadows: a.list('shadows', 3) || [0, 0, 0], midtones: a.list('midtones', 3) || [0, 0, 0], highlights: a.list('highlights', 3) || [0, 0, 0] };
      if (a.has('cr') || a.has('mg') || a.has('yb')) tones[toneName(a.str('tone', 'mid'))] = [a.num('cr', 0, -100, 100), a.num('mg', 0, -100, 100), a.num('yb', 0, -100, 100)];
      const keep = a.bool('preserve', true), K = 1.28;
      for (let i = 0; i < n; i++) {
        const o = i * 4; if (!src[o + 3]) continue;
        const r = src[o], g = src[o + 1], b = src[o + 2], l = lum(r, g, b) / 255;
        const ws = 1 - smoothstep(0, 0.5, l), wh = smoothstep(0.5, 1, l), wm = Math.max(0, 1 - ws - wh);
        const d = [0, 1, 2].map((k) => (ws * tones.shadows[k] + wm * tones.midtones[k] + wh * tones.highlights[k]) * K);
        let nr = r + d[0], ng = g + d[1], nb = b + d[2];
        if (keep) { const l1 = lum(nr, ng, nb), l0 = lum(r, g, b); if (l1 > 1) { const f = l0 / l1; nr *= f; ng *= f; nb *= f; } }
        out[o] = nr; out[o + 1] = ng; out[o + 2] = nb;
      }
      return out;
    }
    case 'recolor': {
      const from = a.color('from'), to = a.color('to');
      if (!from || !to) fail('filter recolor needs from=#color to=#color [tol=30 soft=20 light=0|1]');
      const tol = a.num('tol', 30, 0, 180), soft = a.num('soft', 20, 0, 180), useL = a.bool('light', false);
      const hf = rgb2hsl(from.r, from.g, from.b), ht = rgb2hsl(to.r, to.g, to.b), sr = clamp(ht[1] / Math.max(0.02, hf[1]), 0, 4);
      for (let i = 0; i < n; i++) {
        const o = i * 4; if (!src[o + 3]) continue;
        const hs = rgb2hsl(src[o], src[o + 1], src[o + 2]);
        let dh = Math.abs(((hs[0] - hf[0] + 540) % 360) - 180); // 0..180
        const wgt = (1 - smoothstep(tol, tol + Math.max(1e-3, soft), dh)) * smoothstep(0.02, 0.12, hs[1]);
        if (wgt <= 0) continue;
        const nh = hs[0] + (((ht[0] - hf[0] + 540) % 360) - 180) * wgt, ns = clamp(hs[1] * lerp(1, sr, wgt), 0, 1), nl = useL ? clamp(hs[2] + (ht[2] - hf[2]) * wgt, 0, 1) : hs[2];
        const c = hsl2rgb(nh, ns, nl); out[o] = c[0]; out[o + 1] = c[1]; out[o + 2] = c[2];
      }
      return out;
    }
    case 'bloom': {
      const th = a.num('threshold', 0.6, 0, 1), knee = a.num('transition', 0.3, 0.01, 1), amt = a.num('amount', 0.8, 0, 4), rad = a.num('radius', 24, 0.5, 300);
      const P = R.toPremul(src, w, h), B = new Float32Array(P.length);
      for (let i = 0; i < n; i++) {
        const al = P[i * 4 + 3]; if (al <= 0) continue;
        const l = lum(P[i * 4] / al, P[i * 4 + 1] / al, P[i * 4 + 2] / al) / 255, m = smoothstep(th - knee / 2, th + knee / 2, l);
        B[i * 4] = P[i * 4] * m; B[i * 4 + 1] = P[i * 4 + 1] * m; B[i * 4 + 2] = P[i * 4 + 2] * m; B[i * 4 + 3] = al * m;
      }
      const G = R.gaussPremul(B, w, h, 4, rad);
      for (let i = 0; i < n; i++) for (let c = 0; c < 4; c++) {
        const k = i * 4 + c, s = c === 3 ? P[k] : P[k] / 255, g = Math.min(1, (c === 3 ? G[k] : G[k] / 255) * amt);
        P[k] = (s + g - s * g) * (c === 3 ? 1 : 255);
      }
      return R.fromPremul(P, w, h);
    }
    case 'glitch': {
      const type = a.str('type', 'signal'), amt = a.num('amount', 0.5, 0, 1), rng = mulberry32(Math.floor(a.num('seed', 1)) + 7);
      const cp = (dx, dy, sx, sy, k) => { const d = (dy * w + dx) * 4, s = (sy * w + sx) * 4; for (let c = 0; c < k; c++) out[d + c] = src[s + c]; };
      if (type === 'artifact') {
        const cnt = Math.round(8 + amt * 70);
        for (let q = 0; q < cnt; q++) {
          const bw = Math.max(4, Math.round(6 + rng() * w * 0.3 * amt)), bh = Math.max(2, Math.round(3 + rng() * h * 0.08 * amt));
          const bx = Math.floor(rng() * w), by = Math.floor(rng() * h), dx = Math.round((rng() - 0.5) * 2 * amt * w * 0.2), dy = Math.round((rng() - 0.5) * amt * h * 0.04), tint = rng() < 0.3;
          for (let y = by; y < Math.min(h, by + bh); y++) for (let x = bx; x < Math.min(w, bx + bw); x++) {
            const sx = clamp(x + dx, 0, w - 1), sy = clamp(y + dy, 0, h - 1);
            cp(x, y, sx, sy, tint ? 1 : 4); if (tint) out[(y * w + x) * 4 + 3] = src[(sy * w + sx) * 4 + 3];
          }
        }
      } else if (type === 'wave') {
        const period = a.num('period', 60, 4, 4000), ph = rng() * 6.28, vert = a.str('dir', 'h') === 'v', A = amt * 40;
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          const d = Math.round(Math.sin(((vert ? x : y) / period) * 6.2832 + ph) * A + (vnoise((vert ? x : y) / 9, 3.3, 5) - 0.5) * A * 0.6);
          const sx = vert ? x : clamp(x + d, 0, w - 1), sy = vert ? clamp(y + d, 0, h - 1) : y;
          cp(x, y, sx, sy, 4);
        }
      } else if (type === 'signal') {
        const split = Math.round(amt * 10);
        for (let y = 0; y < h;) {
          const bh = 1 + Math.floor(rng() * Math.max(2, h * 0.04)), sh = rng() < amt * 0.5 ? Math.round((rng() - 0.5) * 2 * amt * w * 0.25) : 0;
          for (let yy = y; yy < Math.min(h, y + bh); yy++) for (let x = 0; x < w; x++) {
            const o = (yy * w + x) * 4, xr = clamp(x - sh - split, 0, w - 1), xg = clamp(x - sh, 0, w - 1), xb = clamp(x - sh + split, 0, w - 1), dark = yy % 2 ? 1 : 1 - 0.18 * amt;
            out[o] = src[(yy * w + xr) * 4] * dark; out[o + 1] = src[(yy * w + xg) * 4 + 1] * dark; out[o + 2] = src[(yy * w + xb) * 4 + 2] * dark; out[o + 3] = src[(yy * w + xg) * 4 + 3];
          }
          y += bh;
        }
      } else if (type === 'diverge') {
        const d = amt * 28, ang = (a.num('angle', 0) * Math.PI) / 180, dx = Math.cos(ang) * d, dy = Math.sin(ang) * d, P = R.toPremul(src, w, h), o4 = [0, 0, 0, 0], o2 = [0, 0, 0, 0], O = new Float32Array(P.length);
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          const q = (y * w + x) * 4; bil(P, w, h, x + 0.5 - dx, y + 0.5 - dy, o4); bil(P, w, h, x + 0.5 + dx, y + 0.5 + dy, o2);
          O[q] = o4[0]; O[q + 1] = P[q + 1]; O[q + 2] = o2[2]; O[q + 3] = Math.max(o4[3], P[q + 3], o2[3]);
        }
        return R.fromPremul(O, w, h);
      } else fail('glitch type=artifact|wave|signal|diverge');
      return out;
    }
    case 'halftone': {
      const type = a.str('type', 'newspaper'), s = a.num('size', 8, 2, 200), baseAng = a.num('angle', 45), P = R.toPremul(src, w, h);
      if (!['fullcolor', 'screen', 'newspaper'].includes(type)) fail('halftone type=fullcolor|screen|newspaper');
      const sample = (cx, cy) => { // box-average (5 taps), straight colour 0..255 + alpha
        let r = 0, g = 0, b = 0, al = 0; const o = [0, 0, 0, 0], k = s * 0.25;
        for (const [ox, oy] of [[0, 0], [k, 0], [-k, 0], [0, k], [0, -k]]) { bil(P, w, h, cx + ox, cy + oy, o); r += o[0]; g += o[1]; b += o[2]; al += o[3]; }
        r /= 5; g /= 5; b /= 5; al /= 5;
        return al > 1e-4 ? [r / al, g / al, b / al, al] : [255, 255, 255, 0];
      };
      const layer = (angDeg, inkFn, px, py) => { // returns dot coverage for pixel under a rotated grid
        const an = (angDeg * Math.PI) / 180, ca = Math.cos(an), sa = Math.sin(an);
        const u = (px * ca + py * sa) / s, v = (-px * sa + py * ca) / s, iu = Math.floor(u), iv = Math.floor(v);
        const cu = (iu + 0.5) * s, cv = (iv + 0.5) * s, cx = cu * ca - cv * sa, cy = cu * sa + cv * ca;
        const c = sample(clamp(cx, 0, w - 1), clamp(cy, 0, h - 1)), ink = clamp(inkFn(c), 0, 1);
        const d = Math.hypot((u - iu - 0.5) * s, (v - iv - 0.5) * s), r = s * 0.7071 * Math.sqrt(ink);
        return { cov: clamp(r - d + 0.5, 0, 1), c };
      };
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4, al = src[o + 3]; if (!al) continue;
        const px = x + 0.5, py = y + 0.5;
        if (type === 'newspaper') { const t = layer(baseAng, (c) => 1 - lum(c[0], c[1], c[2]) / 255, px, py).cov, v = 255 * (1 - t * 0.94); out[o] = out[o + 1] = out[o + 2] = v; }
        else if (type === 'screen') { const t = layer(baseAng, (c) => 1 - lum(c[0], c[1], c[2]) / 255 * 0.85, px, py); out[o] = t.c[0]; out[o + 1] = t.c[1]; out[o + 2] = t.c[2]; out[o + 3] = al * t.cov; }
        else if (type === 'fullcolor') {
          const cmyk = (c) => { const r = c[0] / 255, g = c[1] / 255, b = c[2] / 255, k = 1 - Math.max(r, g, b), d = 1 - k || 1; return [(1 - r - k) / d, (1 - g - k) / d, (1 - b - k) / d, k]; };
          const cc = layer(baseAng + 15 - 45, (c) => cmyk(c)[0], px, py).cov, mm = layer(baseAng + 75 - 45, (c) => cmyk(c)[1], px, py).cov, yy = layer(baseAng + 0 - 45, (c) => cmyk(c)[2], px, py).cov, kk = layer(baseAng, (c) => cmyk(c)[3], px, py).cov;
          out[o] = 255 * (1 - cc) * (1 - kk); out[o + 1] = 255 * (1 - mm) * (1 - kk); out[o + 2] = 255 * (1 - yy) * (1 - kk);
        } else fail('halftone type=fullcolor|screen|newspaper');
      }
      return out;
    }
    case 'chroma': {
      const type = a.str('type', 'perspective'), amt = a.num('amount', 4, 0, 200), ang = (a.num('angle', 0) * Math.PI) / 180, c = centre(a, w, h), P = R.toPremul(src, w, h), O = new Float32Array(P.length);
      const maxd = Math.hypot(Math.max(c[0], w - c[0]), Math.max(c[1], h - c[1])) || 1, o1 = [0, 0, 0, 0], o2 = [0, 0, 0, 0];
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const px = x + 0.5, py = y + 0.5;
        const sx = type === 'displacement' ? Math.cos(ang) * amt : ((px - c[0]) / maxd) * amt, sy = type === 'displacement' ? Math.sin(ang) * amt : ((py - c[1]) / maxd) * amt;
        bil(P, w, h, px - sx, py - sy, o1); bil(P, w, h, px + sx, py + sy, o2);
        const q = (y * w + x) * 4; O[q] = o1[0]; O[q + 1] = P[q + 1]; O[q + 2] = o2[2]; O[q + 3] = Math.max(o1[3], P[q + 3], o2[3]);
      }
      return R.fromPremul(O, w, h);
    }
    case 'zoomblur': case 'spinblur': {
      const amt = a.num(name === 'zoomblur' ? 'amount' : 'angle', name === 'zoomblur' ? 0.2 : 12), c = centre(a, w, h), P = R.toPremul(src, w, h), O = new Float32Array(P.length);
      const maxd = Math.hypot(Math.max(c[0], w - c[0]), Math.max(c[1], h - c[1])) || 1, N = Math.round(clamp(a.num('samples', 0) || (name === 'zoomblur' ? Math.abs(amt) * maxd * 0.5 : Math.abs(amt) * 1.2 + 4), 6, 64));
      const o = [0, 0, 0, 0];
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const dx = x + 0.5 - c[0], dy = y + 0.5 - c[1]; let s0 = 0, s1 = 0, s2 = 0, s3 = 0;
        for (let k = 0; k < N; k++) {
          const t = N > 1 ? k / (N - 1) - 0.5 : 0; let sx, sy;
          if (name === 'zoomblur') { const sc = 1 + amt * t; sx = c[0] + dx * sc; sy = c[1] + dy * sc; }
          else { const th = ((amt * t) * Math.PI) / 180, cs = Math.cos(th), sn = Math.sin(th); sx = c[0] + dx * cs - dy * sn; sy = c[1] + dx * sn + dy * cs; }
          bil(P, w, h, sx, sy, o); s0 += o[0]; s1 += o[1]; s2 += o[2]; s3 += o[3];
        }
        const q = (y * w + x) * 4; O[q] = s0 / N; O[q + 1] = s1 / N; O[q + 2] = s2 / N; O[q + 3] = s3 / N;
      }
      return R.fromPremul(O, w, h);
    }
    case 'twirl': case 'bulge': {
      const c = centre(a, w, h), rad = a.num('radius', Math.min(w, h) / 2, 1, 5000), P = R.toPremul(src, w, h), O = new Float32Array(P.length), o = [0, 0, 0, 0];
      const ang = (a.num('angle', 90) * Math.PI) / 180, amt = a.num('amount', 0.5, -1, 1);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const dx = x + 0.5 - c[0], dy = y + 0.5 - c[1], d = Math.hypot(dx, dy), q = (y * w + x) * 4;
        if (d >= rad) { O[q] = P[q]; O[q + 1] = P[q + 1]; O[q + 2] = P[q + 2]; O[q + 3] = P[q + 3]; continue; }
        const t = 1 - d / rad; let sx, sy;
        if (name === 'twirl') { const th = ang * t * t, cs = Math.cos(th), sn = Math.sin(th); sx = c[0] + dx * cs - dy * sn; sy = c[1] + dx * sn + dy * cs; }
        else { const f = 1 - amt * (1 - (d / rad) * (d / rad)); sx = c[0] + dx * f; sy = c[1] + dy * f; }
        bil(P, w, h, sx, sy, o); O[q] = o[0]; O[q + 1] = o[1]; O[q + 2] = o[2]; O[q + 3] = o[3];
      }
      return R.fromPremul(O, w, h);
    }
    case 'scales': {
      // procedural overlapping scales (fish-scale / dragon-hide / shingles), written as an opaque neutral-grey relief for a
      // blend=overlay|soft-light|multiply layer: each scale is a lit dome, the free edge is rimmed, the scale above casts a
      // shadow on the one below, optional per-scale tone variation.
      const sz = a.num('size', 18, 3, 400), asp = a.num('aspect', 0.9, 0.3, 2), ang = (a.num('angle', 0, -360, 360) * Math.PI) / 180, amt = a.num('amount', 0.8, 0, 1.5);
      const vary = a.num('vary', 0.12, 0, 1), seed = Math.floor(a.num('seed', 1)), ld = (a.num('dir', 135, -360, 360) * Math.PI) / 180, edge = a.num('edge', 1, 0, 3);
      const wob = a.num('wobble', 0, 0, 1);
      const R0 = sz / 2, rh = R0 * asp, ca = Math.cos(ang), sa = Math.sin(ang);
      const lx = Math.cos(ld), ly = -Math.sin(ld), lz = 0.75, ll = Math.hypot(lx, ly, lz), Lx = lx / ll, Ly = ly / ll, Lz = lz / ll;
      const hash = (i, j) => { let x = (Math.imul(i, 374761393) + Math.imul(j, 668265263) + Math.imul(seed, 1442695041)) | 0; x = Math.imul(x ^ (x >>> 13), 1274126177); return ((x ^ (x >>> 16)) >>> 0) / 4294967296; };
      const centre = (r, u) => { const off = r & 1 ? R0 : 0, c = Math.round((u - off) / sz); return [c * sz + off + (wob ? (hash(r, c) - 0.5) * wob * R0 * 0.5 : 0), r * rh, c]; };
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4, u = x * ca + y * sa, v = -x * sa + y * ca;
        let hit = null;
        for (let r = Math.floor((v - R0) / rh); r <= Math.floor((v + R0) / rh) + 1 && !hit; r++) {
          for (const du of [0, -R0, R0]) { // the nearest centre of that row, plus its neighbours (rows are offset by half a scale)
            const [cu, cv, c] = centre(r, u + du);
            const d = Math.hypot(u - cu, v - cv);
            if (d < R0) { hit = { r, cu, cv, c, d }; break; }
          }
        }
        let val = 0.5;
        if (hit) {
          const nx = (u - hit.cu) / R0, ny = (v - hit.cv) / R0, d = hit.d / R0, nz = Math.sqrt(Math.max(0, 1 - d * d)) * 0.8 + 0.2;
          // rotate the surface normal back to screen space for lighting
          const sx = nx * ca - ny * sa, sy = nx * sa + ny * ca, nl = Math.hypot(sx, sy, nz);
          const lit = (sx * Lx + sy * Ly + nz * Lz) / nl;
          const rim = smoothstep(0.62, 1, d) * (ny > -0.2 ? 1 : 0.25) * edge;
          // shadow cast by the scales of the row above onto this one
          let occ = 0;
          for (const du of [-R0, 0, R0]) { const [cu, cv] = centre(hit.r - 1, u + du); const dd = Math.hypot(u - cu, v - cv) / R0; if (dd >= 1) occ = Math.max(occ, 1 - smoothstep(1, 1.45, dd)); }
          const spec = Math.pow(Math.max(0, lit - 0.72) / 0.28, 2.2);
          val = 0.5 + amt * (0.62 * (lit - 0.62) - 0.5 * rim - 0.42 * occ * edge + 0.28 * spec) + (hash(hit.r, hit.c) - 0.5) * vary * amt;
        }
        const g = clamp(val, 0, 1) * 255;
        out[o] = out[o + 1] = out[o + 2] = g; out[o + 3] = 255;
      }
      return out;
    }
    case 'perlin': {
      const amt = a.num('amount', 40, 0, 255), sc = a.num('scale', 30, 1, 2000), oct = Math.round(a.num('octaves', 3, 1, 8)), seed = a.num('seed', 1), mono = a.bool('mono', true), og = a.origin || [0, 0];
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4; if (!src[o + 3]) continue;
        const X = (x + og[0]) / sc, Y = (y + og[1]) / sc, n = (fbm(X, Y, seed, oct) - 0.5) * 2 * amt;
        if (mono) { out[o] = src[o] + n; out[o + 1] = src[o + 1] + n; out[o + 2] = src[o + 2] + n; }
        else { out[o] = src[o] + n; out[o + 1] = src[o + 1] + (fbm(X + 17, Y, seed + 3, oct) - 0.5) * 2 * amt; out[o + 2] = src[o + 2] + (fbm(X, Y + 31, seed + 5, oct) - 0.5) * 2 * amt; }
      }
      return out;
    }
    default: return fail(`unknown filter '${name}'`);
  }
}
module.exports = { NAMES, run };
