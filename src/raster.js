'use strict';
// Raster toolkit: polygon rasteriser, flood fill, gradients, selection algebra, filters, resampling, transforms.
const { clamp, lerp, smoothstep, mulberry32, hash2, fbm, fail } = require('./util');
const { parseColor, hsl2rgb, rgb2hsl, lum } = require('./color');
const { blendPixel } = require('./blend');

// ---------- shape polygons ----------
function ellipsePoly(cx, cy, rx, ry, rot) {
  const n = clamp(Math.ceil(Math.PI * 2 * Math.sqrt((rx * rx + ry * ry) / 2) / 1.2), 16, 720), c = Math.cos(rot || 0), s = Math.sin(rot || 0), p = [];
  for (let i = 0; i < n; i++) { const t = (i / n) * Math.PI * 2, x = rx * Math.cos(t), y = ry * Math.sin(t); p.push([cx + x * c - y * s, cy + x * s + y * c]); }
  return p;
}
function rectPoly(x, y, w, h, r) {
  r = Math.min(r || 0, Math.abs(w) / 2, Math.abs(h) / 2);
  if (!r) return [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
  const p = [], n = Math.max(4, Math.ceil(r * 1.2));
  const arc = (cx, cy, a0) => { for (let i = 0; i <= n; i++) { const a = a0 + (i / n) * Math.PI / 2; p.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]); } };
  arc(x + w - r, y + r, -Math.PI / 2); arc(x + w - r, y + h - r, 0); arc(x + r, y + h - r, Math.PI / 2); arc(x + r, y + r, Math.PI);
  return p;
}
function regularPoly(cx, cy, r, n, rot, inner) {
  const p = [], m = inner ? n * 2 : n;
  for (let i = 0; i < m; i++) { const rr = inner && i % 2 ? r * inner : r, a = (rot || -Math.PI / 2) + (i / m) * Math.PI * 2; p.push([cx + rr * Math.cos(a), cy + rr * Math.sin(a)]); }
  return p;
}
/** Anti-aliased scanline rasteriser. polys: array of [[x,y],...]; returns {x,y,w,h,data:Uint8Array 0..255} or null. */
function rasterize(polys, W, H, rule) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const edges = [];
  for (const poly of polys) {
    const n = poly.length;
    if (n < 3) continue;
    for (let i = 0; i < n; i++) {
      const a = poly[i], b = poly[(i + 1) % n];
      minX = Math.min(minX, a[0]); maxX = Math.max(maxX, a[0]); minY = Math.min(minY, a[1]); maxY = Math.max(maxY, a[1]);
      if (a[1] === b[1]) continue;
      const dir = a[1] < b[1] ? 1 : -1, p = dir === 1 ? a : b, q = dir === 1 ? b : a;
      edges.push({ y0: p[1], y1: q[1], x0: p[0], k: (q[0] - p[0]) / (q[1] - p[1]), dir });
    }
  }
  if (!edges.length) return null;
  const x0 = Math.max(0, Math.floor(minX)), x1 = Math.min(W, Math.ceil(maxX) + 1), y0 = Math.max(0, Math.floor(minY)), y1 = Math.min(H, Math.ceil(maxY) + 1);
  if (x1 <= x0 || y1 <= y0) return null;
  const bw = x1 - x0, bh = y1 - y0, SS = 8, out = new Uint8Array(bw * bh), row = new Float32Array(bw + 1);
  edges.sort((a, b) => a.y0 - b.y0);
  let ei = 0, active = [];
  const evenodd = rule === 'evenodd';
  for (let y = y0; y < y1; y++) {
    row.fill(0);
    let any = false;
    for (let s = 0; s < SS; s++) {
      const sy = y + (s + 0.5) / SS;
      while (ei < edges.length && edges[ei].y0 <= sy) active.push(edges[ei++]);
      active = active.filter((e) => e.y1 > sy);
      if (!active.length) continue;
      const xs = active.map((e) => [e.x0 + (sy - e.y0) * e.k, e.dir]).sort((a, b) => a[0] - b[0]);
      let wind = 0;
      for (let i = 0; i < xs.length - 1; i++) {
        wind += xs[i][1];
        if (evenodd ? (i % 2 === 0) : wind !== 0) {
          const xa = clamp(xs[i][0] - x0, 0, bw), xb = clamp(xs[i + 1][0] - x0, 0, bw);
          if (xb <= xa) continue;
          any = true;
          const ia = Math.floor(xa), ib = Math.floor(xb);
          if (ia === ib) row[ia] += (xb - xa) / SS;
          else { row[ia] += (ia + 1 - xa) / SS; for (let k = ia + 1; k < ib; k++) row[k] += 1 / SS; row[ib] += (xb - ib) / SS; }
        }
      }
    }
    if (any) for (let x = 0; x < bw; x++) out[(y - y0) * bw + x] = Math.min(255, Math.round(row[x] * 255));
  }
  return { x: x0, y: y0, w: bw, h: bh, data: out };
}
// ---------- gradients ----------
function splitTokens(str) {
  const out = []; let cur = '', depth = 0;
  for (const ch of String(str)) {
    if (ch === '(') depth++; if (ch === ')') depth--;
    if (/\s/.test(ch) && depth === 0) { if (cur) out.push(cur); cur = ''; } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}
function parseStops(str, swatches) {
  const toks = splitTokens(str);
  if (toks.length < 2) fail('gradient needs >=2 stops, e.g. stops="#fff #000" or "#f00:0 #ff0:0.4 #00f:1"');
  const stops = toks.map((t, i) => {
    const m = /^(.*?)(?::(\d*\.?\d+)(%?))?$/.exec(t);
    let pos = m[2] !== undefined ? parseFloat(m[2]) / (m[3] ? 100 : 1) : i / (toks.length - 1);
    return { pos: clamp(pos, 0, 1), c: parseColor(m[1], swatches) };
  });
  stops.sort((a, b) => a.pos - b.pos);
  return stops;
}
function makeGradient(o, swatches) {
  const stops = parseStops(o.stops, swatches), type = o.type || 'linear';
  const [x1, y1] = o.from, [x2, y2] = o.to;
  const dx = x2 - x1, dy = y2 - y1, len2 = dx * dx + dy * dy || 1, len = Math.sqrt(len2), a0 = Math.atan2(dy, dx);
  const lin = o.space === 'linear';
  const l2 = (v) => Math.pow(v / 255, 2.2), s2 = (v) => 255 * Math.pow(Math.max(0, v), 1 / 2.2);
  return (x, y, out) => {
    const px = x + 0.5 - x1, py = y + 0.5 - y1;
    let t;
    switch (type) {
      case 'radial': t = Math.sqrt(px * px + py * py) / len; break;
      case 'angle': t = (Math.atan2(py, px) - a0) / (Math.PI * 2); t -= Math.floor(t); break;
      case 'reflected': t = Math.abs((px * dx + py * dy) / len2); break;
      case 'diamond': t = (Math.abs((px * dx + py * dy) / len) + Math.abs((-px * dy + py * dx) / len)) / len; break;
      default: t = (px * dx + py * dy) / len2;
    }
    if (o.repeat) t -= Math.floor(t);
    t = clamp(t, 0, 1);
    let i = 0;
    while (i < stops.length - 2 && t > stops[i + 1].pos) i++;
    const A = stops[i], B = stops[i + 1], f = B.pos > A.pos ? clamp((t - A.pos) / (B.pos - A.pos), 0, 1) : 1;
    const ff = o.smooth ? f * f * (3 - 2 * f) : f;
    if (t <= stops[0].pos) { const c = stops[0].c; out[0] = c.r; out[1] = c.g; out[2] = c.b; out[3] = c.a; return; }
    if (lin) { out[0] = s2(lerp(l2(A.c.r), l2(B.c.r), ff)); out[1] = s2(lerp(l2(A.c.g), l2(B.c.g), ff)); out[2] = s2(lerp(l2(A.c.b), l2(B.c.b), ff)); }
    else { out[0] = lerp(A.c.r, B.c.r, ff); out[1] = lerp(A.c.g, B.c.g, ff); out[2] = lerp(A.c.b, B.c.b, ff); }
    out[3] = lerp(A.c.a, B.c.a, ff);
    if (o.dither) { const n = (hash2(x, y, 5) - 0.5) * 1.6; out[0] += n; out[1] += n; out[2] += n; }
  };
}
// ---------- painting coverage ----------
/** paint: {r,g,b,a} or fn(x,y,out). cov: {x,y,w,h,data(0..255)} */
function paintCoverage(ctx, cov, paint, o) {
  o = o || {};
  const { W, data, sel } = ctx, dc = new Uint8ClampedArray(data.buffer, data.byteOffset, data.length);
  ctx.beforeWrite([cov.x, cov.y, cov.w, cov.h]);
  const opacity = o.opacity == null ? 1 : o.opacity, mode = o.blend || 'normal', out = [0, 0, 0, 1];
  const fn = typeof paint === 'function';
  for (let j = 0; j < cov.h; j++) for (let i = 0; i < cov.w; i++) {
    const c = cov.data[j * cov.w + i];
    if (!c) continue;
    const x = cov.x + i, y = cov.y + j, gi = y * W + x, o4 = gi * 4;
    let sa = (c / 255) * opacity;
    if (sel) sa *= sel[gi] / 255;
    if (sa <= 0) continue;
    if (o.erase) { if (!ctx.alphaLock) dc[o4 + 3] = dc[o4 + 3] * (1 - sa); continue; }
    if (fn) { paint(x, y, out); sa *= out[3]; if (sa <= 0) continue; } else { out[0] = paint.r; out[1] = paint.g; out[2] = paint.b; sa *= paint.a; }
    if (ctx.alphaLock) { const a0 = dc[o4 + 3]; if (!a0) continue; blendPixel(dc, o4, out[0], out[1], out[2], sa, mode); dc[o4 + 3] = a0; }
    else blendPixel(dc, o4, out[0], out[1], out[2], sa, mode);
  }
}
// ---------- flood fill ----------
/** Returns coverage {x,y,w,h,data} of the filled region (binary 255) or null. */
function floodFill(src, W, H, sx, sy, tol, contiguous, sel) {
  sx = Math.floor(sx); sy = Math.floor(sy);
  if (sx < 0 || sy < 0 || sx >= W || sy >= H) fail(`fill point (${sx},${sy}) outside canvas ${W}x${H}`);
  const o0 = (sy * W + sx) * 4, r0 = src[o0], g0 = src[o0 + 1], b0 = src[o0 + 2], a0 = src[o0 + 3];
  const T = (tol / 100) * 255;
  const match = (i) => { const o = i * 4; const da = Math.abs(src[o + 3] - a0); if (a0 === 0 && src[o + 3] === 0) return true; return Math.max(Math.abs(src[o] - r0), Math.abs(src[o + 1] - g0), Math.abs(src[o + 2] - b0), da) <= T; };
  const mask = new Uint8Array(W * H);
  let minX = W, minY = H, maxX = -1, maxY = -1;
  const mark = (x, y) => { mask[y * W + x] = 255; if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; };
  if (!contiguous) {
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (match(y * W + x)) mark(x, y);
  } else {
    const stack = [sx, sy];
    while (stack.length) {
      const y = stack.pop(), x = stack.pop();
      if (mask[y * W + x] || !match(y * W + x)) continue;
      let xl = x, xr = x;
      while (xl > 0 && !mask[y * W + xl - 1] && match(y * W + xl - 1)) xl--;
      while (xr < W - 1 && !mask[y * W + xr + 1] && match(y * W + xr + 1)) xr++;
      for (let k = xl; k <= xr; k++) mark(k, y);
      for (const ny of [y - 1, y + 1]) {
        if (ny < 0 || ny >= H) continue;
        let inRun = false;
        for (let k = xl; k <= xr; k++) {
          const ok = !mask[ny * W + k] && match(ny * W + k);
          if (ok && !inRun) { stack.push(k, ny); inRun = true; } else if (!ok) inRun = false;
        }
      }
    }
  }
  if (maxX < 0) return null;
  const w = maxX - minX + 1, h = maxY - minY + 1, data = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) data.set(mask.subarray((minY + y) * W + minX, (minY + y) * W + minX + w), y * w);
  return { x: minX, y: minY, w, h, data };
}
/** Pad coverage by n px, then grow(n>0)/shrink(n<0) it, then feather with gaussian-ish blur radius f. Returns new coverage clipped to canvas. */
function morphCoverage(cov, W, H, grow, feather) {
  const pad = Math.max(0, Math.ceil(grow)) + Math.ceil(feather || 0) + 2;
  const x0 = Math.max(0, cov.x - pad), y0 = Math.max(0, cov.y - pad), x1 = Math.min(W, cov.x + cov.w + pad), y1 = Math.min(H, cov.y + cov.h + pad);
  const w = x1 - x0, h = y1 - y0;
  let m = new Uint8Array(w * h);
  for (let j = 0; j < cov.h; j++) for (let i = 0; i < cov.w; i++) m[(cov.y - y0 + j) * w + (cov.x - x0 + i)] = cov.data[j * cov.w + i];
  const n = Math.abs(Math.round(grow || 0));
  for (let k = 0; k < n; k++) m = morph1(m, w, h, grow > 0, k % 2 === 0);
  if (feather > 0) { const f = boxBlurCh(Float32Array.from(m), w, h, 1, Math.max(1, Math.round(feather / 2)), 3); for (let i = 0; i < m.length; i++) m[i] = clamp(Math.round(f[i]), 0, 255); }
  return { x: x0, y: y0, w, h, data: m };
}
function morph1(m, w, h, dilate, cross) {
  const o = new Uint8Array(m.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let v = m[y * w + x];
    const g = (xx, yy) => (xx < 0 || yy < 0 || xx >= w || yy >= h ? (dilate ? 0 : 255) : m[yy * w + xx]);
    const nb = [g(x - 1, y), g(x + 1, y), g(x, y - 1), g(x, y + 1)];
    if (!cross) nb.push(g(x - 1, y - 1), g(x + 1, y - 1), g(x - 1, y + 1), g(x + 1, y + 1));
    for (const q of nb) v = dilate ? Math.max(v, q) : Math.min(v, q);
    o[y * w + x] = v;
  }
  return o;
}
// ---------- blur primitives ----------
function boxPass(src, w, h, ch, r) {
  const tmp = new Float32Array(src.length), out = new Float32Array(src.length), d = 2 * r + 1;
  for (let y = 0; y < h; y++) for (let c = 0; c < ch; c++) {
    let acc = 0; const o = y * w;
    for (let x = -r; x <= r; x++) acc += src[(o + clamp(x, 0, w - 1)) * ch + c];
    for (let x = 0; x < w; x++) { tmp[(o + x) * ch + c] = acc / d; acc += src[(o + Math.min(w - 1, x + r + 1)) * ch + c] - src[(o + Math.max(0, x - r)) * ch + c]; }
  }
  for (let x = 0; x < w; x++) for (let c = 0; c < ch; c++) {
    let acc = 0;
    for (let y = -r; y <= r; y++) acc += tmp[(clamp(y, 0, h - 1) * w + x) * ch + c];
    for (let y = 0; y < h; y++) { out[(y * w + x) * ch + c] = acc / d; acc += tmp[(Math.min(h - 1, y + r + 1) * w + x) * ch + c] - tmp[(Math.max(0, y - r) * w + x) * ch + c]; }
  }
  return out;
}
function boxBlurCh(src, w, h, ch, r, passes) { let a = src; for (let i = 0; i < passes; i++) a = boxPass(a, w, h, ch, r); return a; }
function gaussPremul(f, w, h, ch, radius) { // radius ~ sigma*2
  const sigma = Math.max(0.3, radius / 2), n = 3;
  const wi = Math.sqrt((12 * sigma * sigma) / n + 1);
  let wl = Math.floor(wi); if (wl % 2 === 0) wl--;
  const wu = wl + 2, m = Math.round((12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4));
  let a = f;
  for (let i = 0; i < n; i++) a = boxPass(a, w, h, ch, ((i < m ? wl : wu) - 1) / 2);
  return a;
}
// ---------- filters ----------
function toPremul(d, w, h) { const f = new Float32Array(w * h * 4); for (let i = 0; i < w * h; i++) { const a = d[i * 4 + 3] / 255; f[i * 4] = d[i * 4] * a; f[i * 4 + 1] = d[i * 4 + 1] * a; f[i * 4 + 2] = d[i * 4 + 2] * a; f[i * 4 + 3] = a; } return f; }
function fromPremul(f, w, h) { const d = new Uint8ClampedArray(w * h * 4); for (let i = 0; i < w * h; i++) { const a = f[i * 4 + 3]; if (a > 0.0005) { d[i * 4] = f[i * 4] / a; d[i * 4 + 1] = f[i * 4 + 1] / a; d[i * 4 + 2] = f[i * 4 + 2] / a; d[i * 4 + 3] = a * 255; } } return d; }
function curveLUT(pts) { // monotone cubic through [[x,y],...] (0..255) -> Uint8 LUT
  pts = pts.slice().sort((a, b) => a[0] - b[0]);
  if (pts[0][0] > 0) pts.unshift([0, pts[0][1]]);
  if (pts[pts.length - 1][0] < 255) pts.push([255, pts[pts.length - 1][1]]);
  const n = pts.length, dx = [], m = [], t = new Array(n);
  for (let i = 0; i < n - 1; i++) { dx[i] = pts[i + 1][0] - pts[i][0]; m[i] = (pts[i + 1][1] - pts[i][1]) / (dx[i] || 1); }
  t[0] = m[0]; t[n - 1] = m[n - 2];
  for (let i = 1; i < n - 1; i++) t[i] = m[i - 1] * m[i] <= 0 ? 0 : (m[i - 1] + m[i]) / 2;
  for (let i = 0; i < n - 1; i++) { if (m[i] === 0) { t[i] = 0; t[i + 1] = 0; } else { const a = t[i] / m[i], b = t[i + 1] / m[i], s = a * a + b * b; if (s > 9) { const k = 3 / Math.sqrt(s); t[i] = k * a * m[i]; t[i + 1] = k * b * m[i]; } } }
  const lut = new Uint8Array(256);
  let seg = 0;
  for (let x = 0; x < 256; x++) {
    while (seg < n - 2 && x > pts[seg + 1][0]) seg++;
    const h = dx[seg] || 1, s = (x - pts[seg][0]) / h, s2 = s * s, s3 = s2 * s;
    lut[x] = clamp(Math.round((2 * s3 - 3 * s2 + 1) * pts[seg][1] + (s3 - 2 * s2 + s) * h * t[seg] + (-2 * s3 + 3 * s2) * pts[seg + 1][1] + (s3 - s2) * h * t[seg + 1]), 0, 255);
  }
  return lut;
}
/** Apply a filter to region src (Uint8Array RGBA, w*h). Returns Uint8ClampedArray result of same size. a: args accessor. */
/** Source-over a straight-alpha colour (alpha 0..1) onto an RGBA8 pixel at offset o (in place). */
function overPx(d, o, r, g, b, al) {
  if (al <= 0) return;
  const sa = d[o + 3] / 255, oa = al + sa * (1 - al);
  if (oa <= 0) return;
  d[o] = (r * al + d[o] * sa * (1 - al)) / oa; d[o + 1] = (g * al + d[o + 1] * sa * (1 - al)) / oa; d[o + 2] = (b * al + d[o + 2] * sa * (1 - al)) / oa;
  d[o + 3] = oa * 255;
}
function runFilter(name, src, w, h, a, swatches) {
  const n = w * h, out = new Uint8ClampedArray(src);
  const map = (fn) => { for (let i = 0; i < n; i++) { if (src[i * 4 + 3] === 0 && !a.alpha) continue; const o = i * 4, r = fn(src[o], src[o + 1], src[o + 2], i); out[o] = r[0]; out[o + 1] = r[1]; out[o + 2] = r[2]; } };
  switch (name) {
    case 'blur': { const f = gaussPremul(toPremul(src, w, h), w, h, 4, a.num('radius', 4, 0, 200)); return fromPremul(f, w, h); }
    case 'motion': {
      const dist = a.num('dist', 20, 1, 400), ang = (a.num('angle', 0) * Math.PI) / 180, f = toPremul(src, w, h), o = new Float32Array(f.length), steps = Math.max(2, Math.round(dist));
      const dx = Math.cos(ang), dy = Math.sin(ang);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let s0 = 0, s1 = 0, s2 = 0, s3 = 0;
        for (let k = 0; k < steps; k++) { const t = k / (steps - 1) - 0.5, xx = clamp(Math.round(x + dx * dist * t), 0, w - 1), yy = clamp(Math.round(y + dy * dist * t), 0, h - 1), p = (yy * w + xx) * 4; s0 += f[p]; s1 += f[p + 1]; s2 += f[p + 2]; s3 += f[p + 3]; }
        const q = (y * w + x) * 4; o[q] = s0 / steps; o[q + 1] = s1 / steps; o[q + 2] = s2 / steps; o[q + 3] = s3 / steps;
      }
      return fromPremul(o, w, h);
    }
    case 'sharpen': {
      const amt = a.num('amount', 1, 0, 10), f = toPremul(src, w, h), bl = gaussPremul(f, w, h, 4, a.num('radius', 2, 0.3, 100));
      for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) f[i * 4 + c] = clamp(f[i * 4 + c] + (f[i * 4 + c] - bl[i * 4 + c]) * amt, 0, 255 * f[i * 4 + 3]);
      return fromPremul(f, w, h);
    }
    case 'glow': {
      const amt = a.num('amount', 0.6, 0, 5), f = toPremul(src, w, h), bl = gaussPremul(f, w, h, 4, a.num('radius', 12, 0.5, 200));
      for (let i = 0; i < n; i++) { const al = f[i * 4 + 3] || 1; for (let c = 0; c < 3; c++) { const s = f[i * 4 + c] / al / 255, b = bl[i * 4 + c] / (bl[i * 4 + 3] || 1) / 255, k = amt * (bl[i * 4 + 3]); const sc = 1 - (1 - s) * (1 - b * Math.min(1, k)); out[i * 4 + c] = sc * 255; } }
      return out;
    }
    case 'noise': {
      const amt = a.num('amount', 12, 0, 255), mono = a.bool('mono', true), rng = mulberry32(a.num('seed', 1));
      map((r, g, b) => { const nn = (rng() - 0.5) * 2 * amt; return mono ? [r + nn, g + nn, b + nn] : [r + (rng() - 0.5) * 2 * amt, g + (rng() - 0.5) * 2 * amt, b + (rng() - 0.5) * 2 * amt]; });
      return out;
    }
    case 'levels': {
      const ib = a.num('in-black', 0, 0, 254), iw = a.num('in-white', 255, 1, 255), gm = a.num('gamma', 1, 0.05, 10), ob = a.num('out-black', 0, 0, 255), ow = a.num('out-white', 255, 0, 255);
      const chs = a.str('channels', 'rgb');
      const lut = new Uint8Array(256);
      for (let i = 0; i < 256; i++) lut[i] = clamp(Math.round(ob + (ow - ob) * Math.pow(clamp((i - ib) / Math.max(1, iw - ib), 0, 1), 1 / gm)), 0, 255);
      map((r, g, b) => [chs.includes('r') ? lut[r] : r, chs.includes('g') ? lut[g] : g, chs.includes('b') ? lut[b] : b]);
      return out;
    }
    case 'curves': {
      const pts = String(a.req('points')).trim().split(/[\s;|]+/).map((t) => t.split(',').map(Number));
      if (pts.some((p) => p.length !== 2 || p.some(Number.isNaN))) fail('curves points="x,y x,y ..." (0..255)');
      const lut = curveLUT(pts), chs = a.str('channels', 'rgb');
      map((r, g, b) => [chs.includes('r') ? lut[r] : r, chs.includes('g') ? lut[g] : g, chs.includes('b') ? lut[b] : b]);
      return out;
    }
    case 'brightness': {
      const br = a.num('brightness', 0, -100, 100) * 2.55, ct = a.num('contrast', 0, -100, 100), f = (259 * (ct * 2.55 + 255)) / (255 * (259 - ct * 2.55));
      map((r, g, b) => [f * (r + br - 128) + 128, f * (g + br - 128) + 128, f * (b + br - 128) + 128]);
      return out;
    }
    case 'hsl': {
      const dh = a.num('hue', 0, -360, 360), ds = a.num('sat', 0, -100, 100) / 100, dl = a.num('light', 0, -100, 100) / 100;
      map((r, g, b) => { const [h0, s0, l0] = rgb2hsl(r, g, b); const l1 = dl >= 0 ? l0 + (1 - l0) * dl : l0 * (1 + dl); return hsl2rgb(h0 + dh, clamp(ds >= 0 ? s0 + (1 - s0) * ds : s0 * (1 + ds), 0, 1), clamp(l1, 0, 1)); });
      return out;
    }
    case 'colorize': {
      const hue = a.num('hue', 30), s = a.num('sat', 50, 0, 100) / 100;
      map((r, g, b) => hsl2rgb(hue, s, lum(r, g, b) / 255));
      return out;
    }
    case 'invert': map((r, g, b) => [255 - r, 255 - g, 255 - b]); return out;
    case 'desaturate': { const amt = a.num('amount', 1, 0, 1); map((r, g, b) => { const l = lum(r, g, b); return [lerp(r, l, amt), lerp(g, l, amt), lerp(b, l, amt)]; }); return out; }
    case 'threshold': { const t = a.num('level', 128, 0, 255); map((r, g, b) => { const v = lum(r, g, b) >= t ? 255 : 0; return [v, v, v]; }); return out; }
    case 'posterize': { const lv = Math.round(a.num('levels', 4, 2, 64)); map((r, g, b) => [r, g, b].map((v) => Math.round(Math.round((v / 255) * (lv - 1)) * (255 / (lv - 1))))); return out; }
    case 'gradmap': {
      const g = makeGradient({ stops: a.req('stops'), from: [0, 0], to: [255, 0], type: 'linear' }, swatches), tmp = [0, 0, 0, 1];
      map((r, gg, b) => { g(lum(r, gg, b) - 0.5, 0, tmp); return [tmp[0], tmp[1], tmp[2]]; });
      return out;
    }
    case 'pixelate': {
      const s = Math.round(a.num('size', 8, 2, 256));
      for (let by = 0; by < h; by += s) for (let bx = 0; bx < w; bx += s) {
        let r = 0, g = 0, b = 0, al = 0, c = 0;
        for (let y = by; y < Math.min(h, by + s); y++) for (let x = bx; x < Math.min(w, bx + s); x++) { const o = (y * w + x) * 4, aa = src[o + 3]; r += src[o] * aa; g += src[o + 1] * aa; b += src[o + 2] * aa; al += aa; c++; }
        for (let y = by; y < Math.min(h, by + s); y++) for (let x = bx; x < Math.min(w, bx + s); x++) { const o = (y * w + x) * 4; out[o] = al ? r / al : 0; out[o + 1] = al ? g / al : 0; out[o + 2] = al ? b / al : 0; out[o + 3] = al / c; }
      }
      return out;
    }
    case 'kuwahara': { // painterly: pick the least-variance quadrant mean
      const R = Math.round(a.num('radius', 3, 1, 12));
      const L = new Float32Array(n); for (let i = 0; i < n; i++) L[i] = lum(src[i * 4], src[i * 4 + 1], src[i * 4 + 2]);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let bestV = Infinity, br = 0, bg = 0, bb = 0, ba = 0;
        for (let q = 0; q < 4; q++) {
          const xa = q & 1 ? x : x - R, xb = q & 1 ? x + R : x, ya = q & 2 ? y : y - R, yb = q & 2 ? y + R : y;
          let sr = 0, sg = 0, sb = 0, sa = 0, sl = 0, sl2 = 0, c = 0;
          for (let yy = Math.max(0, ya); yy <= Math.min(h - 1, yb); yy++) for (let xx = Math.max(0, xa); xx <= Math.min(w - 1, xb); xx++) { const i = yy * w + xx, l = L[i]; sr += src[i * 4]; sg += src[i * 4 + 1]; sb += src[i * 4 + 2]; sa += src[i * 4 + 3]; sl += l; sl2 += l * l; c++; }
          const v = sl2 / c - (sl / c) * (sl / c);
          if (v < bestV) { bestV = v; br = sr / c; bg = sg / c; bb = sb / c; ba = sa / c; }
        }
        const o = (y * w + x) * 4; out[o] = br; out[o + 1] = bg; out[o + 2] = bb; out[o + 3] = ba;
      }
      return out;
    }
    case 'edges': {
      const L = new Float32Array(n); for (let i = 0; i < n; i++) L[i] = lum(src[i * 4], src[i * 4 + 1], src[i * 4 + 2]);
      const st = a.num('strength', 1, 0, 10);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const g = (xx, yy) => L[clamp(yy, 0, h - 1) * w + clamp(xx, 0, w - 1)];
        const gx = -g(x - 1, y - 1) - 2 * g(x - 1, y) - g(x - 1, y + 1) + g(x + 1, y - 1) + 2 * g(x + 1, y) + g(x + 1, y + 1);
        const gy = -g(x - 1, y - 1) - 2 * g(x, y - 1) - g(x + 1, y - 1) + g(x - 1, y + 1) + 2 * g(x, y + 1) + g(x + 1, y + 1);
        const v = 255 - clamp(Math.sqrt(gx * gx + gy * gy) * st, 0, 255), o = (y * w + x) * 4;
        out[o] = v; out[o + 1] = v; out[o + 2] = v; out[o + 3] = src[o + 3];
      }
      return out;
    }
    case 'distort': {
      const amt = a.num('amount', 8, 0, 200), sc = a.num('scale', 40, 2, 1000), seed = a.num('seed', 1), f = toPremul(src, w, h), o = new Float32Array(f.length);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const sx = clamp(x + (fbm(x / sc, y / sc, seed, 3) - 0.5) * 2 * amt, 0, w - 1), sy = clamp(y + (fbm(x / sc + 31.7, y / sc + 11.3, seed + 9, 3) - 0.5) * 2 * amt, 0, h - 1);
        const x0 = Math.floor(sx), y0 = Math.floor(sy), x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1), tx = sx - x0, ty = sy - y0;
        for (let c = 0; c < 4; c++) o[(y * w + x) * 4 + c] = (f[(y0 * w + x0) * 4 + c] * (1 - tx) + f[(y0 * w + x1) * 4 + c] * tx) * (1 - ty) + (f[(y1 * w + x0) * 4 + c] * (1 - tx) + f[(y1 * w + x1) * 4 + c] * tx) * ty;
      }
      return fromPremul(o, w, h);
    }
    case 'clouds': {
      // procedural fractal clouds mapped through a gradient; composited over the layer by `amount`
      const sc = a.num('scale', 120, 4, 4000), oct = Math.round(a.num('octaves', 5, 1, 8)), seed = a.num('seed', 1), amt = a.num('amount', 1, 0, 1), con = a.num('contrast', 2.2, 0.2, 8);
      const g = makeGradient({ stops: a.str('stops', '#000000 #ffffff'), from: [0, 0], to: [255, 0], type: 'linear' }, swatches), tmp = [0, 0, 0, 1];
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const v = clamp((fbm(x / sc, y / sc, seed, oct) - 0.5) * con + 0.5, 0, 1);
        g(v * 255, 0, tmp);
        overPx(out, (y * w + x) * 4, tmp[0], tmp[1], tmp[2], amt * tmp[3]);
      }
      return out;
    }
    case 'vignette': {
      // darken (or tint) towards the edges of the layer / selection
      const amt = a.num('amount', 0.6, 0, 1), rad = a.num('radius', 0.6, 0, 2), soft = a.num('softness', 0.6, 0.01, 3), col = a.color('color', '#000000'), ct = a.list('center', 2);
      const cx = ct ? ct[0] : w / 2, cy = ct ? ct[1] : h / 2, half = 0.5 * Math.hypot(w, h) || 1;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const t = smoothstep(rad, rad + soft, Math.hypot(x + 0.5 - cx, y + 0.5 - cy) / half);
        if (t > 0) overPx(out, (y * w + x) * 4, col.r, col.g, col.b, amt * t * col.a);
      }
      return out;
    }
    default: if (FILTERS.includes(name)) return require('./filters2').run(name, src, w, h, a, swatches); return fail(`unknown filter '${name}'; list: ${FILTERS.join(' ')}`);
  }
}
const FILTERS = ['blur', 'motion', 'sharpen', 'glow', 'noise', 'levels', 'curves', 'brightness', 'hsl', 'colorize', 'invert', 'desaturate', 'threshold', 'posterize', 'gradmap', 'pixelate', 'kuwahara', 'edges', 'distort', 'clouds', 'vignette'];
FILTERS.push(...require('./filters2').NAMES);
// ---------- resampling ----------
function axisWeights(sd, dd, kernel) {
  const scale = sd / dd, support = kernel === 'nearest' ? 0 : Math.max(1, scale), out = [];
  for (let i = 0; i < dd; i++) {
    const c = (i + 0.5) * scale;
    if (kernel === 'nearest') { out.push({ s: clamp(Math.floor(c), 0, sd - 1), w: [1] }); continue; }
    const lo = Math.max(0, Math.floor(c - support)), hi = Math.min(sd - 1, Math.ceil(c + support) - 1), ws = [];
    let sum = 0;
    for (let k = lo; k <= hi; k++) { const t = Math.abs(k + 0.5 - c) / support, wv = Math.max(0, 1 - t); ws.push(wv); sum += wv; }
    if (!sum) { out.push({ s: clamp(Math.floor(c), 0, sd - 1), w: [1] }); continue; }
    out.push({ s: lo, w: ws.map((v) => v / sum) });
  }
  return out;
}
/** Resample RGBA (premultiplied internally). kernel: 'linear'|'nearest'. Returns Uint8ClampedArray dw*dh*4. */
function resample(src, sw, sh, dw, dh, kernel) {
  kernel = kernel || 'linear';
  if (kernel === 'nearest') {
    const out = new Uint8ClampedArray(dw * dh * 4), wx = axisWeights(sw, dw, 'nearest'), wy = axisWeights(sh, dh, 'nearest');
    for (let y = 0; y < dh; y++) for (let x = 0; x < dw; x++) { const s = (wy[y].s * sw + wx[x].s) * 4, d = (y * dw + x) * 4; out[d] = src[s]; out[d + 1] = src[s + 1]; out[d + 2] = src[s + 2]; out[d + 3] = src[s + 3]; }
    return out;
  }
  const f = toPremul(src, sw, sh), wx = axisWeights(sw, dw, kernel), wy = axisWeights(sh, dh, kernel);
  const tmp = new Float32Array(dw * sh * 4);
  for (let y = 0; y < sh; y++) for (let x = 0; x < dw; x++) {
    const { s, w } = wx[x]; let a = 0, b = 0, c = 0, d = 0;
    for (let k = 0; k < w.length; k++) { const p = (y * sw + s + k) * 4; a += f[p] * w[k]; b += f[p + 1] * w[k]; c += f[p + 2] * w[k]; d += f[p + 3] * w[k]; }
    const q = (y * dw + x) * 4; tmp[q] = a; tmp[q + 1] = b; tmp[q + 2] = c; tmp[q + 3] = d;
  }
  const o = new Float32Array(dw * dh * 4);
  for (let y = 0; y < dh; y++) { const { s, w } = wy[y]; for (let x = 0; x < dw; x++) {
    let a = 0, b = 0, c = 0, d = 0;
    for (let k = 0; k < w.length; k++) { const p = ((s + k) * dw + x) * 4; a += tmp[p] * w[k]; b += tmp[p + 1] * w[k]; c += tmp[p + 2] * w[k]; d += tmp[p + 3] * w[k]; }
    const q = (y * dw + x) * 4; o[q] = a; o[q + 1] = b; o[q + 2] = c; o[q + 3] = d;
  } }
  return fromPremul(o, dw, dh);
}
/** Affine transform of a full RGBA buffer: dest(x,y) samples src at inverse(M). m = [a,b,c,d,e,f] maps src->dst. Bilinear. */
function affine(src, w, h, m) {
  const [a, b, c, d, e, f] = m, det = a * d - b * c;
  if (Math.abs(det) < 1e-9) fail('degenerate transform');
  const ia = d / det, ib = -b / det, ic = -c / det, id = a / det, ie = (c * f - d * e) / det, iff = (b * e - a * f) / det;
  const P = toPremul(src, w, h), o = new Float32Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const px = x + 0.5, py = y + 0.5, sx = ia * px + ic * py + ie - 0.5, sy = ib * px + id * py + iff - 0.5;
    if (sx < -1 || sy < -1 || sx > w || sy > h) continue;
    const x0 = Math.floor(sx), y0 = Math.floor(sy), tx = sx - x0, ty = sy - y0;
    for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) {
      const xx = x0 + i, yy = y0 + j;
      if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
      const wt = (i ? tx : 1 - tx) * (j ? ty : 1 - ty), p = (yy * w + xx) * 4, q = (y * w + x) * 4;
      o[q] += P[p] * wt; o[q + 1] += P[p + 1] * wt; o[q + 2] += P[p + 2] * wt; o[q + 3] += P[p + 3] * wt;
    }
  }
  return fromPremul(o, w, h);
}
/**
 * Perspective / corner-pin warp. Source rect [rx,ry,rw,rh] of the RGBA image is mapped so that its corners
 * TL,TR,BR,BL land on quad[0..3] ([[x,y]..]). Inverse mapping, 2x2 supersampled bilinear, premultiplied.
 */
