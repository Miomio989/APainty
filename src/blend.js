'use strict';
// Blend modes (W3C compositing spec formulas) and the layer compositor.
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const hardLight = (b, s) => (s <= 0.5 ? b * 2 * s : b + (2 * s - 1) - b * (2 * s - 1));
const SEP = {
  multiply: (b, s) => b * s,
  screen: (b, s) => b + s - b * s,
  overlay: (b, s) => hardLight(s, b),
  darken: (b, s) => Math.min(b, s),
  lighten: (b, s) => Math.max(b, s),
  'color-dodge': (b, s) => (b === 0 ? 0 : s >= 1 ? 1 : Math.min(1, b / (1 - s))),
  'color-burn': (b, s) => (b >= 1 ? 1 : s <= 0 ? 0 : 1 - Math.min(1, (1 - b) / s)),
  'hard-light': (b, s) => hardLight(b, s),
  'soft-light': (b, s) => {
    if (s <= 0.5) return b - (1 - 2 * s) * b * (1 - b);
    const d = b <= 0.25 ? ((16 * b - 12) * b + 4) * b : Math.sqrt(b);
    return b + (2 * s - 1) * (d - b);
  },
  difference: (b, s) => Math.abs(b - s),
  exclusion: (b, s) => b + s - 2 * b * s,
  'linear-burn': (b, s) => clamp01(b + s - 1),
  'linear-dodge': (b, s) => clamp01(b + s),
  'linear-light': (b, s) => clamp01(b + 2 * s - 1),
  'vivid-light': (b, s) => (s <= 0.5 ? (s <= 0 ? 0 : 1 - Math.min(1, (1 - b) / (2 * s))) : s >= 1 ? 1 : Math.min(1, b / (2 * (1 - s)))),
  'pin-light': (b, s) => (s < 0.5 ? Math.min(b, 2 * s) : Math.max(b, 2 * s - 1)),
  'hard-mix': (b, s) => (b + s >= 1 ? 1 : 0),
  subtract: (b, s) => clamp01(b - s),
  divide: (b, s) => (s <= 0 ? 1 : clamp01(b / s)),
};
const NONSEP = new Set(['hue', 'saturation', 'color', 'luminosity', 'darker-color', 'lighter-color']);
const MODES = ['normal', 'pass', ...Object.keys(SEP), ...NONSEP];
const L = (r, g, b) => 0.3 * r + 0.59 * g + 0.11 * b;
function clipColor(c) {
  const l = L(c[0], c[1], c[2]), n = Math.min(c[0], c[1], c[2]), x = Math.max(c[0], c[1], c[2]);
  if (n < 0) for (let i = 0; i < 3; i++) c[i] = l + ((c[i] - l) * l) / (l - n);
  if (x > 1) for (let i = 0; i < 3; i++) c[i] = l + ((c[i] - l) * (1 - l)) / (x - l);
  return c;
}
function setLum(c, l) { const d = l - L(c[0], c[1], c[2]); return clipColor([c[0] + d, c[1] + d, c[2] + d]); }
const sat = (c) => Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2]);
function setSat(c, s) {
  const idx = [0, 1, 2].sort((a, b) => c[a] - c[b]);
  const o = [0, 0, 0];
  const mn = c[idx[0]], md = c[idx[1]], mx = c[idx[2]];
  if (mx > mn) { o[idx[1]] = ((md - mn) * s) / (mx - mn); o[idx[2]] = s; }
  return o;
}
function nonSep(mode, cb, cs) {
  switch (mode) {
    case 'hue': return setLum(setSat(cs, sat(cb)), L(cb[0], cb[1], cb[2]));
    case 'saturation': return setLum(setSat(cb, sat(cs)), L(cb[0], cb[1], cb[2]));
    case 'color': return setLum(cs, L(cb[0], cb[1], cb[2]));
    case 'luminosity': return setLum(cb, L(cs[0], cs[1], cs[2]));
    case 'darker-color': return L(cs[0], cs[1], cs[2]) < L(cb[0], cb[1], cb[2]) ? cs : cb;
    default: return L(cs[0], cs[1], cs[2]) > L(cb[0], cb[1], cb[2]) ? cs : cb;
  }
}
const _cb = [0, 0, 0], _cs = [0, 0, 0];
/**
 * Composite one pixel (straight alpha). cb: dst rgb 0..255 at dst[i..], source rgb (sr,sg,sb) 0..255, source alpha sa 0..1.
 * Writes into dst (Uint8ClampedArray) at offset o.
 */
function blendPixel(dst, o, sr, sg, sb, sa, mode) {
  if (sa <= 0) return;
  const ab = dst[o + 3] / 255;
  if (mode === 'normal' || ab === 0) {
    const ar = sa + ab * (1 - sa);
    if (ab === 0) { dst[o] = sr; dst[o + 1] = sg; dst[o + 2] = sb; dst[o + 3] = ar * 255; return; }
    const k = sa / ar, j = 1 - k;
    dst[o] = dst[o] * j + sr * k; dst[o + 1] = dst[o + 1] * j + sg * k; dst[o + 2] = dst[o + 2] * j + sb * k; dst[o + 3] = ar * 255;
    return;
  }
  const ar = sa + ab * (1 - sa), k = sa / ar, j = 1 - k;
  const br = dst[o] / 255, bg = dst[o + 1] / 255, bb = dst[o + 2] / 255, r = sr / 255, g = sg / 255, b = sb / 255;
  let mr, mg, mb;
  const f = SEP[mode];
  if (f) { mr = f(br, r); mg = f(bg, g); mb = f(bb, b); }
  else { _cb[0] = br; _cb[1] = bg; _cb[2] = bb; _cs[0] = r; _cs[1] = g; _cs[2] = b; const m = nonSep(mode, _cb, _cs); mr = m[0]; mg = m[1]; mb = m[2]; }
  dst[o] = 255 * (j * br + k * ((1 - ab) * r + ab * mr));
  dst[o + 1] = 255 * (j * bg + k * ((1 - ab) * g + ab * mg));
  dst[o + 2] = 255 * (j * bb + k * ((1 - ab) * b + ab * mb));
  dst[o + 3] = ar * 255;
}
/**
 * Composite src onto dst over region rect=[x0,y0,rw,rh] (dst is region-sized, stride rw).
 * src has stride sw and origin (ox,oy) in canvas space. opts: opacity, blend, mask (canvas-sized Uint8, stride mw), clipAlpha (region-sized Uint8).
 */
function compositeLayer(dst, rect, src, sw, ox, oy, opts) {
  const [x0, y0, rw, rh] = rect;
  const opacity = opts.opacity == null ? 1 : opts.opacity, mode = opts.blend || 'normal', mask = opts.mask, mw = opts.maskStride, clipA = opts.clipAlpha;
  for (let y = 0; y < rh; y++) {
    let si = ((y0 + y - oy) * sw + (x0 - ox)) * 4, di = y * rw * 4, mi = (y0 + y) * (mw || 0) + x0, ci = y * rw;
    for (let x = 0; x < rw; x++, si += 4, di += 4, mi++, ci++) {
      let a = src[si + 3];
      if (a === 0) continue;
      let sa = (a / 255) * opacity;
      if (mask) sa *= mask[mi] / 255;
      if (clipA) sa *= clipA[ci] / 255;
      if (sa <= 0) continue;
      blendPixel(dst, di, src[si], src[si + 1], src[si + 2], sa, mode);
    }
  }
}
module.exports = { MODES, compositeLayer, blendPixel, SEP };
