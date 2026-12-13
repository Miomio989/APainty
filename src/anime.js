'use strict';
// Anime / Pixiv illustration toolkit: the shortcuts that illustrators on Pixiv chain by hand in CSP / SAI / Photoshop.
//   animesetup  - the standard non-destructive layer stack (sketch, line art, flats, clipped shade/light, glow, grade)
//   celshade    - cel shadows by the "offset silhouette" trick (shape minus the same shape moved towards the light),
//                 1-4 tones, tint (multiply) or colour-shifted (hue/sat/value moved towards cool) shadow colours
//   rimlight    - the same trick from behind: thin rim / backlight edge on the lit side
//   lineart     - tint | colorize (line colour taken from the fills under it, darker + more saturated = "coloured line art")
//                 | weight (thicken / thin the line without redrawing)
//   eye         - procedural anime eye: layered iris gradient, limbal ring, pupil, lid shadow, highlights, lash flick
const { clamp, lerp, smoothstep, fail, fbm } = require('./util');
const { rgb2hsl, hsl2rgb } = require('./color');
const { flatten } = require('./render');
const R = () => require('./raster');
const E = () => require('./engine');

const hexToRgb = (c) => [c.r, c.g, c.b];
function bilin(A, w, h, x, y) {
  x -= 0.5; y -= 0.5;
  const x0 = Math.floor(x), y0 = Math.floor(y), tx = x - x0, ty = y - y0;
  const g = (i, j) => (i < 0 || j < 0 || i >= w || j >= h ? 0 : A[j * w + i]);
  return (g(x0, y0) * (1 - tx) + g(x0 + 1, y0) * tx) * (1 - ty) + (g(x0, y0 + 1) * (1 - tx) + g(x0 + 1, y0 + 1) * tx) * ty;
}
/** Region of `A` not covered by A moved by s (+ = towards the light): the shadow strip on the far side. */
function offsetMask(A, w, h, o) {
  const m = new Float32Array(w * h), sx = o.lx * o.dist * o.sign, sy = o.ly * o.dist * o.sign;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const a = A[y * w + x];
    if (a <= 0.002) continue;
    let ox = x + 0.5 - sx, oy = y + 0.5 - sy;
    if (o.wobble > 0) { ox += (fbm(x / o.ws, y / o.ws, o.seed, 3) - 0.5) * 2 * o.wobble; oy += (fbm(x / o.ws + 31, y / o.ws + 17, o.seed + 1, 3) - 0.5) * 2 * o.wobble; }
    m[y * w + x] = a * (1 - bilin(A, w, h, ox, oy));
  }
  if (o.soft > 0) { const b = E().boxBlur(m, w, h, Math.max(1, Math.round(o.soft)), 2); for (let i = 0; i < b.length; i++) b[i] = Math.min(b[i], A[i]); return b; }
  return m;
}
function overPx(out, o, r, g, b, a) { // normal "over" into a non-premultiplied RGBA buffer
  if (a <= 0.002) return;
  const da = out[o + 3] / 255, fa = a + da * (1 - a);
  out[o] = (r * a + out[o] * da * (1 - a)) / fa; out[o + 1] = (g * a + out[o + 1] * da * (1 - a)) / fa; out[o + 2] = (b * a + out[o + 2] * da * (1 - a)) / fa; out[o + 3] = fa * 255;
}
const pullHue = (h, target, f) => { let d = ((target - h + 540) % 360) - 180; return h + d * f; };

