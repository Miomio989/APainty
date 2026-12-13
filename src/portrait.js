'use strict';
// Portrait toolkit (0.8.1). Realistic faces were where agents burnt the most commands: every brow hair, every iris fibre
// and every cheekbone highlight had to be listed by hand (the 0.8.0 Teto script carried ~250 hand-written strokes for
// two eyes and two brows). These commands generate that work from the landmarks `face` prints:
//
//   brow     inner=x,y peak=x,y outer=x,y [thick= color= density= soft= tail= hair= seed=]   procedural brow: soft underlay + hair strokes
//   contour  top= chin= [cx= w= style= yaw= tilt=] [dir= strength= side= layer=]               face modelling: clipped shade + light layers
//   realEye  (called by `eye style=real`, see anime.js)                                         photographic eye: fibres, limbal ring, lashes
//
// All three are deterministic (seeded) and honour selections / alpha lock like every other painting command.
const { clamp, lerp, smoothstep, fail, mulberry32, vnoise } = require('./util');
const { rgb2hsl, hsl2rgb } = require('./color');
const { layout, STYLES } = require('./face');
const E = () => require('./engine');

const pullHue = (h, target, f) => h + ((((target - h + 540) % 360) - 180) * f);
const mixRGB = (p, q, t) => [lerp(p[0], q[0], t), lerp(p[1], q[1], t), lerp(p[2], q[2], t)];

/** Coverage of the capsule (x0,y0,r0)-(x1,y1,r1), max-combined into cov (w*h floats whose origin is canvas ox,oy). */
function stampCapsule(cov, w, h, ox, oy, x0, y0, r0, x1, y1, r1) {
  const m = Math.max(r0, r1) + 1;
  const xa = Math.max(0, Math.floor(Math.min(x0, x1) - m - ox)), xb = Math.min(w - 1, Math.ceil(Math.max(x0, x1) + m - ox));
  const ya = Math.max(0, Math.floor(Math.min(y0, y1) - m - oy)), yb = Math.min(h - 1, Math.ceil(Math.max(y0, y1) + m - oy));
  const dx = x1 - x0, dy = y1 - y0, l2 = dx * dx + dy * dy;
  for (let y = ya; y <= yb; y++) {
    for (let x = xa; x <= xb; x++) {
      const px = x + ox + 0.5, py = y + oy + 0.5;
      const t = l2 > 1e-9 ? clamp(((px - x0) * dx + (py - y0) * dy) / l2, 0, 1) : 0;
      const d = Math.hypot(px - x0 - dx * t, py - y0 - dy * t), c = clamp(r0 + (r1 - r0) * t + 0.5 - d, 0, 1);
      if (c > cov[y * w + x]) cov[y * w + x] = c;
    }
  }
}
/** Normal "over" of an RGBA colour into a non-premultiplied RGBA byte buffer. */
function overPx(out, o, r, g, b, a) {
  if (a <= 0.002) return;
  const da = out[o + 3] / 255, fa = a + da * (1 - a);
  out[o] = (r * a + out[o] * da * (1 - a)) / fa; out[o + 1] = (g * a + out[o + 1] * da * (1 - a)) / fa; out[o + 2] = (b * a + out[o + 2] * da * (1 - a)) / fa; out[o + 3] = fa * 255;
}
/** Copy a canvas rect of RGBA data into a fresh buffer (rect already clipped). */
function copyRect(data, W, rect) {
  const [x0, y0, rw, rh] = rect, out = new Uint8ClampedArray(rw * rh * 4);
  for (let y = 0; y < rh; y++) out.set(data.subarray(((y0 + y) * W + x0) * 4, ((y0 + y) * W + x0 + rw) * 4), y * rw * 4);
  return out;
}
const clipR = (x, y, w, h, W, H) => { const x0 = Math.max(0, Math.floor(x)), y0 = Math.max(0, Math.floor(y)), x1 = Math.min(W, Math.ceil(x + w)), y1 = Math.min(H, Math.ceil(y + h)); return x1 > x0 && y1 > y0 ? [x0, y0, x1 - x0, y1 - y0] : null; };

