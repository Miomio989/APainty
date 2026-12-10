'use strict';
// Small shared helpers: math, hashing/noise, seeded RNG, rect helpers, string distance.
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
function smoothstep(a, b, x) {
  if (a === b) return x < a ? 0 : 1;
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hash2(x, y, seed) {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul((seed | 0) + 1, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
function vnoise(x, y, seed) {
  const xi = Math.floor(x), yi = Math.floor(y);
  const xf = x - xi, yf = y - yi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
  const a = hash2(xi, yi, seed), b = hash2(xi + 1, yi, seed);
  const c = hash2(xi, yi + 1, seed), d = hash2(xi + 1, yi + 1, seed);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}
function fbm(x, y, seed, oct) {
  let s = 0, amp = 0.5, f = 1, norm = 0;
  for (let i = 0; i < (oct || 3); i++) {
    s += amp * vnoise(x * f, y * f, seed + i * 17);
    norm += amp; amp *= 0.5; f *= 2;
  }
  return s / norm;
}
/** Paper/canvas grain value in 0..1 at canvas coords (static in canvas space). */
function grainValue(kind, x, y, scale, seed) {
  const s = scale || 1;
  switch (kind) {
    case 'canvas': {
      const a = Math.sin((x / s) * 2.2) * 0.5 + 0.5, b = Math.sin((y / s) * 2.2) * 0.5 + 0.5;
      return clamp(0.25 + 0.5 * (a * 0.5 + b * 0.5) + 0.35 * (vnoise(x / s, y / s, seed) - 0.5), 0, 1);
    }
    case 'noise': return hash2(Math.floor(x / s), Math.floor(y / s), seed);
    case 'rough': return clamp((fbm(x / (s * 2), y / (s * 2), seed, 4) - 0.5) * 2.2 + 0.5, 0, 1);
    default: return clamp((fbm(x / (s * 1.5), y / (s * 1.5), seed, 3) - 0.5) * 1.8 + 0.5, 0, 1); // paper
  }
}
function lev(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}
function suggest(word, list) {
  let best = null, bd = 3;
  for (const w of list) { const d = lev(word.toLowerCase(), w.toLowerCase()); if (d < bd) { bd = d; best = w; } }
  return best;
}
class ApError extends Error {}
const fail = (msg) => { throw new ApError(msg); };
/** Clamp rect [x,y,w,h] to canvas; returns null when empty. */
function clipRect(r, W, H) {
  const x0 = Math.max(0, Math.floor(r[0])), y0 = Math.max(0, Math.floor(r[1]));
  const x1 = Math.min(W, Math.ceil(r[0] + r[2])), y1 = Math.min(H, Math.ceil(r[1] + r[3]));
  if (x1 <= x0 || y1 <= y0) return null;
  return [x0, y0, x1 - x0, y1 - y0];
}
module.exports = { clamp, lerp, smoothstep, mulberry32, hash2, vnoise, fbm, grainValue, lev, suggest, ApError, fail, clipRect };
