'use strict';
// `face` (0.8): a proportion tool for heads. Painting faces by eye is where agents fail most (eyes too high, jaw too wide,
// nose too long); this command takes the head box (crown + chin + centre) and a style and returns every landmark in canvas
// pixels - outline path (ready for `shape d=`), eye corners, brows, nose, mouth, jaw, ears, hairline - and can draw a
// construction overlay layer so the plan can be checked with `view` before any paint goes on.
//
//   face top=296 chin=704 [cx=565] [w=..] [style=kpop|realistic|anime|chibi] [guide=1] [yaw=0] [tilt=0]
const { clamp, fail } = require('./util');

// outline = right half (u: 0 = centre line .. 1 = half-width at the cheekbones, v: 0 = crown .. 1 = chin)
const STYLES = {
  realistic: { wh: 0.74, out: [[0, 0], [0.55, 0.02], [0.88, 0.14], [0.99, 0.32], [1, 0.5], [0.94, 0.65], [0.82, 0.78], [0.58, 0.91], [0.27, 0.985], [0, 1]],
    eyeV: 0.5, eyeW: 0.21, gap: 0.22, open: 0.36, slant: 3, browV: 0.41, browW: 0.25, noseV: 0.7, noseW: 0.22, mouthV: 0.8, mouthW: 0.3, lipH: 0.06, hairV: 0.13 },
  kpop: { wh: 0.64, out: [[0, 0], [0.55, 0.02], [0.86, 0.13], [0.975, 0.31], [1, 0.48], [0.93, 0.63], [0.78, 0.77], [0.52, 0.9], [0.19, 0.985], [0, 1]],
    eyeV: 0.51, eyeW: 0.235, gap: 0.235, open: 0.46, slant: 5, browV: 0.415, browW: 0.26, noseV: 0.675, noseW: 0.16, mouthV: 0.795, mouthW: 0.25, lipH: 0.068, hairV: 0.12 },
  anime: { wh: 0.78, out: [[0, 0], [0.55, 0.03], [0.9, 0.18], [0.99, 0.4], [0.94, 0.58], [0.8, 0.74], [0.55, 0.89], [0.24, 0.985], [0, 1]],
    eyeV: 0.56, eyeW: 0.3, gap: 0.2, open: 0.74, slant: 3, browV: 0.44, browW: 0.26, noseV: 0.72, noseW: 0.04, mouthV: 0.84, mouthW: 0.14, lipH: 0.04, hairV: 0.15 },
  chibi: { wh: 0.92, out: [[0, 0], [0.6, 0.02], [0.92, 0.16], [1, 0.4], [0.97, 0.6], [0.85, 0.78], [0.6, 0.92], [0.28, 0.99], [0, 1]],
    eyeV: 0.6, eyeW: 0.33, gap: 0.2, open: 0.85, slant: 0, browV: 0.47, browW: 0.26, noseV: 0.76, noseW: 0.04, mouthV: 0.87, mouthW: 0.12, lipH: 0.04, hairV: 0.16 },
};

/** closed Catmull-Rom through pts -> SVG cubic path */
function smoothPath(P) {
  const n = P.length, f = (v) => Math.round(v * 10) / 10; let d = `M ${f(P[0].x)} ${f(P[0].y)}`;
  for (let i = 0; i < n; i++) {
    const p0 = P[(i - 1 + n) % n], p1 = P[i], p2 = P[(i + 1) % n], p3 = P[(i + 2) % n];
    d += ` C ${f(p1.x + (p2.x - p0.x) / 6)} ${f(p1.y + (p2.y - p0.y) / 6)} ${f(p2.x - (p3.x - p1.x) / 6)} ${f(p2.y - (p3.y - p1.y) / 6)} ${f(p2.x)} ${f(p2.y)}`;
  }
  return d + ' Z';
}