function build(hp) {
  const { target, commitRegion, parseLayerList } = hp;

  // ------------------------------------------------------------------------------------------------ celshade / rimlight
  const shadeCmd = (kind) => (S) => {
    const { doc, a } = S, rim = kind === 'rim', W = doc.width, H = doc.height, l = doc.layer(a.str('layer'));
    if (l.type !== 'pixel') fail(`${a.name}: layer L${l.id} is a group; pick the pixel layer holding the shape (flat colour)`);
    const diag = Math.max(W, H);
    const dir = a.num('dir', rim ? 45 : 135, -360, 360), dist = a.num('dist', rim ? diag * 0.006 : diag * 0.025, 0.5, 600);
    const steps = Math.round(a.num('steps', rim ? 1 : 2, 1, 4)), soft = a.num('soft', 0, 0, 80), wobble = a.num('wobble', 0, 0, 120), ws = a.num('wscale', 40, 4, 600);
    const mode = a.str('mode', 'tint'), col = a.color('color', rim ? '#ffeccf' : '#7a70b0');
    const blend = a.str('blend', mode === 'color' ? 'normal' : rim ? 'screen' : 'multiply'), opacity = a.num('opacity', 1, 0, 1), clip = a.bool('clip', true);
    const shift = a.num('shift', 0.22, 0, 1), toward = a.num('toward', rim ? 45 : 255, 0, 360), satB = a.num('sat', rim ? 0.1 : 0.15, -1, 1), dark = a.num('dark', 0.26, 0, 0.9);
    const seed = a.num('seed', 3, 0, 1e6), name = a.str('name', rim ? 'Rim light' : 'Cel shade');
    if (!['tint', 'color'].includes(mode)) fail(`${a.name}: mode=tint|color`);
    a.finish();
    const src = doc.pixels(l.id), A = new Float32Array(W * H);
    let any = false;
    for (let i = 0; i < W * H; i++) { A[i] = src[i * 4 + 3] / 255; if (A[i] > 0.01) any = true; }
    if (!any) fail(`${a.name}: layer L${l.id} is empty`);
    const az = (dir * Math.PI) / 180, lx = Math.cos(az), ly = -Math.sin(az), sel = doc.selection();
    const n = doc.addLayer({ name, blend, opacity, clip, above: l.id }), out = doc.pixels(n.id);
    for (let t = 1; t <= steps; t++) {
      const m = offsetMask(A, W, H, { lx, ly, dist: dist * (1 - (t - 1) * 0.42), sign: rim ? -1 : 1, wobble, ws, seed: seed + t * 13, soft: soft * (1 - (t - 1) * 0.3) });
      let tint;
      if (mode === 'tint') { tint = hexToRgb(col); for (let k = 1; k < t; k++) tint = rim ? tint.map((v) => lerp(v, 255, 0.45)) : tint.map((v, i) => (v * hexToRgb(col)[i]) / 255); }
      for (let i = 0; i < W * H; i++) {
        let mv = m[i];
        if (mv <= 0.003) continue;
        if (sel) mv *= sel[i] / 255;
        const o = i * 4;
        if (mode === 'tint') overPx(out, o, tint[0], tint[1], tint[2], mv * col.a);
        else {
          const hsl = rgb2hsl(src[o], src[o + 1], src[o + 2]);
          const f = Math.min(1, shift * t), hh = pullHue(hsl[0], toward, f), ss = clamp(hsl[1] * (1 + satB * t) + (rim ? 0 : 0.03 * t), 0, 1);
          const ll = rim ? clamp(hsl[2] + (1 - hsl[2]) * 0.5 * (1 - (t - 1) * 0.2), 0, 1) : clamp(hsl[2] * (1 - dark * t), 0.02, 1);
          const c = hsl2rgb(hh, ss, ll);
          overPx(out, o, c[0], c[1], c[2], mv);
        }
      }
    }
    return `${a.name} -> L${n.id} "${name}" above L${l.id} (${mode}, ${steps} tone${steps > 1 ? 's' : ''}, light from ${dir}deg, offset ${dist.toFixed(1)}px${clip ? ', clipped' : ''}, blend=${blend})`;
  };

  // ------------------------------------------------------------------------------------------------ lineart
  const lineartCmd = (S) => {
    const { doc, a } = S, sub = (a.pos[0] || '').toLowerCase(), W = doc.width, H = doc.height;
    if (!['tint', 'colorize', 'weight'].includes(sub)) fail('lineart tint color=.. [mix=1] | colorize [from=layers] [radius=3 dark=0.5 sat=0.2 hue=0 mix=1] | weight amount=-8..8 (px, + thicker, - thinner)');
    const t = target(S), px = t.ctx.data, out = new Uint8ClampedArray(px), N = W * H;
    let msg;
    if (sub === 'tint') {
      const c = a.color('color', '#3a2530'), mix = a.num('mix', 1, 0, 1); a.finish();
      for (let i = 0; i < N; i++) { const o = i * 4; if (!px[o + 3]) continue; out[o] = lerp(px[o], c.r, mix); out[o + 1] = lerp(px[o + 1], c.g, mix); out[o + 2] = lerp(px[o + 2], c.b, mix); }
      msg = `line colour -> ${a.str('color', '#3a2530')} (mix ${mix})`;
    } else if (sub === 'colorize') {
      const radius = a.num('radius', 3, 0.5, 60), dark = a.num('dark', 0.5, 0, 0.95), satB = a.num('sat', 0.3, -1, 1), hue = a.num('hue', 0, -180, 180), mix = a.num('mix', 1, 0, 1), minL = a.num('minl', 0.05, 0, 0.5);
      const fromS = a.str('from'); a.finish();
      const idx = doc.layers.indexOf(t.l);
      const opaque = (x) => { const d = doc.getRes('L' + x.id); if (!d) return false; for (let i = 3; i < d.data.length; i += 4 * 97) if (d.data[i] < 250) return false; return true; }; // a solid background says nothing about the line's own colour
      const ids = new Set((fromS ? parseLayerList(doc, fromS) : doc.layers.slice(0, idx).filter((x) => x.type === 'pixel' && x.visible && !opaque(x))).map((x) => x.id));
      if (!ids.size) fail('lineart colorize: no layers below to take colour from (from=L1,L2)');
      const comp = flatten(doc, [0, 0, W, H], { only: ids }).data, Rr = R();
      const f = Rr.gaussPremul(Rr.toPremul(comp, W, H), W, H, 4, radius);
      let n = 0;
      for (let i = 0; i < N; i++) {
        const o = i * 4, fa = f[o + 3];
        if (!px[o + 3] || fa < 0.06) continue;
        // darken by multiplying (skin -> warm brown, not neon red), then lift saturation / rotate hue a little
        const k = 1 - dark, hsl = rgb2hsl((f[o] / fa) * k, (f[o + 1] / fa) * k, (f[o + 2] / fa) * k);
        const c = hsl2rgb(hsl[0] + hue, clamp(hsl[1] * (1 + satB) + 0.03, 0, 1), Math.max(minL, hsl[2]));
        out[o] = lerp(px[o], c[0], mix); out[o + 1] = lerp(px[o + 1], c[1], mix); out[o + 2] = lerp(px[o + 2], c[2], mix); n++;
      }
      msg = `line colours taken from ${ids.size} layer(s) under it (${n} px recoloured, ${Math.round(dark * 100)}% darker)`;
    } else {
      const amt = a.num('amount', 1, -8, 8); a.finish();
      const r = Math.abs(amt), ri = Math.ceil(r);
      if (!ri) fail('lineart weight amount= must not be 0');
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const i = y * W + x, o = i * 4, a0 = px[o + 3] / 255;
        if (amt > 0) {
          let best = a0, bo = -1;
          for (let dy = -ri; dy <= ri; dy++) { const yy = y + dy; if (yy < 0 || yy >= H) continue; for (let dx = -ri; dx <= ri; dx++) { const xx = x + dx; if (xx < 0 || xx >= W) continue; const wgt = clamp(r + 0.5 - Math.hypot(dx, dy), 0, 1); if (wgt <= 0) continue; const j = yy * W + xx, v = (px[j * 4 + 3] / 255) * wgt; if (v > best) { best = v; bo = j * 4; } } }
          if (bo >= 0) { out[o] = px[bo]; out[o + 1] = px[bo + 1]; out[o + 2] = px[bo + 2]; out[o + 3] = best * 255; }
        } else if (a0 > 0) {
          let v = a0;
          for (let dy = -ri; dy <= ri; dy++) { const yy = y + dy; for (let dx = -ri; dx <= ri; dx++) { const xx = x + dx, wgt = clamp(r + 0.5 - Math.hypot(dx, dy), 0, 1); if (wgt <= 0) continue; const an = yy < 0 || yy >= H || xx < 0 || xx >= W ? 0 : px[(yy * W + xx) * 4 + 3] / 255; v = Math.min(v, lerp(1, an, wgt)); } }
          out[o + 3] = v * 255;
        }
      }
      msg = `line weight ${amt > 0 ? '+' : ''}${amt}px`;
    }
    commitRegion(S, t, [0, 0, W, H], out); t.finish([0, 0, W, H]);
    return `lineart ${sub} L${t.l.id}: ${msg}`;
  };

  // ------------------------------------------------------------------------------------------------ eye
  const eyeCmd = (S) => {
    const { doc, a } = S, W = doc.width, H = doc.height;
    const pos = String(a.pos[0] || a.str('at', '')).split(',').map(Number);
    if (pos.length < 2 || pos.some((v) => !Number.isFinite(v))) fail('eye x,y w=<eye width px> [color=#3d8fd6 side=l|r tilt=8 open=1 look=0,0 lash=#2a1a2c lw=1 hi=1 pupil=1]');
    const [cx, cy] = pos, w = a.num('w', Math.max(20, W * 0.06), 6, 2000), s = w / 2;
    const base = hexToRgb(a.color('color', '#3d8fd6')), lash = hexToRgb(a.color('lash', '#2a1a2c'));
    const style = a.str('style', 'anime').toLowerCase();
    if (style !== 'anime' && style !== 'real') fail('eye: style=anime|real');
    const side = a.str('side', 'l').toLowerCase(), tilt = a.num('tilt', style === 'real' ? 4 : 8, -45, 45), open = a.num('open', 1, 0.25, 1.5), lw = a.num('lw', 1, 0.2, 3);
    const look = a.list('look', 2) || [0, 0], hi = a.bool('hi', true), pupilK = a.num('pupil', 1, 0.3, 2), iris = a.num('iris', 1, 0.5, 1.3);
    const skin = hexToRgb(a.color('skin', '#e8b79e')), lightDeg = a.num('light', 35, -360, 360), lashLen = a.num('lashlen', 1, 0.3, 2.5), seed = a.num('seed', 5, 0, 1e6);
    const t = target(S); a.finish();
    if (style === 'real') { // photographic eye (portrait.js): fibres, limbal ring, caruncle, lid crease, individual lashes
      const r = require('./portrait').realEye({ cx, cy, s, mirror: side.startsWith('r'), tilt, open, look, base, lash, lw, hi, pupilK, irisK: iris, skin, lightDeg, lashLen, seed: seed | 0, W, H, data: t.ctx.data });
      commitRegion(S, t, r.rect, r.out); t.finish(r.rect);
      return `eye (real) at ${Math.round(cx)},${Math.round(cy)} w=${Math.round(w)} side=${side.startsWith('r') ? 'r' : 'l'} tilt=${tilt} on L${t.l.id}`;
    }
    const mirror = side.startsWith('r'), th = (tilt * Math.PI) / 180, ct = Math.cos(th), st = Math.sin(th), pxl = 1 / s;
    const hU = 0.78 * open, hL = 0.2 * Math.min(1, open + 0.2);
    const upper = (u) => { const tt = (u - 0.2) / (u < 0.2 ? 1.2 : 0.8); return -hU * Math.pow(Math.max(0, 1 - tt * tt), 0.85); };
    const lower = (u) => hL * Math.pow(Math.max(0, 1 - u * u), 1.0);
    // capsule chains (u, v, radius) for lash line, flick, lower lash and eyelid crease
    const up = [];
    for (let i = 0; i <= 44; i++) { const u = 1 - (2 * i) / 44, r = lw * (0.02 + 0.075 * smoothstep(0.55, -0.9, u)) * (0.3 + 0.7 * smoothstep(1.0, 0.45, u)); up.push([u, upper(u) - r * 0.6, r]); }
    const y0 = upper(-1) - 0.03;
    up.push([-1.0, y0, 0.085 * lw], [-1.18, y0 - 0.09, 0.06 * lw], [-1.4, y0 - 0.2, 0.03 * lw], [-1.62, y0 - 0.31, 0.004 * lw]);
    const lo = [], crease = [];
    for (let i = 0; i <= 20; i++) { const u = -0.8 + (1.6 * i) / 20; lo.push([u, lower(u) + 0.01, 0.01 + 0.014 * (1 - u * u)]); }
    for (let i = 0; i <= 20; i++) { const u = -0.65 + (1.5 * i) / 20; crease.push([u, upper(u) - 0.15 - 0.06 * (1 - u * u), 0.011]); }
    const chain = (pts, u, v) => {
      let best = 0;
      for (let i = 0; i < pts.length - 1; i++) {
        const p = pts[i], q = pts[i + 1], ex = q[0] - p[0], ey = q[1] - p[1], len2 = ex * ex + ey * ey || 1e-9;
        const tt = clamp(((u - p[0]) * ex + (v - p[1]) * ey) / len2, 0, 1), r = p[2] + (q[2] - p[2]) * tt, d = Math.hypot(u - (p[0] + ex * tt), v - (p[1] + ey * tt));
        const c = clamp((r - d) / pxl + 0.5, 0, 1); if (c > best) best = c;
      }
      return best;
    };
    const rect = [Math.floor(cx - s * 1.95), Math.floor(cy - s * 1.6), Math.ceil(s * 3.9), Math.ceil(s * 3.2)];
    const cr = [Math.max(0, rect[0]), Math.max(0, rect[1])];
    const rx1 = Math.min(W, rect[0] + rect[2]), ry1 = Math.min(H, rect[1] + rect[3]);
    if (rx1 <= cr[0] || ry1 <= cr[1]) fail('eye: outside the canvas');
    const rw = rx1 - cr[0], rh = ry1 - cr[1], out = new Uint8ClampedArray(rw * rh * 4), dc = t.ctx.data;
    for (let y = 0; y < rh; y++) out.set(dc.subarray(((cr[1] + y) * W + cr[0]) * 4, ((cr[1] + y) * W + cr[0] + rw) * 4), y * rw * 4);
    const icx = clamp(look[0], -1, 1) * 0.3, icy = 0.02 + clamp(look[1], -1, 1) * 0.18, rxI = 0.56 * iris, ryI = 0.7 * iris;
    const lighten = base.map((v) => lerp(v, 255, 0.5));
    for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) {
      let dx = cr[0] + x + 0.5 - cx; const dy = cr[1] + y + 0.5 - cy;
      if (mirror) dx = -dx;
      const u = (dx * ct + dy * st) / s, v = (-dx * st + dy * ct) / s;
      let pr = 0, pg = 0, pb = 0, pa = 0;
      const over = (c, al) => { if (al <= 0.002) return; pr = c[0] * al + pr * (1 - al); pg = c[1] * al + pg * (1 - al); pb = c[2] * al + pb * (1 - al); pa = al + pa * (1 - al); };
      if (Math.abs(u) < 1.02) {
        const yU = upper(u), yL = lower(u);
        const open_ = clamp((v - yU) / pxl * 0.8 + 0.5, 0, 1) * clamp((yL - v) / pxl * 0.8 + 0.5, 0, 1) * clamp((1 - Math.abs(u)) / pxl * 0.6 + 0.2, 0, 1);
        if (open_ > 0.002) {
          const depth = v - yU, shade = 1 - smoothstep(0, 0.42, depth), corner = smoothstep(0.55, 1, Math.abs(u));
          let sc = [lerp(250, 196, shade * 0.9), lerp(245, 184, shade * 0.9), lerp(248, 212, shade * 0.9)];
          sc = [lerp(sc[0], 232, corner * 0.5), lerp(sc[1], 196, corner * 0.5), lerp(sc[2], 204, corner * 0.5)];
          over(sc, open_);
          const du = (u - icx) / rxI, dv = (v - icy) / ryI, di = Math.sqrt(du * du + dv * dv), covI = clamp((1 - di) * rxI / pxl + 0.5, 0, 1) * open_;
          if (covI > 0.002) {
            const ty = clamp(dv * 0.5 + 0.5, 0, 1);
            const top = base.map((c) => c * 0.26), mid = base.map((c) => c * 0.78), bot = base.map((c, i) => lerp(c, [255, 255, 226][i], 0.5));
            let c = ty < 0.45 ? top.map((q, i) => lerp(q, mid[i], ty / 0.45)) : ty < 0.75 ? mid.map((q, i) => lerp(q, base[i], (ty - 0.45) / 0.3)) : base.map((q, i) => lerp(q, bot[i], (ty - 0.75) / 0.25));
            const limb = 1 - 0.6 * smoothstep(0.72, 1, di), ang = Math.atan2(dv, du), fib = 0.5 + 0.5 * Math.sin(ang * 22 + 3 * di), ring = smoothstep(0.3, 0.55, di) * (1 - smoothstep(0.82, 1, di));
            const gl = smoothstep(0.35, 0.92, di) * smoothstep(0.1, 0.9, dv), lid = 1 - smoothstep(0, 0.4, depth);
            c = c.map((q, i) => { let r = q * limb * (1 + 0.16 * (fib - 0.5) * ring); r = lerp(r, lighten[i], 0.55 * gl); return r * (1 - 0.5 * lid); });
            over(c, covI);
            if (pupilK > 0) {
              const pw = 0.19 * pupilK, ph = 0.27 * pupilK, dp = Math.sqrt(((u - icx) / pw) ** 2 + ((v - icy - 0.02) / ph) ** 2);
              over(base.map((q) => q * 0.07 + 8), clamp((1 - dp) * pw / pxl + 0.5, 0, 1) * open_);
            }
            if (hi) {
              const hl = (hx, hy, rxh, ryh, al) => { const dh = Math.sqrt(((u - hx) / rxh) ** 2 + ((v - hy) / ryh) ** 2); over([255, 255, 255], clamp((1 - dh) * rxh / pxl + 0.5, 0, 1) * al * open_); };
              hl(icx - 0.22, icy - 0.3, 0.16, 0.19, 0.97); hl(icx + 0.2, icy + 0.33, 0.07, 0.07, 0.85); hl(icx + 0.31, icy + 0.17, 0.035, 0.035, 0.7);
            }
          }
          // tear-duct tint at the inner corner
          const dd = Math.sqrt(((u - 0.9) / 0.14) ** 2 + ((v - 0.04) / 0.1) ** 2); over([232, 140, 150], clamp(1 - dd, 0, 1) * 0.4 * open_);
        }
      }
      if (u > -1.7 && u < 1.1) {
        over(lash.map((q) => lerp(q, 120, 0.15)), chain(crease, u, v) * 0.45);
        over(lash.map((q) => lerp(q, 150, 0.3)), chain(lo, u, v) * 0.6);
        over(lash, chain(up, u, v));
      }
      if (pa > 0.002) overPx(out, (y * rw + x) * 4, pr / pa, pg / pa, pb / pa, pa);
    }
    commitRegion(S, t, [cr[0], cr[1], rw, rh], out); t.finish([cr[0], cr[1], rw, rh]);
    return `eye at ${Math.round(cx)},${Math.round(cy)} w=${Math.round(w)} side=${mirror ? 'r' : 'l'} tilt=${tilt} on L${t.l.id}`;
  };

  // ------------------------------------------------------------------------------------------------ animesetup
  const setupCmd = (S) => {
    const { doc, a } = S, sk = a.str('sketch', '#4f6bd6'); a.finish();
    const emptyLayer = (l) => { const d = doc.getRes('L' + l.id); return !d || d.data.every((v, i) => i % 4 !== 3 || v === 0); };
    const px = doc.layers.filter((l) => l.type === 'pixel');
    let base = px[px.length - 1] && px.length === 2 && /^Layer 1$/.test(px[1].name) && emptyLayer(px[1]) ? px[1] : null;
    if (base) base.name = 'Flats'; else { doc.activeId = doc.layers[0].id; base = doc.addLayer({ name: 'Flats' }); }
    const add = (name, o) => doc.addLayer(Object.assign({ name, above: doc.activeId }, o));
    add('Shade', { blend: 'multiply', clip: true }); add('Shade 2', { blend: 'multiply', clip: true, opacity: 0.85 });
    add('Light', { blend: 'screen', clip: true, opacity: 0.8 }); add('Lineart', {}); add('Glow', { blend: 'linear-dodge', opacity: 0.7 });
    add('Grade', { blend: 'overlay', opacity: 0.5 }); const sketch = add('Sketch', { opacity: 0.45 });
    doc.activeId = sketch.id;
    doc.tool.brush = 'maru'; doc.tool.color = sk; doc.tool.overrides = {};
    return `anime stack ready (bottom->top): Background, Flats, [clipped] Shade, Shade 2, Light, Lineart, Glow (linear-dodge), Grade (overlay), Sketch (active, ${sk}, 45%). brush=maru. Next: sketch -> hide Sketch -> Lineart (brush gpen, p=nuki) -> fill Flats under the line (reference layer) -> celshade/rimlight -> eye -> lineart colorize -> Glow/Grade`;
  };

  return { celshade: { fn: shadeCmd('shade') }, rimlight: { fn: shadeCmd('rim') }, lineart: { fn: lineartCmd }, eye: { fn: eyeCmd }, animesetup: { fn: setupCmd } };
}

module.exports = { build };
