'use strict';
// Procedural strands (0.7): hair, fur, grass, fibres - the fine structure that flat shapes + `form` shading lack.
//
//   strands [layer=ID] guides="x,y x,y ..|x,y x,y .." [count= spread= ...]  -> one clipped layer of thin tapered strands
//
// Every strand follows one of the guide curves (Catmull-Rom through the points, so 3-4 points per lock are enough), is
// pushed sideways by a random offset (`spread`, optionally converging at the root and fanning out to the tip), wobbles a
// little (`wave`), starts/ends at random places (`vary`) and tapers. Its colour is read from the visible layer stack it
// lives on (the flat colour + the clipped form/shade layers, so strands follow the shading) and lightened / darkened per
// strand (`var`, `mode`); `sheen=` ellipses add the glossy highlight band that real hair has. Output is clipped to the
// silhouette and is a normal editable layer.
const { clamp, lerp, smoothstep, fail, mulberry32 } = require('./util');
const { rgb2hsl, hsl2rgb } = require('./color');
const { flatten } = require('./render');

const pullHue = (h, target, f) => { const d = ((target - h + 540) % 360) - 180; return h + d * f; };

/** Layer ids of the clip chain that sits directly on `base` (shade/light layers), base excluded. */
function clipChain(doc, base) {
  const out = []; let i = doc.layers.indexOf(base) + 1;
  while (i < doc.layers.length && doc.layers[i].clip && doc.layers[i].parent === base.parent) out.push(doc.layers[i++]);
  return out;
}
/** Topmost layer of base + its clip chain (new clipped layers go above it). */
const stackTop = (doc, base) => { const c = clipChain(doc, base); return c.length ? c[c.length - 1] : doc.subtreeEnd(base); };
/** Ids of layers + their descendants (groups). */
function withKids(doc, ls) { const s = new Set(); for (const l of ls) { s.add(l.id); if (l.type === 'group') for (const d of doc.descendants(l.id)) s.add(d.id); } return s; }

