'use strict';
// Procreate-style brush modes that act on existing pixels: Liquify (push/twirl/pinch/expand/crystals/edge/reconstruct),
// Clone (stamp from a source offset) and Pencil-filter (`mode=filter fx="blur radius=6"`: paint any filter onto the layer).
const { clamp, mulberry32, clipRect, fail } = require('./util');
const E = require('./engine');
const { Args, tokenizeScript } = require('./args');
const { blendPixel } = require('./blend');

const FXMODES = new Set(['liquify', 'clone', 'filter']);
const makeD = (b) => ({ cx: 0, cy: 0, rad: 1, cos: 1, sin: 0, rnd: b.roundness, shape: 0, sides: 5, inner: 0.45, tex: null, hard: b.hardness, aa: true });
const setD = (D, d) => { D.cx = d.x; D.cy = d.y; D.rad = d.rad; D.cos = Math.cos(d.ang); D.sin = Math.sin(d.ang); D.rnd = d.rnd; D.hard = d.hard; };

function setup(ctx, b, items) {
  const { W, H } = ctx, P = E.prepare(b, ctx.signals, ctx.swatches);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const it of items) { const bd = it.stroke.bounds(); x0 = Math.min(x0, bd[0]); y0 = Math.min(y0, bd[1]); x1 = Math.max(x1, bd[2]); y1 = Math.max(y1, bd[3]); }
  const pad = b.size * 0.6 + b.size * b.scatter + 4 + (P.ctl.size || P.ctl.offset || P.ctl.scatter ? 300 : 0);
  return { P, bb: clipRect([x0 - pad, y0 - pad, x1 - x0 + 2 * pad, y1 - y0 + 2 * pad], W, H), rng: mulberry32(Math.floor(b.seed * 7919) + 13), D: makeD(b) };
}
function coverage(b, items, S) {
  const [bx, by, bw, bh] = S.bb, A = new Float32Array(bw * bh);
  let dabs = 0;
  for (const it of items) dabs += E.walk(b, it, S.rng, S.P, (d) => {
    setD(S.D, d);
    E.dabPixels(S.D, bx, by, bw, bh, (i, a) => { const sa = a * d.alpha; if (sa > 0.0005) A[i] = A[i] + sa * (1 - A[i]); });
  });
  return { A, dabs };
}
/** blend straight RGBA (0..255) into dc[o..] with mask m (0..1), like selection-aware layer commits */
function lerpPixel(dc, o, r, g, bl, a255, m, alphaLock) {
  const a0 = dc[o + 3] / 255, a1 = a255 / 255, af = a0 + (a1 - a0) * m;
  if (alphaLock) { if (!a0) return; dc[o] += (r - dc[o]) * m; dc[o + 1] += (g - dc[o + 1]) * m; dc[o + 2] += (bl - dc[o + 2]) * m; return; }
  if (af <= 0.0005) { dc[o + 3] = 0; return; }
  dc[o] = (dc[o] * a0 + (r * a1 - dc[o] * a0) * m) / af; dc[o + 1] = (dc[o + 1] * a0 + (g * a1 - dc[o + 1] * a0) * m) / af; dc[o + 2] = (dc[o + 2] * a0 + (bl * a1 - dc[o + 2] * a0) * m) / af; dc[o + 3] = af * 255;
}
function bil(f, w, h, x, y, o) {
  x = clamp(x - 0.5, 0, w - 1); y = clamp(y - 0.5, 0, h - 1);
  const x0 = Math.floor(x), y0 = Math.floor(y), x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1), tx = x - x0, ty = y - y0;
  for (let c = 0; c < 4; c++) o[c] = (f[(y0 * w + x0) * 4 + c] * (1 - tx) + f[(y0 * w + x1) * 4 + c] * tx) * (1 - ty) + (f[(y1 * w + x0) * 4 + c] * (1 - tx) + f[(y1 * w + x1) * 4 + c] * tx) * ty;
}