// ------------------------------------------------------------------------------------------------------------ brow
/** Brow spine: the parabola through inner / peak / outer, resampled by arc length. Returns at(u) -> {x,y,tx,ty,nx,ny} (n = up). */
function browSpine(P) {
  const d01 = Math.hypot(P[1][0] - P[0][0], P[1][1] - P[0][1]) || 1, d12 = Math.hypot(P[2][0] - P[1][0], P[2][1] - P[1][1]) || 1, t1 = d01 / (d01 + d12);
  const at = (t) => {
    const l0 = ((t - t1) * (t - 1)) / ((0 - t1) * (0 - 1)), l1 = (t * (t - 1)) / (t1 * (t1 - 1)), l2 = (t * (t - t1)) / ((1 - 0) * (1 - t1));
    return [P[0][0] * l0 + P[1][0] * l1 + P[2][0] * l2, P[0][1] * l0 + P[1][1] * l1 + P[2][1] * l2];
  };
  const N = 96, pts = [], cum = [0];
  for (let i = 0; i <= N; i++) { pts.push(at(i / N)); if (i) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1])); }
  const length = cum[N];
  const sample = (u) => {
    const target = clamp(u, 0, 1) * length; let i = 1;
    while (i < N && cum[i] < target) i++;
    const seg = cum[i] - cum[i - 1] || 1, f = (target - cum[i - 1]) / seg, a = pts[i - 1], b = pts[i];
    let tx = b[0] - a[0], ty = b[1] - a[1]; const tl = Math.hypot(tx, ty) || 1; tx /= tl; ty /= tl;
    let nx = ty, ny = -tx; if (ny > 0) { nx = -nx; ny = -ny; } // the normal that points up the canvas
    return { x: a[0] + (b[0] - a[0]) * f, y: a[1] + (b[1] - a[1]) * f, tx, ty, nx, ny };
  };
  return { length, at: sample };
}

/** Half thickness of the brow along its length (u = 0 head .. 1 tail): full at the head, tapering to a fine tail. */
const browHalf = (thick, tail, u) => 0.5 * thick * (0.62 + 0.38 * smoothstep(0, 0.14, u)) * (1 - tail * 0.93 * smoothstep(0.42, 1, u));

function browPixels(o) {
  const { P, thick, color, density, soft, tail, hairW, seed, W, H, data } = o;
  const sp = browSpine(P), L = sp.length, reach = thick + L * 0.3 + 4;
  const xs = P.map((p) => p[0]), ys = P.map((p) => p[1]);
  const rect = clipR(Math.min(...xs) - reach, Math.min(...ys) - reach, Math.max(...xs) - Math.min(...xs) + 2 * reach, Math.max(...ys) - Math.min(...ys) + 2 * reach, W, H);
  if (!rect) fail('brow: outside the canvas');
  const [rx, ry, rw, rh] = rect, out = copyRect(data, W, rect), rng = mulberry32(seed);
  const tint = (f) => [clamp(color[0] * f, 0, 255), clamp(color[1] * f, 0, 255), clamp(color[2] * f, 0, 255)];

  // 1. soft underlay: the "powdered" brow body that sits under the hairs (also makes sparse brows read as one shape)
  if (soft > 0) {
    const cov = new Float32Array(rw * rh);
    for (let i = 0; i < 64; i++) {
      const a = sp.at(i / 64), b = sp.at((i + 1) / 64);
      stampCapsule(cov, rw, rh, rx, ry, a.x, a.y, browHalf(thick, tail, i / 64) * 0.92, b.x, b.y, browHalf(thick, tail, (i + 1) / 64) * 0.92);
    }
    const blurred = E().boxBlur(cov, rw, rh, Math.max(1, Math.round(thick * 0.1)), 2), uc = mixRGB(color, [150, 110, 96], 0.25);
    for (let i = 0; i < rw * rh; i++) overPx(out, i * 4, uc[0], uc[1], uc[2], clamp(blurred[i] * 1.25, 0, 1) * soft * 0.8);
  }

  // 2. hairs: tapered curved capsules whose growth direction swings from "up" at the head to "along the brow" at the tail
  const count = Math.min(9000, Math.round(density * L * thick * 0.55));
  let drawn = 0;
  for (let n = 0; n < count; n++) {
    const u0 = rng(), side = rng() * 2 - 1, o2 = Math.sign(side) * Math.pow(Math.abs(side), 0.85);
    const s = sp.at(u0), hh = browHalf(thick, tail, u0);
    let x = s.x + s.nx * o2 * hh, y = s.y + s.ny * o2 * hh;
    const lean = (lerp(72, -6, smoothstep(0, 0.85, u0)) - o2 * 20 + (rng() - 0.5) * 16) * (Math.PI / 180);
    const len = (0.55 + 0.6 * rng()) * (thick * 0.95 + L * 0.05) * (0.7 + 0.3 * Math.sin(Math.PI * clamp(u0, 0, 1)));
    const pts = [[x, y]], K = 5;
    for (let k = 1; k <= K; k++) {
      const a = lean * (1 - 0.5 * (k / K)), dx = s.tx * Math.cos(a) + s.nx * Math.sin(a), dy = s.ty * Math.cos(a) + s.ny * Math.sin(a);
      x += dx * (len / K); y += dy * (len / K); pts.push([x, y]);
    }
    const r0 = Math.max(0.3, hairW * 0.5), r1 = Math.max(0.12, hairW * 0.1);
    let bx0 = 1e9, by0 = 1e9, bx1 = -1e9, by1 = -1e9;
    for (const p of pts) { bx0 = Math.min(bx0, p[0]); by0 = Math.min(by0, p[1]); bx1 = Math.max(bx1, p[0]); by1 = Math.max(by1, p[1]); }
    const hx = Math.max(rx, Math.floor(bx0 - r0 - 1)), hy = Math.max(ry, Math.floor(by0 - r0 - 1)), hw = Math.min(rx + rw, Math.ceil(bx1 + r0 + 1)) - hx, hhh = Math.min(ry + rh, Math.ceil(by1 + r0 + 1)) - hy;
    if (hw <= 0 || hhh <= 0) continue;
    const cov = new Float32Array(hw * hhh);
    for (let k = 0; k < K; k++) stampCapsule(cov, hw, hhh, hx, hy, pts[k][0], pts[k][1], lerp(r0, r1, k / K), pts[k + 1][0], pts[k + 1][1], lerp(r0, r1, (k + 1) / K));
    const c = tint(0.78 + rng() * 0.5), al = (0.42 + 0.5 * rng()) * (0.55 + 0.45 * (1 - o2 * o2)) * (0.8 + 0.2 * smoothstep(1, 0.5, u0));
    for (let j = 0; j < hhh; j++) for (let i = 0; i < hw; i++) { const cv = cov[j * hw + i]; if (cv > 0.01) overPx(out, ((hy - ry + j) * rw + (hx - rx + i)) * 4, c[0], c[1], c[2], cv * al); }
    drawn++;
  }
  return { rect, out, hairs: drawn, length: L };
}

