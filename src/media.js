'use strict';
// ArtRage-style simulated traditional media.
//  * mode=bristle  - every bristle is an agent with its own colour + paint load: it runs dry along the stroke, catches on the
//                    canvas tooth when dry (dry-brush), picks up and mixes wet paint (RYB), deposits paint thickness.
//  * mode=knife    - palette knife: a rigid blade that drags, mixes and levels wet paint (colour + thickness).
//  * thickness     - per-layer height map (resource 'H<layerId>', 8 bit) written by those tools; `relight()` turns it (plus the
//                    shared canvas grain) into impasto lighting at render time, so the paint is lit non-destructively.
//  * waterFx()     - watercolour granulation + back-run blooms (post effect of the buffered painter in engine.js).
//  * commands      - `light` (light direction, per-layer lighting, bake, clear) and `texture` (shared canvas grain).
const { clamp, lerp, smoothstep, mulberry32, grainValue, fbm, hash2, clipRect, fail } = require('./util');
const { mixPaint } = require('./color');
const E = () => require('./engine');

const LIGHT_DEFAULT = { angle: 135, elev: 45, depth: 1, gloss: 0.28 };
const lightSettings = (doc) => Object.assign({}, LIGHT_DEFAULT, (doc.settings && doc.settings.light) || {});

/** Shared canvas grain (doc.settings.canvas) overrides the per-brush grain so every dry medium bites into the same canvas. */
function grainFn(ctx, b) {
  const c = ctx.grain, own = !c || !c.type || c.type === 'none';
  const type = own ? b.graintype : c.type, scale = own ? b.grainscale : c.scale, seed = own ? b.seed : c.seed;
  return (x, y) => grainValue(type, x, y, scale, seed);
}

// ---------------------------------------------------------------------------------------------------------------- setup
function setup(ctx, b, items) {
  const { W, H } = ctx, eng = E();
  const P = eng.prepare(b, ctx.signals, ctx.swatches);
  const P2 = eng.prepare(b, ctx.signals, ctx.swatches), r2 = mulberry32(Math.floor(b.seed * 7919) + 13);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const it of items) eng.walk(b, it, r2, P2, (d) => { const r = d.rad * 1.2 + 3 + d.size * b.scatter; x0 = Math.min(x0, d.x - r); x1 = Math.max(x1, d.x + r); y0 = Math.min(y0, d.y - r); y1 = Math.max(y1, d.y + r); });
  if (!Number.isFinite(x0)) return null;
  const bb = clipRect([x0, y0, x1 - x0, y1 - y0], W, H);
  if (!bb) return null;
  const [bx, by, bw, bh] = bb;
  const Wf = new Float32Array(bw * bh * 4), T = new Uint8Array(bw * bh), Hh = new Float32Array(bw * bh);
  const h8 = ctx.thick ? ctx.thick.read() : null;
  for (let j = 0; j < bh; j++) for (let i = 0; i < bw; i++) {
    const gi = (by + j) * W + bx + i, o = gi * 4, q = (j * bw + i) * 4, a = ctx.data[o + 3] / 255;
    Wf[q] = ctx.data[o] * a; Wf[q + 1] = ctx.data[o + 1] * a; Wf[q + 2] = ctx.data[o + 2] * a; Wf[q + 3] = a;
    if (h8) Hh[j * bw + i] = h8[gi] / 255;
  }
  let G = null;
  if (b.grain > 0 && b.mode === 'bristle') {
    const gf = grainFn(ctx, b), sc = (ctx.grain && ctx.grain.scale) || b.grainscale; G = new Float32Array(bw * bh);
    for (let j = 0; j < bh; j++) for (let i = 0; i < bw; i++) G[j * bw + i] = 0.5 * gf(bx + i, by + j) + 0.5 * grainValue('rough', bx + i, by + j, Math.max(1.5, sc * 1.6), (b.seed | 0) + 3); // weave + irregular tooth
  }
  return { W, H, bb, bx, by, bw, bh, Wf, T, Hh, G, P, rng: mulberry32(Math.floor(b.seed * 7919) + 13), useH: !!ctx.thick && b.thick > 0 };
}
/** Blend each height sample with its neighbourhood (and spread one pixel past the stroke edge): individual bristle ridges merge
 *  into believable paint clumps and the paint edge gets a soft shoulder instead of a razor-sharp step. */