/** Landmarks for a head box. Pure function (tested). */
function layout({ cx, top, chin, w, style, yaw = 0, tilt = 0 }) {
  const S = STYLES[style], h = chin - top, W = w || h * S.wh, hw = W / 2, rad = (tilt * Math.PI) / 180;
  const yawK = clamp(yaw, -45, 45) / 45; // feature shift towards the turned side (cheap 3/4 view)
  const rot = (x, y) => { const dx = x - cx, dy = y - (top + h / 2); return { x: cx + dx * Math.cos(rad) - dy * Math.sin(rad), y: top + h / 2 + dx * Math.sin(rad) + dy * Math.cos(rad) }; };
  const P = (u, v, k = 1) => rot(cx + u * hw * (1 - 0.0 * Math.abs(yawK)) + yawK * hw * 0.34 * k, top + v * h);
  const right = S.out.map(([u, v]) => ({ u, v })), pts = [];
  for (const q of right) pts.push(P(q.u, q.v, q.v < 0.05 ? 0 : q.v > 0.97 ? 0.6 : 0.2));
  for (let i = right.length - 2; i >= 1; i--) pts.push(P(-right[i].u * (1 - 0.18 * Math.abs(yawK) * (yawK > 0 ? 1 : 1)), right[i].v, 0.2));
  const L = {}, ew = S.eyeW * W, gapW = S.gap * W, ey = S.eyeV;
  for (const side of [-1, 1]) {
    const key = side < 0 ? 'L' : 'R', sl = (S.slant * Math.PI) / 180, k = 0.9 + 0.1 * side * yawK;
    const inner = P(side * gapW / hw / 2, ey), outer = P(side * (gapW / 2 + ew * k) / hw, ey - (Math.sin(sl) * ew) / h);
    const mid = rot((inner.x + outer.x) / 2, (inner.y + outer.y) / 2);
    L['eye' + key] = { inner, outer, centre: mid, w: ew * k, h: ew * k * S.open };
    const bi = P(side * gapW / hw / 2 * 0.96, S.browV + 0.012), bp = P(side * (gapW / 2 + ew * 0.62) / hw, S.browV - 0.006), bo = P(side * (gapW / 2 + ew * 1.0 * k) / hw, S.browV + 0.01 + Math.sin(sl) * 0.01);
    L['brow' + key] = { inner: bi, peak: bp, outer: bo };
    L['ear' + key] = { x: P(side * 1.0, 0.5).x + side * hw * 0.04, top: top + h * (S.eyeV - 0.02), bottom: top + h * (S.noseV + 0.02) };
    L['jaw' + key] = P(side * S.out[Math.max(0, S.out.length - 4)][0], S.out[Math.max(0, S.out.length - 4)][1]);
    L['nostril' + key] = P(side * S.noseW / 2 * (W / hw) * 0.5 * 2, S.noseV, 0.9);
    L['mouthCorner' + key] = P(side * (S.mouthW * W) / 2 / hw, S.mouthV + 0.004, 0.9);
  }
  L.noseTip = P(0, S.noseV - 0.022, 1.1); L.noseBase = P(0, S.noseV, 1); L.noseBridge = P(0, S.eyeV, 0.9);
  L.mouth = P(0, S.mouthV, 0.9); L.upperLip = P(0, S.mouthV - S.lipH * 0.55, 0.9); L.lowerLip = P(0, S.mouthV + S.lipH * 0.95, 0.9);
  L.chin = P(0, 1, 0.6); L.crown = P(0, 0, 0); L.hairline = P(0, S.hairV, 0.6);
  // neck + shoulder slope (0.8.1): a column that starts under the jaw, narrows slightly, then flares into the trapezius and shoulders.
  // Painted BEHIND the face layer, so the top of the path may reach up under the jaw / ears.
  const nk = [[-0.43, 0.62], [-0.4, 1.08], [-0.54, 1.22], [-1.45, 1.33], [-1.95, 1.5], [1.95, 1.5], [1.45, 1.33], [0.54, 1.22], [0.4, 1.08], [0.43, 0.62]];
  L.neck = smoothPath(nk.map(([u, v]) => P(u, v, 0.3)));
  L.neckBase = P(0, 1.22, 0.3); L.shoulderY = top + 1.33 * h;
  L.outline = smoothPath(pts); L.width = W; L.height = h; L.outlinePts = pts; L.style = S;
  return L;
}