function paintFilter(ctx, b, items) {
  const R = require('./raster'), { W, H } = ctx;
  const tk = tokenizeScript(b.fx || '');
  if (!tk.length) fail('brush mode=filter needs fx="<filter> [args]" e.g. fx="blur radius=6" or fx="hsl hue=30 sat=20" (filters: ' + R.FILTERS.join(' ') + ')');
  const tokens = tk[0].tokens, name = String(tokens[0]).toLowerCase();
  if (!R.FILTERS.includes(name)) fail(`fx: unknown filter '${name}'; filters: ${R.FILTERS.join(' ')}`);
  const S = setup(ctx, b, items);
  if (!S.bb) return { bbox: null, dabs: 0 };
  const [bx, by, bw, bh] = S.bb, { A, dabs } = coverage(b, items, S);
  const m = 64, rect = clipRect([bx - m, by - m, bw + 2 * m, bh + 2 * m], W, H), [rx, ry, rw, rh] = rect, src = new Uint8Array(rw * rh * 4);
  for (let y = 0; y < rh; y++) src.set(ctx.data.subarray(((ry + y) * W + rx) * 4, ((ry + y) * W + rx + rw) * 4), y * rw * 4);
  const args = new Args(['filter', ...tokens], ctx.swatches); args.origin = [rx, ry]; args.canvas = [W, H];
  const out = R.runFilter(name, src, rw, rh, args, ctx.swatches); args.finish();
  ctx.beforeWrite(S.bb);
  const dc = new Uint8ClampedArray(ctx.data.buffer, ctx.data.byteOffset, ctx.data.length);
  for (let j = 0; j < bh; j++) for (let i = 0; i < bw; i++) {
    const a = A[j * bw + i]; if (a <= 0.002) continue;
    const gi = (by + j) * W + bx + i; let mk = a * b.opacity; if (ctx.sel) mk *= ctx.sel[gi] / 255; if (mk <= 0.001) continue;
    const q = ((by + j - ry) * rw + (bx + i - rx)) * 4;
    lerpPixel(dc, gi * 4, out[q], out[q + 1], out[q + 2], out[q + 3], mk, ctx.alphaLock);
  }
  return { bbox: S.bb, dabs };
}

function paintLiquify(ctx, b, items) {
  const R = require('./raster'), { W } = ctx, S = setup(ctx, b, items);
  if (!S.bb) return { bbox: null, dabs: 0 };
  const [bx, by, bw, bh] = S.bb, Dx = new Float32Array(bw * bh), Dy = new Float32Array(bw * bh), mode = b.liq, k = b.distort, sc = b.spacing / 0.1, rng = S.rng;
  const reg = new Uint8Array(bw * bh * 4);
  for (let y = 0; y < bh; y++) reg.set(ctx.data.subarray(((by + y) * W + bx) * 4, ((by + y) * W + bx + bw) * 4), y * bw * 4);
  const Pm = R.toPremul(reg, bw, bh);
  let dabs = 0;
  for (const it of items) {
    let prev = null;
    dabs += E.walk(b, it, S.rng, S.P, (d) => {
      const mvx = prev ? d.x - prev.x : 0, mvy = prev ? d.y - prev.y : 0; prev = d;
      let cx = d.x, cy = d.y;
      if (mode === 'crystals') { cx += (rng() - 0.5) * d.rad * 0.9; cy += (rng() - 0.5) * d.rad * 0.9; }
      setD(S.D, d);
      E.dabPixels(S.D, bx, by, bw, bh, (i, a, tone, x, y) => {
        const w = a * d.alpha * k; if (w <= 0.0005) return;
        const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
        switch (mode) {
          case 'push': Dx[i] += mvx * w; Dy[i] += mvy * w; break;
          case 'twirl': case 'twirlccw': { const th = (mode === 'twirl' ? 1 : -1) * w * 0.2 * sc, c = Math.cos(th), s = Math.sin(th); Dx[i] += dx - (dx * c + dy * s); Dy[i] += dy - (-dx * s + dy * c); break; }
          case 'pinch': Dx[i] -= dx * w * 0.1 * sc; Dy[i] -= dy * w * 0.1 * sc; break;
          case 'expand': Dx[i] += dx * w * 0.1 * sc; Dy[i] += dy * w * 0.1 * sc; break;
          case 'crystals': Dx[i] += dx * w * 0.22 * sc; Dy[i] += dy * w * 0.22 * sc; break;
          case 'edge': { const r = Math.hypot(dx, dy) || 1, ring = Math.sin(Math.min(1, r / d.rad) * Math.PI); Dx[i] += (dx / r) * ring * w * d.rad * 0.05 * sc; Dy[i] += (dy / r) * ring * w * d.rad * 0.05 * sc; break; }
          default: { const f = 1 - clamp(w * 1.5, 0, 1); Dx[i] *= f; Dy[i] *= f; } // reconstruct
        }
      });
    });
  }
  ctx.beforeWrite(S.bb);
  const dc = new Uint8ClampedArray(ctx.data.buffer, ctx.data.byteOffset, ctx.data.length), o4 = [0, 0, 0, 0];
  for (let j = 0; j < bh; j++) for (let i = 0; i < bw; i++) {
    const q = j * bw + i; if (Math.abs(Dx[q]) < 0.01 && Math.abs(Dy[q]) < 0.01) continue;
    const gi = (by + j) * W + bx + i, mk = ctx.sel ? ctx.sel[gi] / 255 : 1; if (mk <= 0) continue;
    bil(Pm, bw, bh, i + 0.5 - Dx[q], j + 0.5 - Dy[q], o4);
    const al = o4[3]; if (al <= 0.0005) { lerpPixel(dc, gi * 4, 0, 0, 0, 0, mk, ctx.alphaLock); continue; }
    lerpPixel(dc, gi * 4, o4[0] / al, o4[1] / al, o4[2] / al, al * 255, mk, ctx.alphaLock);
  }
  return { bbox: S.bb, dabs };
}