// ------------------------------------------------------------------------------------------------------------ realistic eye
/** Photographic eye. Local frame: u along the eye (+1 = inner corner for side=l), v down, both in half-widths. */
function realEye(o) {
  const { cx, cy, s, mirror, tilt, open, look, base, lash, lw, hi, pupilK, irisK, skin, lightDeg, lashLen, seed, W, H, data } = o;
  const th = (tilt * Math.PI) / 180, ct = Math.cos(th), st = Math.sin(th), pxl = 1 / s, sgn = mirror ? -1 : 1;
  const hU = 0.56 * open, hL = 0.17 + 0.09 * Math.min(1, open);
  const upper = (u) => { const t = (u - 0.18) / (u < 0.18 ? 1.18 : 0.82); return -hU * Math.pow(Math.max(0, 1 - t * t), 0.8); };
  const lower = (u) => hL * Math.pow(Math.max(0, 1 - u * u), 0.85);
  const toPx = (u, v) => [cx + sgn * (u * ct - v * st) * s, cy + (u * st + v * ct) * s];
  const rect = clipR(cx - s * 2.0, cy - s * 1.7, s * 4.0, s * 3.4, W, H);
  if (!rect) fail('eye: outside the canvas');
  const [rx, ry, rw, rh] = rect, out = copyRect(data, W, rect), rng = mulberry32(seed + 11);

  // iris geometry (the iris sits under the upper lid: its top edge is hidden, as on a real eye)
  const rI = 0.47 * irisK, rP = clamp(0.4 * pupilK, 0.2, 0.72) * rI;
  const icx = clamp(look[0], -1, 1) * 0.3 * sgn, icy = upper(icx) + rI * 0.93 + clamp(look[1], -1, 1) * 0.12;
  const lxL = Math.cos((lightDeg * Math.PI) / 180) * sgn, lyL = -Math.sin((lightDeg * Math.PI) / 180); // light direction in the local frame

  // lashes -> coverage buffers (px space, one capsule chain per hair, max-combined so overlaps never darken)
  const covUp = new Float32Array(rw * rh), covLow = new Float32Array(rw * rh);
  const rpx = (r, min) => Math.max(min, r * s);
  const nU = clamp(Math.round(s * 0.78), 13, 52);
  for (let i = 0; i < nU; i++) {
    const u = clamp(0.92 - (1.97 * (i + rng() * 0.6)) / nU, -1.04, 0.92), e = 0.02;
    const slope = (upper(u + e) - upper(u - e)) / (2 * e);
    let nu = slope, nv = -1; const nl = Math.hypot(nu, nv); nu /= nl; nv /= nl;
    const bias = 0.14 + 0.62 * smoothstep(0.15, -1.0, u);
    let du = nu - bias, dv = nv; const dl = Math.hypot(du, dv); du /= dl; dv /= dl;
    const len = lashLen * (0.2 + 0.3 * smoothstep(0.7, -0.75, u) + 0.07 * rng()) * (u < -0.9 ? 0.85 : 1);
    let [pu, pv] = [u, upper(u) - 0.012]; const pts = [toPx(pu, pv)], K = 6;
    for (let k = 1; k <= K; k++) {
      const f = k / K, cu = du - 0.25 * f, cv = dv - 0.95 * f * f; const cl = Math.hypot(cu, cv); // tips sweep outwards and curl up
      pu += (cu / cl) * (len / K); pv += (cv / cl) * (len / K); pts.push(toPx(pu, pv));
    }
    const r0 = rpx(0.034 * lw * (1 + 0.45 * smoothstep(0.5, -0.8, u)), 0.5), r1 = rpx(0.006 * lw, 0.16);
    for (let k = 0; k < K; k++) stampCapsule(covUp, rw, rh, rx, ry, pts[k][0], pts[k][1], lerp(r0, r1, k / K), pts[k + 1][0], pts[k + 1][1], lerp(r0, r1, (k + 1) / K));
  }
  // lash line / liner: a tapered capsule chain hugging the lid edge, heavier towards the outer corner, with a small flick
  const liner = [];
  for (let i = 0; i <= 40; i++) { const u = 0.96 - (2.0 * i) / 40, r = (0.026 + 0.034 * smoothstep(0.3, -0.9, u)) * lw; liner.push([u, upper(u) - (r * 0.55), r]); }
  const e0 = liner[liner.length - 1]; liner.push([e0[0] - 0.08, e0[1] - 0.03, e0[2] * 0.7], [e0[0] - 0.17, e0[1] - 0.07, e0[2] * 0.35]);
  for (let k = 0; k < liner.length - 1; k++) {
    const a = toPx(liner[k][0], liner[k][1]), b = toPx(liner[k + 1][0], liner[k + 1][1]);
    stampCapsule(covUp, rw, rh, rx, ry, a[0], a[1], rpx(liner[k][2], 0.55), b[0], b[1], rpx(liner[k + 1][2], 0.4));
  }
  const nL = Math.max(6, Math.round(nU * 0.45));
  for (let i = 0; i < nL; i++) {
    const u = -0.86 + (1.4 * (i + rng() * 0.7)) / nL;
    let pu = u, pv = lower(u) + 0.014; const len = lashLen * (0.05 + 0.06 * rng()) * (1 + 0.5 * smoothstep(0.3, -0.8, u)), pts = [toPx(pu, pv)], K = 3;
    for (let k = 1; k <= K; k++) { pu -= 0.35 * (len / K); pv += 0.94 * (len / K); pts.push(toPx(pu, pv)); }
    for (let k = 0; k < K; k++) stampCapsule(covLow, rw, rh, rx, ry, pts[k][0], pts[k][1], rpx(0.011 * lw, 0.3) * (1 - k / K * 0.6), pts[k + 1][0], pts[k + 1][1], rpx(0.011 * lw, 0.3) * (1 - (k + 1) / K * 0.6));
  }

  const skinDark = [skin[0] * 0.62, skin[1] * 0.46, skin[2] * 0.44], skinRim = mixRGB(skin, [238, 138, 132], 0.5);
  const lighten = base.map((c) => lerp(c, 255, 0.5)), warm = mixRGB(base, [226, 176, 112], 0.55), lowCol = mixRGB(lash, skin, 0.3);
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      let dx = rx + x + 0.5 - cx; const dy = ry + y + 0.5 - cy; if (mirror) dx = -dx;
      const u = (dx * ct + dy * st) / s, v = (-dx * st + dy * ct) / s, oi = (y * rw + x) * 4;
      let pr = 0, pg = 0, pb = 0, pa = 0;
      const over = (c, al) => { if (al <= 0.002) return; pr = c[0] * al + pr * (1 - al); pg = c[1] * al + pg * (1 - al); pb = c[2] * al + pb * (1 - al); pa = al + pa * (1 - al); };
      const au = Math.abs(u);
      if (au < 1.3) {
        const yU = upper(u), yL = lower(u), fade = smoothstep(1.2, 0.72, au);
        // lid skin: crease, fold shadow, shadow cast by the lashes onto the mobile lid
        const above = yU - v, crease = 0.21 + 0.07 * (1 - u * u);
        if (above > -0.03 && above < crease + 0.35 && fade > 0) {
          over(skinDark, 0.17 * fade * (1 - smoothstep(0, crease, above)) * smoothstep(-0.03, 0.01, above));
          over(skinDark, 0.1 * fade * (1 - smoothstep(0, 0.2, above - crease)) * smoothstep(crease - 0.02, crease + 0.02, above));
          over(skinDark, 0.6 * fade * clamp(1 - Math.abs(above - crease) / (0.028 + pxl), 0, 1));
        }
        if (v > yL && v < yL + 0.16) over(skinRim, 0.4 * fade * (1 - smoothstep(0, 0.045, v - yL)));
        const open_ = clamp((v - yU) / pxl * 0.8 + 0.5, 0, 1) * clamp((yL - v) / pxl * 0.8 + 0.5, 0, 1) * clamp((1 - au) / pxl * 0.6 + 0.2, 0, 1);
        if (open_ > 0.002) {
          const depth = v - yU, lidShade = 1 - smoothstep(0, 0.42, depth), corner = smoothstep(0.5, 1, au);
          // eyeball: white with a cast shadow under the lid, turning pink at the inner corner and grey at the outer one
          let sc = mixRGB([248, 244, 242], [176, 164, 174], 0.62 * lidShade);
          sc = mixRGB(sc, u > 0 ? [232, 176, 174] : [208, 200, 210], corner * 0.5);
          over(sc, open_);
          const di = Math.hypot(u - icx, v - icy) / rI, covI = clamp((1 - di) * rI / pxl + 0.5, 0, 1) * open_;
          if (covI > 0.002) {
            const ang = Math.atan2(v - icy, u - icx), ca = Math.cos(ang), sa = Math.sin(ang), pe = rP / rI;
            const fib = 0.55 * vnoise(ca * 7 + 11 + di * 0.8, sa * 7 + 3, seed) + 0.45 * vnoise(ca * 17 + di * 1.4, sa * 17, seed + 5);
            let c = base.map((q) => q * (0.5 + 0.95 * fib) * (0.82 + 0.3 * smoothstep(pe, 0.75, di)));
            const coll = smoothstep(pe, pe + 0.08, di) * (1 - smoothstep(0.42, 0.64, di));
            c = mixRGB(c, warm, coll * 0.5);
            c = c.map((q) => q * (1 - 0.66 * smoothstep(0.76, 0.98, di)));                                            // limbal ring
            c = mixRGB(c, lighten, 0.42 * smoothstep(0.05, 1, (v - icy) / rI) * smoothstep(0.3, 0.95, di));          // light through the iris
            c = c.map((q) => q * (1 - 0.62 * (1 - smoothstep(0, 0.5, depth))));                                       // lid shadow
            over(c, covI);
            over([9, 6, 8], clamp((pe - di) * rI / pxl + 0.5, 0, 1) * open_);                                           // pupil
            if (hi) {
              const spot = (hx, hy, rxh, ryh, al) => { const dh = Math.hypot((u - hx) / rxh, (v - hy) / ryh); over([255, 255, 255], clamp((1 - dh) * Math.min(rxh, ryh) / pxl + 0.5, 0, 1) * al * covI); };
              spot(icx + lxL * rI * 0.46, icy + lyL * rI * 0.46, rI * 0.2, rI * 0.23, 0.96);
              spot(icx - lxL * rI * 0.5, icy - lyL * rI * 0.5, rI * 0.09, rI * 0.09, 0.5);
              const gh = Math.hypot((u - icx - lxL * rI * 0.2) / (rI * 0.7), (v - icy - lyL * rI * 0.2) / (rI * 0.7)); over([255, 255, 255], clamp(1 - gh, 0, 1) * 0.1 * covI);
            }
          }
          // caruncle (the pink bump in the inner corner) and the wet line along the lower lid
          const cd = Math.hypot((u - 0.9) / 0.13, (v - 0.05) / 0.1); over([222, 128, 126], clamp(1 - cd, 0, 1) * 0.75 * open_);
          over([244, 176, 168], 0.3 * open_ * (1 - smoothstep(0, 0.05, yL - v)) * smoothstep(0.85, 0.5, au));
        }
      }
      const li = y * rw + x;
      if (covLow[li] > 0.01) over(lowCol, covLow[li] * 0.6);
      if (covUp[li] > 0.01) over(lash, covUp[li] * 0.96);
      if (pa > 0.002) overPx(out, oi, pr / pa, pg / pa, pb / pa, pa);
    }
  }
  return { rect, out };
}