function build() {
  const faceCmd = (S) => {
    const { doc, a } = S, top = a.num('top', NaN, -1e5, 1e5), chin = a.num('chin', NaN, -1e5, 1e5);
    if (!Number.isFinite(top) || !Number.isFinite(chin) || chin - top < 20) fail('face: give top= (crown y) and chin= (chin y), at least 20px apart; optional cx= w= style=kpop|realistic|anime|chibi yaw= tilt= guide=1');
    const style = a.str('style', 'realistic'); if (!STYLES[style]) fail(`face: style=${Object.keys(STYLES).join('|')}`);
    const cx = a.num('cx', doc.width / 2, -1e5, 1e5), w = a.num('w', 0, 0, 1e5), yaw = a.num('yaw', 0, -45, 45), tilt = a.num('tilt', 0, -45, 45);
    const guide = a.bool('guide', false), name = a.str('name', 'Face guide'), color = a.has('color') ? a.color('color') : { r: 255, g: 40, b: 120 };
    a.finish();
    const L = layout({ cx, top, chin, w, style, yaw, tilt }), f = (p) => `${Math.round(p.x)},${Math.round(p.y)}`, lines = [];
    lines.push(`face ${style}: head ${Math.round(L.width)}x${Math.round(L.height)}px, centre x=${Math.round(cx)}, crown y=${Math.round(top)}, chin y=${Math.round(chin)}`);
    lines.push(`outline d="${L.outline}"`);
    for (const k of ['L', 'R']) lines.push(`eye${k}: inner ${f(L['eye' + k].inner)} outer ${f(L['eye' + k].outer)} centre ${f(L['eye' + k].centre)} width ${Math.round(L['eye' + k].w)} open ${Math.round(L['eye' + k].h)} | brow: inner ${f(L['brow' + k].inner)} peak ${f(L['brow' + k].peak)} outer ${f(L['brow' + k].outer)}`);
    lines.push(`nose: bridge ${f(L.noseBridge)} tip ${f(L.noseTip)} base ${f(L.noseBase)} nostrils ${f(L.nostrilL)} ${f(L.nostrilR)}`);
    lines.push(`mouth: centre ${f(L.mouth)} corners ${f(L.mouthCornerL)} ${f(L.mouthCornerR)} upper lip ${f(L.upperLip)} lower lip ${f(L.lowerLip)}`);
    lines.push(`jaw: ${f(L.jawL)} ${f(L.jawR)} chin ${f(L.chin)} | hairline ${f(L.hairline)} | ears y ${Math.round(L.earL.top)}..${Math.round(L.earL.bottom)} at x ${Math.round(L.earL.x)} / ${Math.round(L.earR.x)}`);
    lines.push(`neck d="${L.neck}" (paint it behind the face; shoulder line y=${Math.round(L.shoulderY)}, neck base ${f(L.neckBase)})`);
    if (guide) {
      const lay = doc.addLayer({ name, opacity: 0.8 }), buf = doc.pixels(lay.id), W2 = doc.width, H2 = doc.height;
      const seg = (p, q, wd) => {
        const x0 = Math.max(0, Math.floor(Math.min(p.x, q.x) - wd - 1)), x1 = Math.min(W2 - 1, Math.ceil(Math.max(p.x, q.x) + wd + 1)), y0 = Math.max(0, Math.floor(Math.min(p.y, q.y) - wd - 1)), y1 = Math.min(H2 - 1, Math.ceil(Math.max(p.y, q.y) + wd + 1));
        const dx = q.x - p.x, dy = q.y - p.y, l2 = dx * dx + dy * dy || 1;
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
          const t = clamp(((x + 0.5 - p.x) * dx + (y + 0.5 - p.y) * dy) / l2, 0, 1), d = Math.hypot(x + 0.5 - p.x - dx * t, y + 0.5 - p.y - dy * t), c = clamp(wd / 2 + 0.5 - d, 0, 1);
          if (c <= 0) continue; const o = (y * W2 + x) * 4, na = Math.max(buf[o + 3] / 255, c);
          buf[o] = color.r; buf[o + 1] = color.g; buf[o + 2] = color.b; buf[o + 3] = Math.round(na * 255);
        }
      };
      const poly = (arr, close) => { for (let i = 0; i < arr.length - (close ? 0 : 1); i++) seg(arr[i], arr[(i + 1) % arr.length], 1.4); };
      // outline from the Bezier path samples
      const d = L.outline.match(/-?\d+(\.\d+)?/g).map(Number), pp = [{ x: d[0], y: d[1] }]; let cur = pp[0];
      for (let i = 2; i + 5 < d.length; i += 6) { const c1 = { x: d[i], y: d[i + 1] }, c2 = { x: d[i + 2], y: d[i + 3] }, e = { x: d[i + 4], y: d[i + 5] }; for (let k = 1; k <= 12; k++) { const t = k / 12, m = 1 - t; pp.push({ x: m * m * m * cur.x + 3 * m * m * t * c1.x + 3 * m * t * t * c2.x + t * t * t * e.x, y: m * m * m * cur.y + 3 * m * m * t * c1.y + 3 * m * t * t * c2.y + t * t * t * e.y }); } cur = e; }
      poly(pp, true);
      const hw = L.width / 2;
      seg(L.crown, L.chin, 1); // centre line
      for (const v of [L.style.hairV, L.style.browV, L.style.eyeV, L.style.noseV, L.style.mouthV]) { const y = top + v * (chin - top); seg({ x: cx - hw * 1.12, y }, { x: cx + hw * 1.12, y }, 1); }
      for (const k of ['L', 'R']) { const e = L['eye' + k]; seg(e.inner, e.outer, 2); seg(L['brow' + k].inner, L['brow' + k].peak, 2); seg(L['brow' + k].peak, L['brow' + k].outer, 2); }
      seg(L.mouthCornerL, L.mouthCornerR, 2); seg(L.nostrilL, L.nostrilR, 2);
      lines.push(`guide layer L${lay.id} "${name}" (hide it with: layer hide ${lay.id})`);
    }
    return lines.join('\n');
  };
  return { face: { fn: faceCmd } };
}
module.exports = { build, layout, STYLES, smoothPath };