function paintClone(ctx, b, items) {
  const { W, H } = ctx, S = setup(ctx, b, items);
  if (!S.bb) return { bbox: null, dabs: 0 };
  let off;
  const num = (s) => String(s).split(/[,\s]+/).filter(Boolean).map(Number);
  if (b.cloneoff) off = num(b.cloneoff); else if (b.clone) { const c = num(b.clone); off = [c[0] - items[0].stroke.xs[0], c[1] - items[0].stroke.ys[0]]; }
  if (!off || off.length !== 2 || off.some((v) => !Number.isFinite(v))) fail('mode=clone needs clone="x,y" (source point for the first stroke point) or cloneoff="dx,dy" (source = dab + offset)');
  const src = b.sample === 'all' && ctx.flatten ? ctx.flatten([0, 0, W, H]) : Uint8ClampedArray.from(ctx.data);
  const [bx, by, bw, bh] = S.bb, { A, dabs } = coverage(b, items, S);
  ctx.beforeWrite(S.bb);
  const dc = new Uint8ClampedArray(ctx.data.buffer, ctx.data.byteOffset, ctx.data.length), ox = Math.round(off[0]), oy = Math.round(off[1]);
  for (let j = 0; j < bh; j++) for (let i = 0; i < bw; i++) {
    const a = A[j * bw + i]; if (a <= 0.002) continue;
    const x = bx + i, y = by + j, sx = x + ox, sy = y + oy; if (sx < 0 || sy < 0 || sx >= W || sy >= H) continue;
    const so = (sy * W + sx) * 4, sa = src[so + 3] / 255; if (!sa) continue;
    const gi = y * W + x; let mk = a * b.opacity * sa; if (ctx.sel) mk *= ctx.sel[gi] / 255; if (mk <= 0.001) continue;
    const o = gi * 4;
    if (ctx.alphaLock) { const a0 = dc[o + 3]; if (!a0) continue; blendPixel(dc, o, src[so], src[so + 1], src[so + 2], mk, b.blend); dc[o + 3] = a0; } else blendPixel(dc, o, src[so], src[so + 1], src[so + 2], mk, b.blend);
  }
  return { bbox: S.bb, dabs };
}
function paint(ctx, b, items) { return b.mode === 'liquify' ? paintLiquify(ctx, b, items) : b.mode === 'clone' ? paintClone(ctx, b, items) : paintFilter(ctx, b, items); }
module.exports = { paint, FXMODES, bil };