function softenH(S, amount) {
  const { bw, bh, Hh, T } = S, T2 = S.T2 || (S.T2 = Uint8Array.from(T)), prev = Uint8Array.from(T2);
  for (let j = 0; j < bh; j++) for (let i = 0; i < bw; i++) {
    const q = j * bw + i;
    if (prev[q]) continue;
    if ((i > 0 && prev[q - 1]) || (i < bw - 1 && prev[q + 1]) || (j > 0 && prev[q - bw]) || (j < bh - 1 && prev[q + bw])) T2[q] = 1;
  }
  const src = Float32Array.from(Hh);
  for (let j = 0; j < bh; j++) for (let i = 0; i < bw; i++) {
    const q = j * bw + i;
    if (!T2[q]) continue;
    let sum = 0, n = 0;
    for (let y = Math.max(0, j - 1); y <= Math.min(bh - 1, j + 1); y++) for (let x = Math.max(0, i - 1); x <= Math.min(bw - 1, i + 1); x++) { sum += src[y * bw + x]; n++; }
    Hh[q] = src[q] * (1 - amount) + (sum / n) * amount;
  }
}
function commit(ctx, S) {
  const { W, bx, by, bw, bh, Wf, T, Hh, bb } = S, sel = ctx.sel;
  if (S.useH) { const am = S.soften == null ? 0.6 : S.soften; softenH(S, am); softenH(S, am); }
  const dc = new Uint8ClampedArray(ctx.data.buffer, ctx.data.byteOffset, ctx.data.length), T2 = S.T2 || T;
  ctx.beforeWrite(bb);
  const hd = S.useH ? ctx.thick.write(bb) : null;
  for (let j = 0; j < bh; j++) for (let i = 0; i < bw; i++) {
    const q0 = j * bw + i, tc = T[q0], th = T2[q0];
    if (!tc && !th) continue;
    const gi = (by + j) * W + bx + i, o = gi * 4, q = q0 * 4, m = sel ? sel[gi] / 255 : 1;
    if (m <= 0) continue;
    if (hd && th) hd[gi] = Math.round(clamp(hd[gi] + (Hh[q0] * 255 - hd[gi]) * m, 0, 255));
    if (!tc) continue;
    const oa = dc[o + 3] / 255, or = dc[o] * oa, og = dc[o + 1] * oa, ob = dc[o + 2] * oa;
    const fa = oa + (Wf[q + 3] - oa) * m, fr = or + (Wf[q] - or) * m, fg = og + (Wf[q + 1] - og) * m, fb = ob + (Wf[q + 2] - ob) * m;
    if (ctx.alphaLock) { if (oa === 0 || fa <= 0.001) continue; dc[o] = fr / fa; dc[o + 1] = fg / fa; dc[o + 2] = fb / fa; continue; }
    if (fa <= 0.0005) { dc[o + 3] = 0; continue; }
    dc[o] = fr / fa; dc[o + 1] = fg / fa; dc[o + 2] = fb / fa; dc[o + 3] = fa * 255;
  }
}

// ---------------------------------------------------------------------------------------------------------------- bristles
function layout(N, flat, seed) {
  const rng = mulberry32((seed | 0) + 4242), ux = new Float32Array(N), uy = new Float32Array(N), tn = new Float32Array(N), st = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    if (N === 1) { ux[i] = 0; uy[i] = 0; }
    else if (flat) { ux[i] = (rng() - 0.5) * 0.25; uy[i] = -1 + (2 * (i + 0.5)) / N + (rng() - 0.5) * (1 / N); }
    else { const r = Math.sqrt((i + 0.5) / N) * 0.93, th = i * 2.399963 + rng() * 0.3; ux[i] = r * Math.cos(th); uy[i] = r * Math.sin(th); }
    tn[i] = rng(); st[i] = 0.5 + rng();
  }
  return { ux, uy, tn, st };
}