function parsePoints(str, what) {
  return String(str).trim().split(/\s+/).map((t) => {
    const p = t.split(',').map(Number);
    if (p.length < 2 || p.some((v) => !Number.isFinite(v))) fail(`${what}: bad point '${t}' (expected x,y)`);
    return { x: p[0], y: p[1] };
  });
}
/** Dense Catmull-Rom polyline through pts (step ~ `step` px) with cumulative arc length. */
function densify(pts, step) {
  const P = [pts[0], ...pts, pts[pts.length - 1]], out = [];
  for (let i = 1; i < P.length - 2; i++) {
    const p0 = P[i - 1], p1 = P[i], p2 = P[i + 1], p3 = P[i + 2], n = Math.max(1, Math.min(4000, Math.ceil(Math.hypot(p2.x - p1.x, p2.y - p1.y) / step)));
    for (let k = 0; k < n; k++) {
      const t = k / n, t2 = t * t, t3 = t2 * t;
      out.push({ x: 0.5 * (2 * p1.x + (-p0.x + p2.x) * t + (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 + (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3), y: 0.5 * (2 * p1.y + (-p0.y + p2.y) * t + (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 + (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3) });
    }
  }
  out.push({ x: pts[pts.length - 1].x, y: pts[pts.length - 1].y });
  let s = 0;
  for (let i = 0; i < out.length; i++) {
    if (i) s += Math.hypot(out[i].x - out[i - 1].x, out[i].y - out[i - 1].y);
    out[i].s = s;
  }
  for (let i = 0; i < out.length; i++) { // unit normal from a smoothed tangent
    const a = out[Math.max(0, i - 3)], b = out[Math.min(out.length - 1, i + 3)], l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    out[i].nx = -(b.y - a.y) / l; out[i].ny = (b.x - a.x) / l;
  }
  return { pts: out, length: s };
}

function build(hp) {
  const strandsCmd = (S) => {
    const { doc, a } = S, W = doc.width, H = doc.height, N = W * H, l = doc.layer(a.str('layer'));
    if (l.type !== 'pixel') fail(`strands: layer L${l.id} is a group; pick the pixel layer that holds the hair / fur shape`);
    const guides = a.req('guides').split('|').map((g, i) => { const p = parsePoints(g, `strands: guide ${i + 1}`); if (p.length < 2) fail(`strands: guide ${i + 1} needs at least 2 points`); return densify(p, 1.2); });
    const count = Math.round(a.num('count', 120, 1, 6000)), spread = a.num('spread', 14, 0, 400), converge = a.num('converge', 0, 0, 1), fan = a.num('fan', 0, 0, 1);
    const wmin = a.num('wmin', 0.8, 0.2, 20), wmax = a.num('wmax', 2.2, 0.2, 30), taper = a.num('taper', 0.3, 0, 0.5), vary = a.num('vary', 0.35, 0, 1);
    const wave = a.num('wave', 1.5, 0, 60), alpha = a.num('alpha', 0.6, 0.02, 1), vr = a.num('var', 0.12, 0, 0.6), mode = a.str('mode', 'mix'), seed = a.num('seed', 1, 0, 1e6);
    const lhue = a.num('lhue', 48, 0, 360), dhue = a.num('dhue', 255, 0, 360), tint = a.has('color') ? a.color('color') : null;
    const sheenS = a.str('sheen'), sheenAmt = a.num('sheenamt', 0.85, 0, 1), sheenCol = a.has('sheencolor') ? a.color('sheencolor') : null;
    const name = a.str('name', 'Strands'), clip = a.bool('clip', true), blend = a.str('blend', 'normal'), opacity = a.num('opacity', 1, 0, 1);
    if (!['mix', 'light', 'dark'].includes(mode)) fail('strands: mode=mix|light|dark');
    if (wmax < wmin) fail('strands: wmax must be >= wmin');
    const sheen = sheenS ? sheenS.split('|').map((e, i) => { const v = e.trim().split(/[,\s]+/).map(Number); if (v.length !== 4 || v.some((x) => !Number.isFinite(x) || x === 0 && false)) fail(`strands: sheen ellipse ${i + 1} must be cx,cy,rx,ry`); if (v[2] <= 0 || v[3] <= 0) fail('strands: sheen radii must be > 0'); return v; }) : [];
    a.finish();

    // colour reference: the base layer + the clipped shade/light layers on it
    const chain = clipChain(doc, l), ids = new Set([l.id, ...chain.map((c) => c.id)]);
    const ref = flatten(doc, [0, 0, W, H], { only: ids, noMasks: false }).data;
    let ar = 0, ag = 0, ab = 0, an = 0;
    for (let i = 0; i < N; i += 7) if (ref[i * 4 + 3] > 200) { ar += ref[i * 4]; ag += ref[i * 4 + 1]; ab += ref[i * 4 + 2]; an++; }
    if (!an && !tint) fail(`strands: layer L${l.id} is empty - paint the hair / fur shape first`);
    const avg = an ? [ar / an, ag / an, ab / an] : [tint.r, tint.g, tint.b];

    const out = doc.addLayer({ name, blend, opacity, clip, above: stackTop(doc, l).id }), buf = doc.pixels(out.id), sel = doc.selection();
    const total = guides.reduce((s, g) => s + g.length, 0) || 1, rnd = mulberry32(seed), cov = new Float32Array(N), cr = new Float32Array(N), cg = new Float32Array(N), cb = new Float32Array(N), touched = [];
    let made = 0;
    for (let n = 0; n < count; n++) {
      // pick a guide (weighted by length), a sub-range of it and a lateral offset
      let pick = rnd() * total, g = guides[0];
      for (const q of guides) { if (pick < q.length) { g = q; break; } pick -= q.length; }
      if (g.length < 2) continue;
      const t0 = rnd() * vary * 0.5, t1 = 1 - rnd() * vary * 0.5, side = rnd() * 2 - 1, wv = wave * (0.4 + rnd()), ph = rnd() * 6.283, fq = 6.283 / (50 + rnd() * 90);
      const tone = mode === 'light' ? rnd() : mode === 'dark' ? -rnd() : rnd() * 2 - 1, w0 = lerp(wmin, wmax, rnd()), a0 = clamp(alpha * (0.65 + rnd() * 0.7), 0.02, 1);
      const sP = g.pts, i0 = Math.max(0, Math.floor(t0 * (sP.length - 1))), i1 = Math.min(sP.length - 1, Math.ceil(t1 * (sP.length - 1)));
      if (i1 - i0 < 2) continue;
      let lr = avg[0], lg = avg[1], lb = avg[2];
      for (let i = i0; i <= i1; i++) {
        const p = sP[i], u = (i - i0) / (i1 - i0), gt = i / (sP.length - 1);
        const k = side * spread * (1 - converge * (1 - gt)) * (1 + fan * gt) + wv * Math.sin(p.s * fq + ph);
        const x = p.x + p.nx * k, y = p.y + p.ny * k;
        if (x < -4 || y < -4 || x > W + 4 || y > H + 4) continue;
        const prof = smoothstep(0, taper, u) * smoothstep(0, taper, 1 - u), r = Math.max(0.25, (w0 * (0.25 + 0.75 * prof)) / 2);
        const xi = clamp(Math.floor(x), 0, W - 1), yi = clamp(Math.floor(y), 0, H - 1), si = (yi * W + xi) * 4;
        if (ref[si + 3] > 40) { lr = ref[si]; lg = ref[si + 1]; lb = ref[si + 2]; }
        const q = tint ? rgb2hsl(tint.r, tint.g, tint.b) : rgb2hsl(lr, lg, lb);
        const at = Math.abs(tone), lum = tone >= 0 ? q[2] + (1 - q[2]) * vr * 1.6 * at : q[2] * (1 - vr * 1.7 * at);
        let c = hsl2rgb(pullHue(q[0], tone >= 0 ? lhue : dhue, 0.14 * at), clamp(q[1] * (tone >= 0 ? 1 : 1 + 0.25 * at), 0, 1), clamp(lum, 0.02, 0.98)), al = a0 * (0.35 + 0.65 * Math.min(1, prof * 2));
        if (sheen.length) {
          let sh = 0;
          for (const e of sheen) sh = Math.max(sh, 1 - smoothstep(0.3, 1, Math.hypot((x - e[0]) / e[2], (y - e[1]) / e[3])));
          if (sh > 0.01) {
            const sc = sheenCol ? [sheenCol.r, sheenCol.g, sheenCol.b] : hsl2rgb(q[0], clamp(q[1] * 0.75, 0, 1), clamp(q[2] + 0.34, 0, 0.97));
            const m = sh * sheenAmt; c = c.map((v, j) => lerp(v, sc[j], m)); al = lerp(al, Math.max(al, 0.9), m);
          }
        }
        const rr = Math.ceil(r + 1), xs = Math.floor(x - rr), ys = Math.floor(y - rr);
        for (let py = Math.max(0, ys); py <= Math.min(H - 1, ys + 2 * rr + 1); py++) for (let px = Math.max(0, xs); px <= Math.min(W - 1, xs + 2 * rr + 1); px++) {
          const cv = clamp(r + 0.5 - Math.hypot(px + 0.5 - x, py + 0.5 - y), 0, 1) * al, j = py * W + px;
          if (cv > cov[j]) { if (cov[j] === 0) touched.push(j); cov[j] = cv; cr[j] = c[0]; cg[j] = c[1]; cb[j] = c[2]; }
        }
      }
      for (const j of touched) { // composite this strand once (so overlapping dabs of ONE strand never build up)
        let al2 = cov[j]; cov[j] = 0;
        if (sel) al2 *= sel[j] / 255;
        const o = j * 4, oa = buf[o + 3] / 255, na = al2 + oa * (1 - al2);
        if (na <= 0.002) continue;
        buf[o] = Math.round((cr[j] * al2 + buf[o] * oa * (1 - al2)) / na); buf[o + 1] = Math.round((cg[j] * al2 + buf[o + 1] * oa * (1 - al2)) / na); buf[o + 2] = Math.round((cb[j] * al2 + buf[o + 2] * oa * (1 - al2)) / na); buf[o + 3] = Math.round(na * 255);
      }
      touched.length = 0; made++;
    }
    if (!clip) for (let i = 0; i < N; i++) if (ref[i * 4 + 3] < 255) buf[i * 4 + 3] = Math.round((buf[i * 4 + 3] * ref[i * 4 + 3]) / 255);
    return `strands on L${l.id}: ${made} strands -> L${out.id} "${name}" (${guides.length} guide${guides.length > 1 ? 's' : ''}, spread ${spread}px${sheen.length ? `, ${sheen.length} sheen` : ''}${clip ? ', clipped' : ''})`;
  };
  return { strands: { fn: strandsCmd } };
}
module.exports = { build, densify, clipChain, stackTop, withKids, parsePoints };