// ------------------------------------------------------------------------------------------------------------ contour
/** Soft elliptical blob (rotated by ang) screen-combined into F, which covers the canvas region [ox,oy,w,h]. */
function blob(F, w, h, ox, oy, cx, cy, rx, ry, ang, k) {
  if (k <= 0 || rx <= 0 || ry <= 0) return;
  const m = Math.max(rx, ry) * 1.05, ca = Math.cos(ang), sa = Math.sin(ang);
  const xa = Math.max(0, Math.floor(cx - m - ox)), xb = Math.min(w - 1, Math.ceil(cx + m - ox)), ya = Math.max(0, Math.floor(cy - m - oy)), yb = Math.min(h - 1, Math.ceil(cy + m - oy));
  for (let y = ya; y <= yb; y++) {
    for (let x = xa; x <= xb; x++) {
      const px = x + ox + 0.5 - cx, py = y + oy + 0.5 - cy, a = (px * ca + py * sa) / rx, b = (-px * sa + py * ca) / ry, d = Math.hypot(a, b);
      if (d >= 1) continue;
      const g = 1 - smoothstep(0, 1, d), i = y * w + x;
      F[i] = 1 - (1 - F[i]) * (1 - k * g);
    }
  }
}
/** Soft line segment with half width hw and an amount ramp k0 -> k1. */
function bar(F, w, h, ox, oy, x0, y0, x1, y1, hw, k0, k1) {
  const m = hw * 1.05, xa = Math.max(0, Math.floor(Math.min(x0, x1) - m - ox)), xb = Math.min(w - 1, Math.ceil(Math.max(x0, x1) + m - ox)), ya = Math.max(0, Math.floor(Math.min(y0, y1) - m - oy)), yb = Math.min(h - 1, Math.ceil(Math.max(y0, y1) + m - oy));
  const dx = x1 - x0, dy = y1 - y0, l2 = dx * dx + dy * dy || 1;
  for (let y = ya; y <= yb; y++) {
    for (let x = xa; x <= xb; x++) {
      const px = x + ox + 0.5, py = y + oy + 0.5, t = clamp(((px - x0) * dx + (py - y0) * dy) / l2, 0, 1), d = Math.hypot(px - x0 - dx * t, py - y0 - dy * t) / hw;
      if (d >= 1) continue;
      const g = 1 - smoothstep(0, 1, d), k = lerp(k0, k1, t), i = y * w + x;
      F[i] = 1 - (1 - F[i]) * (1 - k * g);
    }
  }
}