function paintBristle(ctx, b, items, color) {
  const S = setup(ctx, b, items);
  if (!S) return { bbox: null, dabs: 0 };
  const { bx, by, bw, bh, Wf, T, Hh, G, P, rng } = S;
  const N = Math.round(clamp(b.bristles, 1, 300)), flat = b.tip === 'hair' || b.tip === 'square', L = layout(N, flat, b.seed);
  const base = [color.r, color.g, color.b], tmp = [0, 0, 0], mixed = [0, 0, 0];
  const cr = new Float32Array(N), cg = new Float32Array(N), cb = new Float32Array(N), ld = new Float32Array(N);
  const toneAmt = b.tone * 45, gs = b.grain, thin = b.thin, load0 = b.load;
  const thickAmt = S.useH ? b.thick * (1 - thin) * 0.3 : 0;
  let dabs = 0;
  for (const it of items) {
    for (let k = 0; k < N; k++) { cr[k] = base[0]; cg[k] = base[1]; cb[k] = base[2]; ld[k] = load0 * (0.88 + 0.12 * L.tn[(k * 7) % N]); }
    let prev = null, trav = 0;
    dabs += E().walk(b, it, rng, P, (d) => {
      const ds = prev ? Math.hypot(d.x - prev.x, d.y - prev.y) : 0; prev = d; trav += ds;
      const ca = Math.cos(d.ang), sa = Math.sin(d.ang), rad = d.rad, rn = flat ? 1 : d.rnd;
      let rb = N === 1 ? rad : Math.max(0.6, flat ? (rad * 2.5) / N : rad * Math.sqrt(1 / N) * 1.18);
      rb *= 1 + 0.8 * thin;
      const soft = Math.max(1, rb * (1 - d.hard)), ir = Math.ceil(rb + 1);
      for (let k = 0; k < N; k++) {
        const wv = Math.sin(trav * 0.045 + k * 2.3) * 0.5 + Math.sin(trav * 0.017 + k * 5.1) * 0.5; // bristles drift sideways a little: streaks are not ruler-straight
        const ox = L.ux[k] * rad, oy = L.uy[k] * rad * rn + wv * rad * 0.07;
        const px = d.x + ox * ca - oy * sa, py = d.y + ox * sa + oy * ca;
        const cx = Math.floor(px) - bx, cy = Math.floor(py) - by;
        if (cx < -ir || cy < -ir || cx >= bw + ir || cy >= bh + ir) continue;
        // --- pick up wet paint under the bristle
        if (b.pickup > 0 && ds > 0 && cx >= 0 && cy >= 0 && cx < bw && cy < bh) {
          const q = (cy * bw + cx) * 4, pa = Wf[q + 3];
          if (pa > 0.03) {
            const pr = Wf[q] / pa, pg = Wf[q + 1] / pa, pb = Wf[q + 2] / pa;
            if (ld[k] < 0.04) { cr[k] = pr; cg[k] = pg; cb[k] = pb; } else {
              const pk = Math.min(1, b.pickup * pa * Math.min(1, ds * 0.07) * (1 - 0.6 * ld[k]));
              mixed[0] = cr[k]; mixed[1] = cg[k]; mixed[2] = cb[k];
              const m = mixPaint(mixed, [pr, pg, pb], pk, tmp); cr[k] = m[0]; cg[k] = m[1]; cb[k] = m[2];
            }
            ld[k] = Math.min(1, ld[k] + Math.min(1, b.pickup * pa * Math.min(1, ds * 0.07)) * 0.3);
          }
        }
        const avail = ld[k];
        if (avail > 0.012 && d.alpha > 0.001) {
          const theta = (1 - avail) * gs * (1 - thin), tv = toneAmt ? (L.tn[k] - 0.5) * toneAmt : 0;
          const fade = smoothstep(0, 0.35, avail) * (1 - 0.65 * thin) * d.alpha * b.opacity;
          const r0 = clamp(cr[k] + tv, 0, 255), g0 = clamp(cg[k] + tv, 0, 255), b0 = clamp(cb[k] + tv, 0, 255);
          const x0 = Math.max(0, cx - ir), x1 = Math.min(bw - 1, cx + ir), y0 = Math.max(0, cy - ir), y1 = Math.min(bh - 1, cy + ir);
          const ridge = 0.82 + 0.36 * L.tn[k];
          for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
            const dist = Math.hypot(bx + x + 0.5 - px, by + y + 0.5 - py);
            let e = (rb + 0.5 - dist) / soft;
            if (e <= 0) continue;
            e = e >= 1 ? 1 : e * e * (3 - 2 * e);
            const qi = y * bw + x;
            let cov = 1;
            if (G) { const t = clamp((G[qi] - theta) / 0.25 + 0.55, 0, 1); cov = t * t * (3 - 2 * t); }
            const s = fade * cov * e;
            if (s <= 0.003) continue;
            const q = qi * 4, A0 = Wf[q + 3], kk = 1 - s;
            let r = r0, g = g0, bl = b0;
            if (b.mix > 0 && A0 > 0.02) { const mm = b.mix * 0.75 * Math.min(1, A0 * 1.2); r = lerp(r, Wf[q] / A0, mm); g = lerp(g, Wf[q + 1] / A0, mm); bl = lerp(bl, Wf[q + 2] / A0, mm); }
            Wf[q] = Wf[q] * kk + r * s; Wf[q + 1] = Wf[q + 1] * kk + g * s; Wf[q + 2] = Wf[q + 2] * kk + bl * s; Wf[q + 3] = A0 * kk + s;
            if (thickAmt) {
              if (N === 1) { const f = dist / (rb + 0.5), dome = Math.sqrt(Math.max(0, 1 - f * f)); Hh[qi] = Math.max(Hh[qi], Hh[qi] + (b.thick * (1 - thin) * dome - Hh[qi]) * s); } // gloop: a round bead
              else Hh[qi] = Math.min(1, Hh[qi] + s * thickAmt * (0.3 + 0.7 * avail) * ridge * e);
            }
            T[qi] = 1;
          }
        }
        // --- the bristle uses up / re-dips its paint
        if (ds > 0) {
          if (b.dry > 0) ld[k] = Math.max(0, ld[k] - ((b.dry * ds) / (b.size * 4)) * L.st[k]);
          if (b.reload > 0) {
            const re = 1 - Math.pow(1 - b.reload, Math.max(1, ds));
            cr[k] = lerp(cr[k], base[0], re); cg[k] = lerp(cg[k], base[1], re); cb[k] = lerp(cb[k], base[2], re); ld[k] += (load0 - ld[k]) * re;
          }
        }
      }
    });
  }
  commit(ctx, S);
  return { bbox: S.bb, dabs };
}

