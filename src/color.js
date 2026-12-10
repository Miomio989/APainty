'use strict';
// Colour parsing/conversion and paint-style (RYB) mixing.
const { clamp, fail } = require('./util');
const NAMED = {
  black: '#000000', white: '#ffffff', red: '#ff0000', green: '#008000', blue: '#0000ff', yellow: '#ffff00',
  cyan: '#00ffff', aqua: '#00ffff', magenta: '#ff00ff', fuchsia: '#ff00ff', gray: '#808080', grey: '#808080',
  orange: '#ffa500', purple: '#800080', pink: '#ffc0cb', brown: '#a52a2a', navy: '#000080', teal: '#008080',
  olive: '#808000', maroon: '#800000', lime: '#00ff00', silver: '#c0c0c0', gold: '#ffd700', skyblue: '#87ceeb',
  beige: '#f5f5dc', ivory: '#fffff0', tan: '#d2b48c', crimson: '#dc143c', indigo: '#4b0082', violet: '#ee82ee',
  salmon: '#fa8072', coral: '#ff7f50', khaki: '#f0e68c', turquoise: '#40e0d0', transparent: '#00000000',
};
function hsl2rgb(h, s, l) {
  h = ((h % 360) + 360) % 360 / 360;
  if (s === 0) return [l * 255, l * 255, l * 255];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
  const f = (t) => { t = (t + 1) % 1; return t < 1 / 6 ? p + (q - p) * 6 * t : t < 0.5 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p; };
  return [f(h + 1 / 3) * 255, f(h) * 255, f(h - 1 / 3) * 255];
}
function rgb2hsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
  let h = 0, s = 0;
  if (mx !== mn) {
    const d = mx - mn;
    s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
    h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h *= 60;
  }
  return [h, s, l];
}
function hsv2rgb(h, s, v) {
  const l = v * (1 - s / 2), sl = l === 0 || l === 1 ? 0 : (v - l) / Math.min(l, 1 - l);
  return hsl2rgb(h, sl, l);
}
function rgb2hsv(r, g, b) {
  const [h] = rgb2hsl(r, g, b);
  const mx = Math.max(r, g, b) / 255, mn = Math.min(r, g, b) / 255;
  return [h, mx === 0 ? 0 : (mx - mn) / mx, mx];
}
const lum = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;
/** Parse a colour. Returns {r,g,b,a} with r,g,b 0..255 and a 0..1. swatches: optional {name: colorString}. */
function parseColor(input, swatches) {
  if (input && typeof input === 'object' && 'r' in input) return input;
  let s = String(input == null ? '' : input).trim().toLowerCase();
  if (!s) fail('empty colour');
  if (s[0] === '@') {
    const v = swatches && swatches[s.slice(1)];
    if (!v) fail(`unknown swatch '${s}' (define with: swatch name=#hex)`);
    return parseColor(v, null);
  }
  if (NAMED[s]) s = NAMED[s];
  let m;
  if (s[0] === '#') {
    let h = s.slice(1);
    if (!/^[0-9a-f]+$/.test(h)) fail(`bad colour '${input}'`);
    if (h.length === 3 || h.length === 4) h = h.split('').map((c) => c + c).join('');
    if (h.length !== 6 && h.length !== 8) fail(`bad colour '${input}' (use #rgb, #rrggbb or #rrggbbaa)`);
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1 };
  }
  m = /^(rgba?|hsla?|hsv)\(([^)]*)\)$/.exec(s);
  if (m) {
    const p = m[2].split(/[\s,\/]+/).filter(Boolean).map((x) => (x.endsWith('%') ? parseFloat(x) / 100 : parseFloat(x)));
    const pct = m[2].split(/[\s,\/]+/).filter(Boolean).map((x) => x.endsWith('%'));
    if (p.some((x) => Number.isNaN(x)) || p.length < 3) fail(`bad colour '${input}'`);
    const a = p.length > 3 ? p[3] : 1;
    if (m[1][0] === 'r') return { r: clamp(pct[0] ? p[0] * 255 : p[0], 0, 255), g: clamp(pct[1] ? p[1] * 255 : p[1], 0, 255), b: clamp(pct[2] ? p[2] * 255 : p[2], 0, 255), a };
    const S = p[1] > 1 && !pct[1] ? p[1] / 100 : p[1], L = p[2] > 1 && !pct[2] ? p[2] / 100 : p[2];
    const rgb = m[1] === 'hsv' ? hsv2rgb(p[0], S, L) : hsl2rgb(p[0], S, L);
    return { r: rgb[0], g: rgb[1], b: rgb[2], a };
  }
  m = /^(\d+(?:\.\d+)?)[,\s]+(\d+(?:\.\d+)?)[,\s]+(\d+(?:\.\d+)?)(?:[,\s]+(\d*\.?\d+))?$/.exec(s);
  if (m) return { r: clamp(+m[1], 0, 255), g: clamp(+m[2], 0, 255), b: clamp(+m[3], 0, 255), a: m[4] !== undefined ? +m[4] : 1 };
  return fail(`bad colour '${input}' (use #rrggbb, name, rgb(), hsl(), hsv() or @swatch)`);
}
const hex2 = (v) => Math.round(clamp(v, 0, 255)).toString(16).padStart(2, '0');
const toHex = (c) => '#' + hex2(c.r) + hex2(c.g) + hex2(c.b) + (c.a < 1 ? hex2(c.a * 255) : '');
const s2l = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
const l2s = (v) => 255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);
function rgb2ryb(r, g, b) { // inputs 0..1
  const w = Math.min(r, g, b); r -= w; g -= w; b -= w;
  const mg = Math.max(r, g, b);
  let y = Math.min(r, g); r -= y; g -= y;
  if (b && g) { b /= 2; g /= 2; }
  y += g; b += g;
  const my = Math.max(r, y, b);
  if (my) { const n = mg / my; r *= n; y *= n; b *= n; }
  return [r + w, y + w, b + w];
}
function ryb2rgb(r, y, b) {
  const w = Math.min(r, y, b); r -= w; y -= w; b -= w;
  const my = Math.max(r, y, b);
  let g = Math.min(y, b); y -= g; b -= g;
  if (b && g) { b *= 2; g *= 2; }
  r += y; g += y;
  const mg = Math.max(r, g, b);
  if (mg) { const n = my / mg; r *= n; g *= n; b *= n; }
  return [r + w, g + w, b + w];
}
/** Pigment-like mix of two [r,g,b] (0..255) triples: blue+yellow -> green. Result written into out. */
function mixPaint(a, b, t, out) {
  const A = rgb2ryb(a[0] / 255, a[1] / 255, a[2] / 255), B = rgb2ryb(b[0] / 255, b[1] / 255, b[2] / 255);
  const m = [A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t, A[2] + (B[2] - A[2]) * t];
  const c = ryb2rgb(m[0], m[1], m[2]);
  // keep perceived lightness behaving like a physical mix (average lightness in linear light)
  const la = lum(s2l(a[0]), s2l(a[1]), s2l(a[2])), lb = lum(s2l(b[0]), s2l(b[1]), s2l(b[2]));
  const target = la + (lb - la) * t, cur = lum(s2l(c[0] * 255), s2l(c[1] * 255), s2l(c[2] * 255));
  let k = cur > 1e-5 ? target / cur : 1;
  k = Math.pow(clamp(k, 0.25, 4), 0.5);
  out = out || [0, 0, 0];
  for (let i = 0; i < 3; i++) out[i] = clamp(l2s(clamp(s2l(c[i] * 255) * k, 0, 1)), 0, 255);
  return out;
}
module.exports = { parseColor, toHex, hsl2rgb, rgb2hsl, hsv2rgb, rgb2hsv, lum, mixPaint, rgb2ryb, ryb2rgb, s2l, l2s, NAMED };