/** Shade + light fields (0..1) for a face from its landmarks. Pure function (tested); fields cover rect [ox,oy,w,h]. */
function contourFields(L, o) {
  const { lightDeg, strength, side, rect } = o, [ox, oy, w, h] = rect;
  const sh = new Float32Array(w * h), li = new Float32Array(w * h), K = strength;
  const az = (lightDeg * Math.PI) / 180, lx = Math.cos(az), ly = -Math.sin(az), sL = lx >= 0 ? 1 : -1; // sL: side of the face that is lit
  const W = L.width, hgt = L.height, hw = W / 2, cx = L.crown.x, S = L.style, topY = L.crown.y;
  const Y = (v) => topY + v * hgt;
  const S_ = (x0, y0, x1, y1, r, k0, k1) => bar(sh, w, h, ox, oy, x0, y0, x1, y1, r, k0 * K, (k1 === undefined ? k0 : k1) * K);
  const L_ = (x0, y0, x1, y1, r, k0, k1) => bar(li, w, h, ox, oy, x0, y0, x1, y1, r, k0 * K, (k1 === undefined ? k0 : k1) * K);
  const bs = (x, y, rx, ry, ang, k) => blob(sh, w, h, ox, oy, x, y, rx, ry, ang, k * K), bl = (x, y, rx, ry, ang, k) => blob(li, w, h, ox, oy, x, y, rx, ry, ang, k * K);
  const nw = Math.abs(L.nostrilR.x - L.nostrilL.x) / 2 || W * 0.07, nose = L.noseBase, tip = L.noseTip, mouthW = Math.abs(L.mouthCornerR.x - L.mouthCornerL.x);
  const eyeY = (L.eyeL.centre.y + L.eyeR.centre.y) / 2, away = -sL;

  // nose: shadow side plane, bridge highlight, tip highlight, wings, nostrils, cast shadow below the tip
  S_(nose.x + away * nw * 0.55, eyeY + hgt * 0.03, nose.x + away * nw * 0.98, nose.y - hgt * 0.012, nw * 0.5, 0.1, 0.42);
  L_(nose.x + sL * nw * 0.14, eyeY + hgt * 0.02, tip.x + sL * nw * 0.1, tip.y - hgt * 0.012, nw * 0.24, 0.12, 0.3);
  bl(tip.x + sL * nw * 0.12, tip.y - hgt * 0.004, nw * 0.38, nw * 0.34, 0, 0.5);
  bs(nose.x + away * nw * 0.98, nose.y - hgt * 0.008, nw * 0.36, nw * 0.32, 0, 0.42); bs(nose.x + sL * nw * 0.98, nose.y - hgt * 0.008, nw * 0.34, nw * 0.3, 0, 0.2);
  bs(nose.x - nw * 0.42, nose.y - hgt * 0.003, nw * 0.2, nw * 0.14, 0, 0.55); bs(nose.x + nw * 0.42, nose.y - hgt * 0.003, nw * 0.2, nw * 0.14, 0, 0.55);
  bs(nose.x - lx * nw * 0.45, nose.y + hgt * 0.014 - ly * nw * 0.3, nw * 1.05, nw * 0.46, 0, 0.36);
  // philtrum, mouth, chin
  S_(nose.x + away * nw * 0.3, nose.y + hgt * 0.02, nose.x + away * nw * 0.3, L.upperLip.y - hgt * 0.012, nw * 0.42, 0.02, 0.1);
  L_(nose.x + sL * nw * 0.3, nose.y + hgt * 0.02, nose.x + sL * nw * 0.3, L.upperLip.y - hgt * 0.012, nw * 0.42, 0.02, 0.1);
  bs(L.mouth.x - lx * mouthW * 0.06, L.lowerLip.y + hgt * 0.056, mouthW * 0.42, hgt * 0.024, 0, 0.4);
  bl(L.chin.x + sL * W * 0.03, L.chin.y - hgt * 0.075, W * 0.11, hgt * 0.036, 0, 0.3);
  // cheeks: highlight on the cheekbone of the lit side, hollow below the bone on the far side
  L_(cx + sL * W * 0.17, eyeY + hgt * 0.2, cx + sL * W * 0.4, eyeY + hgt * 0.1, hgt * 0.05, 0.12, 0.34);
  L_(cx - sL * W * 0.17, eyeY + hgt * 0.2, cx - sL * W * 0.4, eyeY + hgt * 0.1, hgt * 0.04, 0.06, 0.16);
  S_(cx + away * W * 0.27, L.noseBase.y - hgt * 0.02, cx + away * W * 0.37, Y(S.mouthV) - hgt * 0.02, hgt * 0.1, 0.26, 0.1);
  S_(cx + sL * W * 0.3, L.noseBase.y - hgt * 0.01, cx + sL * W * 0.38, Y(S.mouthV) - hgt * 0.03, hgt * 0.05, 0.1, 0.03);
  // eyes: socket shade, inner-corner shadow, brow-bone light
  for (const side_ of [-1, 1]) {
    const e = side_ < 0 ? L.eyeL : L.eyeR, k = side_ === away ? 1.35 : 0.9, nx = e.inner.x - side_ * W * 0.01;
    bs(nx, e.inner.y + hgt * 0.008, W * 0.04, hgt * 0.04, 0, 0.3 * k);
    S_(e.inner.x, e.inner.y - hgt * 0.05, e.outer.x, e.outer.y - hgt * 0.07, hgt * 0.036, 0.15 * k);
    bl(e.centre.x, e.centre.y - hgt * 0.12, e.w * 0.9, hgt * 0.035, 0, 0.14);
  }
  // forehead and temples, jaw side
  bl(cx + sL * W * 0.1, Y(0.21), W * 0.3, hgt * 0.1, 0, 0.2);
  S_(cx + away * W * 0.46, Y(0.2), cx + away * W * 0.5, Y(0.45), W * 0.08, 0.28, 0.2);
  if (side > 0) {   // broad turn of the form: the far side of the face falls into shade
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const px = x + ox + 0.5, g = smoothstep(0.35, 1.05, ((px - cx) * away) / hw), i = y * w + x;
      if (g > 0) sh[i] = 1 - (1 - sh[i]) * (1 - g * side * 0.55 * K);
    }
  }
  return { shade: sh, light: li };
}