// ---------------------------------------------------------------------------------------------------------------- palette knife
function paintKnife(ctx, b, items, color) {
  const S = setup(ctx, b, items);
  if (!S) return { bbox: null, dabs: 0 };
  const { bx, by, bw, bh, Wf, T, Hh, P, rng } = S, eng = E();
  const D = { cx: 0, cy: 0, rad: 1, cos: 1, sin: 0, rnd: b.roundness, shape: 1, sides: 4, inner: 0.45, tex: null, hard: b.hardness, aa: !!b.aa };
  S.useH = !!ctx.thick && (b.thick > 0 || ctx.thick.read() !== null); S.soften = 0.35;
  const useH = S.useH, base = [color.r, color.g, color.b], seedK = b.seed | 0;
  const rate = (1 - b.length) * (0.3 + 0.7 * b.pickup), tmp = [0, 0, 0], loc = [0, 0, 0];
  const MAXC = 96, sw = new Float32Array(MAXC), sr = new Float32Array(MAXC), sg = new Float32Array(MAXC), sb = new Float32Array(MAXC), sa = new Float32Array(MAXC), sh = new Float32Array(MAXC);
  let dabs = 0;
  for (const it of items) {
    // the blade is a row of columns; every column carries its own paint (premultiplied colour + amount) and thickness,
    // so colours drag out in parallel streaks instead of averaging into one slab
    let N = 0, car = null, hc = null;
    dabs += eng.walk(b, it, rng, P, (d) => {
      D.cx = d.x; D.cy = d.y; D.rad = d.rad; D.cos = Math.cos(d.ang); D.sin = Math.sin(d.ang); D.rnd = d.rnd; D.hard = d.hard;
      const n = clamp(Math.round(d.rad), 3, MAXC);
      if (n !== N) { // (re)allocate when the blade width changes, keeping what is carried
        const nc = new Float32Array(n * 4), nh = new Float32Array(n);
        for (let k = 0; k < n; k++) {
          if (car) { const j = Math.min(N - 1, Math.floor(((k + 0.5) / n) * N)); for (let c = 0; c < 4; c++) nc[k * 4 + c] = car[j * 4 + c]; nh[k] = hc[j]; }
          else if (b.load > 0) { nc[k * 4] = base[0] * b.load; nc[k * 4 + 1] = base[1] * b.load; nc[k * 4 + 2] = base[2] * b.load; nc[k * 4 + 3] = b.load; nh[k] = b.thick * 0.6; }
        }
        car = nc; hc = nh; N = n;
      }
      sw.fill(0, 0, N); sr.fill(0, 0, N); sg.fill(0, 0, N); sb.fill(0, 0, N); sa.fill(0, 0, N); sh.fill(0, 0, N);
      eng.dabPixels(D, bx, by, bw, bh, (i, a, tone, x, y, u) => {
        const k = clamp(Math.floor((u * 0.5 + 0.5) * N), 0, N - 1), q = i * 4;
        sw[k] += a; sr[k] += a * Wf[q]; sg[k] += a * Wf[q + 1]; sb[k] += a * Wf[q + 2]; sa[k] += a * Wf[q + 3]; sh[k] += a * Hh[i];
      });
      for (let k = 0; k < N; k++) { // an empty blade column adopts the paint under it
        if (sw[k] <= 0 || car[k * 4 + 3] >= 0.02 || sa[k] / sw[k] < 0.02) continue;
        car[k * 4] = sr[k] / sw[k]; car[k * 4 + 1] = sg[k] / sw[k]; car[k * 4 + 2] = sb[k] / sw[k]; car[k * 4 + 3] = sa[k] / sw[k]; hc[k] = sh[k] / sw[k];
      }
      const strength = d.alpha * b.smudge * b.opacity;
      eng.dabPixels(D, bx, by, bw, bh, (i, a, tone, x, y, u) => {
        const k = clamp(Math.floor((u * 0.5 + 0.5) * N), 0, N - 1), ca = car[k * 4 + 3];
        if (ca <= 0.01) return;
        let s = a * strength * (0.82 + 0.36 * hash2(Math.floor((u * d.rad) / 1.3), 7, seedK)); // fine streaks fixed in the blade
        if (s <= 0.0005) return;
        const ad = Math.min(1, ca * 2.2), kd = ad / ca, q = i * 4, kk = 1 - s;
        Wf[q] = Wf[q] * kk + car[k * 4] * kd * s; Wf[q + 1] = Wf[q + 1] * kk + car[k * 4 + 1] * kd * s; Wf[q + 2] = Wf[q + 2] * kk + car[k * 4 + 2] * kd * s; Wf[q + 3] = Wf[q + 3] * kk + ad * s;
        if (useH) {
          Hh[i] += (hc[k] - Hh[i]) * Math.min(1, s * b.flat * 1.4);
          const au = Math.abs(u); if (au > 0.8 && ca > 0.1) Hh[i] = Math.min(1, Hh[i] + s * (b.thick + 0.1) * 0.5 * ((au - 0.8) / 0.2)); // paint squeezed out at the blade's sides
        }
        T[i] = 1;
      });
      // every column keeps most of its load and slowly takes on what it passes over (colours mix like pigment)
      for (let k = 0; k < N; k++) {
        if (sw[k] <= 0) continue;
        const ma = sa[k] / sw[k], ca = car[k * 4 + 3], o = k * 4;
        if (rate > 0 && ma > 0.01) {
          if (ca > 0.01) {
            const w = Math.min(1, ((rate * ma) / (ma + ca * 0.5)) * 1.6);
            loc[0] = sr[k] / sa[k]; loc[1] = sg[k] / sa[k]; loc[2] = sb[k] / sa[k];
            const m = mixPaint([car[o] / ca, car[o + 1] / ca, car[o + 2] / ca], loc, w, tmp), na = lerp(ca, ma, rate);
            car[o] = m[0] * na; car[o + 1] = m[1] * na; car[o + 2] = m[2] * na; car[o + 3] = na;
          } else { car[o] = sr[k] / sw[k]; car[o + 1] = sg[k] / sw[k]; car[o + 2] = sb[k] / sw[k]; car[o + 3] = ma; }
        } else if (rate > 0) { const f = 1 - rate * 0.5; car[o] *= f; car[o + 1] *= f; car[o + 2] *= f; car[o + 3] *= f; }
        hc[k] = lerp(hc[k], sh[k] / sw[k], rate);
      }
      if (N > 3) { // a blade is rigid and the paint is viscous: neighbouring columns exchange a little
        const prev = Float32Array.from(car);
        for (let k = 1; k < N - 1; k++) for (let c = 0; c < 4; c++) car[k * 4 + c] = prev[k * 4 + c] * 0.76 + (prev[(k - 1) * 4 + c] + prev[(k + 1) * 4 + c]) * 0.12;
      }
    });
  }
  commit(ctx, S);
  return { bbox: S.bb, dabs };
}