function warpQuad(src, w, h, rect, quad) {
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = quad;
  const sx = x0 - x1 + x2 - x3, sy = y0 - y1 + y2 - y3;
  let A, B, C, D, E, F, G = 0, H = 0;
  if (Math.abs(sx) < 1e-9 && Math.abs(sy) < 1e-9) { A = x1 - x0; B = x3 - x0; C = x0; D = y1 - y0; E = y3 - y0; F = y0; }
  else {
    const dx1 = x1 - x2, dx2 = x3 - x2, dy1 = y1 - y2, dy2 = y3 - y2, den = dx1 * dy2 - dx2 * dy1;
    if (Math.abs(den) < 1e-9) fail('quad is degenerate (points collinear)');
    G = (sx * dy2 - dx2 * sy) / den; H = (dx1 * sy - sx * dy1) / den;
    A = x1 - x0 + G * x1; B = x3 - x0 + H * x3; C = x0; D = y1 - y0 + G * y1; E = y3 - y0 + H * y3; F = y0;
  }
  // inverse of M = [[A,B,C],[D,E,F],[G,H,1]]
  const co = [E - F * H, C * H - B, B * F - C * E, F * G - D, A - C * G, C * D - A * F, D * H - E * G, B * G - A * H, A * E - B * D];
  const det = A * co[0] + B * co[3] + C * co[6];
  if (Math.abs(det) < 1e-12) fail('quad is degenerate (zero area)');
  const [rx, ry, rw, rh] = rect, P = toPremul(src, w, h), o = new Float32Array(w * h * 4);
  // bounding box of the quad limits the work
  const bx0 = Math.max(0, Math.floor(Math.min(x0, x1, x2, x3)) - 1), bx1 = Math.min(w - 1, Math.ceil(Math.max(x0, x1, x2, x3)) + 1);
  const by0 = Math.max(0, Math.floor(Math.min(y0, y1, y2, y3)) - 1), by1 = Math.min(h - 1, Math.ceil(Math.max(y0, y1, y2, y3)) + 1);
  const offs = [0.25, 0.75], wsign = Math.sign(co[6] * ((x0 + x1 + x2 + x3) / 4) + co[7] * ((y0 + y1 + y2 + y3) / 4) + co[8]) || 1;
  for (let y = by0; y <= by1; y++) for (let x = bx0; x <= bx1; x++) {
    let r = 0, g = 0, b = 0, al = 0;
    for (const oy of offs) for (const ox of offs) {
      const px = x + ox, py = y + oy;
      const uw = co[0] * px + co[1] * py + co[2], vw = co[3] * px + co[4] * py + co[5], ww = co[6] * px + co[7] * py + co[8];
      if (ww * wsign <= 1e-12) continue; // behind the horizon of an extreme perspective
      const u = uw / ww, v = vw / ww;
      if (!(u >= 0 && u <= 1 && v >= 0 && v <= 1)) continue;
      const fx = rx + u * rw - 0.5, fy = ry + v * rh - 0.5, ix = Math.floor(fx), iy = Math.floor(fy), tx = fx - ix, ty = fy - iy;
      for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) {
        const xx = Math.min(w - 1, Math.max(0, ix + i)), yy = Math.min(h - 1, Math.max(0, iy + j));
        const wt = (i ? tx : 1 - tx) * (j ? ty : 1 - ty), q = (yy * w + xx) * 4;
        r += P[q] * wt; g += P[q + 1] * wt; b += P[q + 2] * wt; al += P[q + 3] * wt;
      }
    }
    const q = (y * w + x) * 4; o[q] = r / 4; o[q + 1] = g / 4; o[q + 2] = b / 4; o[q + 3] = al / 4;
  }
  return fromPremul(o, w, h);
}
module.exports = { ellipsePoly, rectPoly, regularPoly, rasterize, makeGradient, parseStops, paintCoverage, floodFill, morphCoverage, boxBlurCh, gaussPremul, runFilter, FILTERS, resample, affine, warpQuad, toPremul, fromPremul, splitTokens, curveLUT };