// ------------------------------------------------------------------------------------------------------------ commands
function build(hp) {
  const { target, commitRegion } = hp;

  const browCmd = (S) => {
    const { doc, a } = S, W = doc.width, H = doc.height;
    const pt = (k) => { const v = a.list(k, 2); if (!v) fail('brow: inner=x,y peak=x,y outer=x,y [thick=px color=#4a3028 density=1 soft=.35 tail=1 hair=px seed=7] (landmarks: `face` prints them as "brow: inner .. peak .. outer ..")'); return v; };
    const P = [pt('inner'), pt('peak'), pt('outer')];
    const span = Math.hypot(P[2][0] - P[0][0], P[2][1] - P[0][1]);
    if (span < 6) fail('brow: inner and outer are too close together');
    const thick = a.num('thick', span * 0.17, 1, 400), color = a.color('color', '#4a3028'), density = a.num('density', 1, 0.1, 4), soft = a.num('soft', 0.35, 0, 1);
    const tail = a.num('tail', 1, 0, 1), hairW = a.num('hair', Math.max(0.8, thick * 0.07), 0.2, 12), seed = a.num('seed', 7, 0, 1e6);
    const t = target(S); a.finish();
    const r = browPixels({ P, thick, color: [color.r, color.g, color.b], density, soft, tail, hairW, seed: seed | 0, W, H, data: t.ctx.data });
    commitRegion(S, t, r.rect, r.out); t.finish(r.rect);
    return `brow on L${t.l.id}: ${r.hairs} hairs over ${Math.round(r.length)}px, ${Math.round(thick)}px thick`;
  };

  const contourCmd = (S) => {
    const { doc, a } = S, W = doc.width, H = doc.height;
    const top = a.num('top', NaN, -1e5, 1e5), chin = a.num('chin', NaN, -1e5, 1e5);
    if (!Number.isFinite(top) || !Number.isFinite(chin) || chin - top < 20) fail('contour: give top= (crown y) and chin= (chin y) exactly as for `face` (+ cx= w= style= yaw= tilt=), then [dir=35 strength=1 side=0.3 parts=shade,light layer=<face layer> clip=1 name=Contour]');
    const style = a.str('style', 'realistic'); if (!STYLES[style]) fail(`contour: style=${Object.keys(STYLES).join('|')}`);
    const cx = a.num('cx', W / 2, -1e5, 1e5), w = a.num('w', 0, 0, 1e5), yaw = a.num('yaw', 0, -45, 45), tilt = a.num('tilt', 0, -45, 45);
    const lightDeg = a.num('dir', 35, -360, 360), strength = a.num('strength', 1, 0, 2.5), side = a.num('side', 0.3, 0, 1);
    const parts = a.str('parts', 'shade,light').split(/[,\s]+/).filter(Boolean), name = a.str('name', 'Contour'), clip = a.bool('clip', true);
    for (const p of parts) if (p !== 'shade' && p !== 'light') fail('contour: parts=shade,light');
    const l = doc.layer(a.str('layer')); if (l.type !== 'pixel') fail(`contour: L${l.id} is a group; pick the pixel layer holding the face skin`);
    if (l.clip) fail(`contour: L${l.id} is a clipped shade/light layer, not the skin; pass layer=<id of the face layer> (the one \`form\` was run on)`);
    a.finish();
    const Lm = layout({ cx, top, chin, w, style, yaw, tilt });
    const xs = Lm.outlinePts.map((p) => p.x), ys = Lm.outlinePts.map((p) => p.y), pad = 4;
    const rect = clipR(Math.min(...xs) - pad, Math.min(...ys) - pad, Math.max(...xs) - Math.min(...xs) + 2 * pad, Math.max(...ys) - Math.min(...ys) + 2 * pad, W, H);
    if (!rect) fail('contour: face is outside the canvas');
    const [rx, ry, rw, rh] = rect, F = contourFields(Lm, { lightDeg, strength, side, rect }), src = doc.pixels(l.id), sel = doc.selection();
    let prev = l; const made = [];
    const mk = (suffix) => { const n = doc.addLayer({ name: `${name} ${suffix}`, blend: 'normal', clip, above: prev.id }); prev = n; made.push(`L${n.id} ${suffix}`); return doc.pixels(n.id); };
    for (const part of parts) {
      const out = mk(part), field = F[part];
      for (let y = 0; y < rh; y++) {
        for (let x = 0; x < rw; x++) {
          let al = field[y * rw + x]; if (al <= 0.004) continue;
          const gi = (ry + y) * W + rx + x, o = gi * 4, sa = src[o + 3] / 255;
          if (sel) al *= sel[gi] / 255;
          if (!clip) al *= sa; else if (sa < 0.02) continue;
          const q = rgb2hsl(src[o], src[o + 1], src[o + 2]);
          // shade turns warm and a little redder (light bleeding through skin); light turns creamy
          // the deeper the shadow the darker and more saturated its colour (so nostrils and the nose-side plane are not just pink)
          const c = part === 'shade' ? hsl2rgb(pullHue(q[0], 8, 0.4), clamp(q[1] * 1.12 + 0.06 + 0.12 * al, 0, 1), clamp(q[2] * (0.7 - 0.34 * al), 0.02, 1)) : hsl2rgb(pullHue(q[0], 40, 0.22), clamp(q[1] * 0.92, 0, 1), clamp(q[2] + (1 - q[2]) * 0.6, 0, 1));
          out[o] = c[0]; out[o + 1] = c[1]; out[o + 2] = c[2]; out[o + 3] = Math.round(clamp(al * (part === 'shade' ? 0.8 : 0.55), 0, 1) * 255);
        }
      }
    }
    return `contour on L${l.id}: ${made.join(', ')} (light from ${lightDeg}deg, ${style} face ${Math.round(Lm.width)}x${Math.round(Lm.height)}px${clip ? ', clipped' : ''})`;
  };

  return { brow: { fn: browCmd }, contour: { fn: contourCmd } };
}
module.exports = { build, realEye, browPixels, browSpine, browHalf, contourFields, stampCapsule };