function paint(ctx, b, items, color) { return b.mode === 'knife' ? paintKnife(ctx, b, items, color) : paintBristle(ctx, b, items, color); }

// ---------------------------------------------------------------------------------------------------------------- watercolour
/** Granulation (pigment settles in grain valleys) and blooms/back-runs, applied to the stroke coverage in place. */
function waterFx(Af, bw, bh, bx, by, b, ctx) {
  const gf = b.granul > 0 ? grainFn(ctx, b) : null, sc = Math.max(5, b.size * 0.45);
  for (let j = 0; j < bh; j++) for (let i = 0; i < bw; i++) {
    const q = j * bw + i;
    let v = Af[q];
    if (v <= 0.003) continue;
    const x = bx + i, y = by + j;
    if (gf) v *= 1 + b.granul * (0.5 - gf(x, y)) * 1.5;
    if (b.bloom > 0) {
      const n = fbm(x / sc, y / sc, (b.seed | 0) + 5, 3), blob = smoothstep(0.54, 0.64, n), rim = 4 * blob * (1 - blob);
      v *= 1 - b.bloom * 0.7 * blob * smoothstep(0.3, 0.9, v);
      v *= 1 + b.bloom * 0.55 * rim;
    }
    Af[q] = clamp(v, 0, 1);
  }
}

// ---------------------------------------------------------------------------------------------------------------- impasto lighting
let gCache = { key: '', arr: null };
function canvasGrainFn(cv, W, H) {
  if (W * H > 16e6) return (x, y) => grainValue(cv.type, x, y, cv.scale, cv.seed);
  const key = [cv.type, cv.scale, cv.seed, W, H].join('|');
  if (gCache.key !== key) {
    const a = new Float32Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) a[y * W + x] = grainValue(cv.type, x, y, cv.scale, cv.seed);
    gCache = { key, arr: a };
  }
  const arr = gCache.arr;
  return (x, y) => arr[y * W + x];
}
/** Lit copy of layer pixels for rect [x,y,w,h] (null when the layer has neither thickness nor canvas bump). */
function relight(doc, l, res, rect) {
  const hr = doc.getRes('H' + l.id), cv = doc.settings.canvas;
  const bump = !!(cv && cv.type && cv.type !== 'none' && cv.depth > 0);
  if (!hr && !bump) return null;
  const ls = lightSettings(doc), W = doc.width, Hc = doc.height, [rx, ry, rw, rh] = rect, hw = rw + 2, hh = rh + 2;
  const hb = new Float32Array(hw * hh), hs = ls.depth * 5, gf = bump ? canvasGrainFn(cv, W, Hc) : null;
  for (let j = 0; j < hh; j++) {
    const y = clamp(ry + j - 1, 0, Hc - 1);
    for (let i = 0; i < hw; i++) {
      const x = clamp(rx + i - 1, 0, W - 1), h = hr ? hr.data[y * W + x] / 255 : 0;
      let v = h * hs;
      if (gf) v += (gf(x, y) - 0.5) * cv.depth * 2.4 * (1 - 0.8 * Math.min(1, h * 2.5));
      hb[j * hw + i] = v;
    }
  }
  const az = (ls.angle * Math.PI) / 180, el = (ls.elev * Math.PI) / 180;
  const Lx = Math.cos(az) * Math.cos(el), Ly = -Math.sin(az) * Math.cos(el), Lz = Math.max(0.05, Math.sin(el));
  let hx = Lx, hy = Ly, hz = Lz + 1; const hl = Math.hypot(hx, hy, hz); hx /= hl; hy /= hl; hz /= hl;
  const exp = 16 + ls.gloss * 70, flatSpec = Math.pow(hz, exp), out = new Uint8ClampedArray(rw * rh * 4), src = res.data;
  for (let j = 0; j < rh; j++) for (let i = 0; i < rw; i++) {
    const so = ((ry + j) * W + rx + i) * 4, oo = (j * rw + i) * 4, a = src[so + 3];
    out[oo + 3] = a;
    if (!a) continue;
    const c = (j + 1) * hw + i + 1, gx = (hb[c + 1] - hb[c - 1]) * 0.5, gy = (hb[c + hw] - hb[c - hw]) * 0.5, inv = 1 / Math.sqrt(gx * gx + gy * gy + 1);
    const nx = -gx * inv, ny = -gy * inv, nz = inv;
    const sh = clamp((nx * Lx + ny * Ly + nz * Lz) / Lz - 1, -1, 1);
    let r = src[so], g = src[so + 1], bl = src[so + 2];
    if (sh >= 0) { const f = Math.min(1, sh * 0.75); r += (255 - r) * f; g += (255 - g) * f; bl += (255 - bl) * f; } else { const f = 1 + sh * 0.7; r *= f; g *= f; bl *= f; }
    const nh = nx * hx + ny * hy + nz * hz;
    if (nh > 0 && ls.gloss > 0) {
      const hp = hr ? hr.data[(ry + j) * W + rx + i] / 255 : 0;
      const sp = Math.max(0, Math.pow(nh, exp) - flatSpec) * ls.gloss * 1.6 * (hp > 0.02 ? 1 : 0.3);
      if (sp > 0) { const f = Math.min(1, sp); r += (255 - r) * f; g += (255 - g) * f; bl += (255 - bl) * f; }
    }
    out[oo] = r; out[oo + 1] = g; out[oo + 2] = bl;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------- commands
function build(h) {
  const { parseLayerList } = h;
  const pixelLayers = (doc, a) => {
    const s = a.str('layers', a.str('layer'));
    if (s === undefined) return [doc.layer()];
    if (String(s).toLowerCase() === 'all') return doc.layers.filter((l) => l.type === 'pixel');
    return parseLayerList(doc, s).filter((l) => l.type === 'pixel');
  };
  const lightCmd = (S) => {
    const { doc, a } = S, sub = (a.pos[0] || '').toLowerCase(), ls = Object.assign({}, doc.settings.light || {});
    let changed = false;
    for (const [k, lo, hi] of [['angle', -360, 360], ['elev', 5, 90], ['depth', 0, 8], ['gloss', 0, 1]]) if (a.has(k)) { ls[k] = a.num(k, LIGHT_DEFAULT[k], lo, hi); changed = true; }
    if (changed) doc.settings.light = ls;
    const lit = () => doc.layers.filter((l) => l.thick).map((l) => 'L' + l.id).join(',') || 'none';
    const cur = lightSettings(doc), cv = doc.settings.canvas;
    const status = () => `light angle=${cur.angle} elev=${cur.elev} depth=${cur.depth} gloss=${cur.gloss} | lit layers: ${lit()} | canvas grain: ${cv && cv.type !== 'none' ? `${cv.type} scale=${cv.scale} depth=${cv.depth}` : 'none'}`;
    if (!sub) { a.finish(); Object.assign(cur, doc.settings.light || {}); return (changed ? 'set ' : '') + status(); }
    const ls2 = pixelLayers(doc, a); a.finish();
    Object.assign(cur, doc.settings.light || {});
    if (sub === 'on') { for (const l of ls2) l.thick = true; return `lighting on for ${ls2.map((l) => 'L' + l.id).join(',')}; ${status()}`; }
    if (sub === 'off') { for (const l of ls2) l.thick = false; return `lighting off for ${ls2.map((l) => 'L' + l.id).join(',')} (thickness kept)`; }
    if (sub === 'clear') { for (const l of ls2) if (doc.hasRes('H' + l.id)) doc.setRes('H' + l.id, null); return `thickness cleared on ${ls2.map((l) => 'L' + l.id).join(',')}`; }
    if (sub === 'bake') {
      const out = [];
      for (const l of ls2) {
        const r = doc.getRes('L' + l.id), lit2 = r && relight(doc, l, r, [0, 0, doc.width, doc.height]);
        if (!lit2) continue;
        doc.touchAll('L' + l.id); r.data.set(lit2); r.dirty = true;
        if (doc.hasRes('H' + l.id)) doc.setRes('H' + l.id, null);
        l.thick = false; out.push('L' + l.id);
      }
      return out.length ? `baked lighting into ${out.join(',')} (thickness map dropped; PSD export now contains the lit look)` : 'nothing to bake (layer has no thickness / canvas grain)';
    }
    return fail('light [angle= elev= depth= gloss=] | light on|off|clear|bake [layers=all|L1,L2]');
  };
  const textureCmd = (S) => {
    const { doc, a } = S, first = (a.pos[0] || '').toLowerCase();
    const type = first && first !== 'on' ? first : a.str('type', 'canvas');
    const lay = a.str('layers', a.str('layer'));
    if (type === 'off' || type === 'none') { a.finish(); doc.settings.canvas = null; return 'canvas texture removed (brush grain is per-brush again)'; }
    if (!['canvas', 'paper', 'noise', 'rough'].includes(type)) { a.finish(); fail('texture <canvas|paper|noise|rough|off> [scale=2.2 depth=0.4 seed=1 layers=all|ids]'); }
    const cur = doc.settings.canvas || {};
    doc.settings.canvas = { type, scale: a.num('scale', cur.scale || 2.2, 0.3, 60), depth: a.num('depth', cur.depth == null ? 0.4 : cur.depth, 0, 3), seed: a.num('seed', cur.seed || 1, 0, 1e9) };
    let ls;
    if (lay === undefined) { const px = doc.layers.filter((l) => l.type === 'pixel'); ls = doc.layers.some((l) => l.thick) ? [] : px.slice(0, 1); } else ls = pixelLayers(doc, a);
    a.finish();
    for (const l of ls) l.thick = true;
    const c = doc.settings.canvas;
    return `canvas texture ${c.type} scale=${c.scale} depth=${c.depth}: shared grain for all dry media${ls.length ? `; lit layers +${ls.map((l) => 'L' + l.id).join(',')}` : ''} (tune with \`light\`)`;
  };
  return { light: { fn: lightCmd }, texture: { fn: textureCmd } };
}

module.exports = { paint, waterFx, relight, build, lightSettings, grainFn };
