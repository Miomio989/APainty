'use strict';
// Spatial relations between layers (0.7) - what makes flat layers read as objects in ONE space:
//   castshadow  from=IDs onto=IDs   cast shadow + optional contact shadow of one object on another (bangs on the forehead,
//                                   hair on the neck, a cup on the table, a hand on the door frame), coloured from what it falls on
//   dof         map=ID              depth-of-field: blurs the visible image by a grey depth map (white = far / out of focus)
const { clamp, lerp, smoothstep, fail } = require('./util');
const { rgb2hsl, hsl2rgb } = require('./color');
const { flatten } = require('./render');
const { clipChain, stackTop, withKids } = require('./strands');
const R = () => require('./raster');
const E = () => require('./engine');
const pullHue = (h, target, f) => { const d = ((target - h + 540) % 360) - 180; return h + d * f; };

function build(hp) {
  const { parseLayerList } = hp;
  const castCmd = (S) => {
    const { doc, a } = S, W = doc.width, H = doc.height, N = W * H;
    const from = parseLayerList(doc, a.req('from')), onto = parseLayerList(doc, a.req('onto'));
    for (const l of onto) if (l.type !== 'pixel') fail(`castshadow: onto= layer L${l.id} is a group; name its pixel layers`);
    const dir = a.num('dir', 135, -360, 360), dist = a.num('dist', 14, 0, 400), blur = a.num('blur', Math.max(1, dist * 0.6), 0, 120), opacity = a.num('opacity', 0.6, 0, 1);
    const contact = a.num('contact', 0, 0, 100), cop = a.num('contactopacity', 0.5, 0, 1), grow = a.num('grow', 0, 0, 60);
    const tint = a.has('color') ? a.color('color') : null, toward = a.num('toward', 255, 0, 360), shift = a.num('shift', 0.12, 0, 1), dark = a.num('dark', 0.4, 0, 0.9), satB = a.num('sat', -0.25, -1, 1);
    const name = a.str('name', 'Cast shadow');
    a.finish();
    const idsFrom = withKids(doc, from), chains = onto.flatMap((l) => clipChain(doc, l)), idsOnto = new Set([...onto.map((l) => l.id), ...chains.map((c) => c.id)]);
    for (const id of idsFrom) if (idsOnto.has(id)) fail('castshadow: from= and onto= must be different layers');
    const rect = [0, 0, W, H], cast = flatten(doc, rect, { only: idsFrom }).data, tgt = flatten(doc, rect, { only: idsOnto }).data;
    let A = new Float32Array(N), any = false;
    for (let i = 0; i < N; i++) { const v = cast[i * 4 + 3] / 255; A[i] = v; if (v > 0.01) any = true; }
    if (!any) fail('castshadow: the from= layers are empty');
    if (grow > 0) { const g = E().boxBlur(A, W, H, Math.max(1, Math.round(grow)), 1); for (let i = 0; i < N; i++) A[i] = clamp(g[i] * 3, 0, 1) ; }
    const az = (dir * Math.PI) / 180, dx = -Math.cos(az) * dist, dy = Math.sin(az) * dist; // light comes FROM dir, the shadow falls the other way
    let Sh = A;
    if (dist > 0.5) { Sh = new Float32Array(N); const ox = Math.round(dx), oy = Math.round(dy); for (let y = 0; y < H; y++) { const sy = y - oy; if (sy < 0 || sy >= H) continue; for (let x = 0; x < W; x++) { const sx = x - ox; if (sx >= 0 && sx < W) Sh[y * W + x] = A[sy * W + sx]; } } }
    if (blur >= 1) Sh = E().boxBlur(Sh, W, H, Math.round(blur), 2);
    const Ct = contact > 0 ? E().boxBlur(A, W, H, Math.max(1, Math.round(contact)), 2) : null;
    const top = onto.reduce((p, l) => (doc.layers.indexOf(l) > doc.layers.indexOf(p) ? l : p), onto[0]);
    const out = doc.addLayer({ name, clip: onto.length === 1, above: stackTop(doc, top).id }), buf = doc.pixels(out.id), sel = doc.selection();
    let n = 0;
    for (let i = 0; i < N; i++) {
      const ta = tgt[i * 4 + 3] / 255; if (ta < 0.01) continue;
      let al = Sh[i] * opacity; if (Ct) al = 1 - (1 - al) * (1 - clamp(Ct[i], 0, 1) * cop);
      al *= ta; if (sel) al *= sel[i] / 255;
      if (al < 0.004) continue;
      const o = i * 4; let c;
      if (tint) c = [tint.r, tint.g, tint.b];
      else { const q = rgb2hsl(tgt[o], tgt[o + 1], tgt[o + 2]); c = hsl2rgb(pullHue(q[0], toward, shift), clamp(q[1] * (1 + satB) + 0.03, 0, 1), clamp(q[2] * (1 - dark), 0.02, 1)); }
      buf[o] = c[0]; buf[o + 1] = c[1]; buf[o + 2] = c[2]; buf[o + 3] = Math.round(clamp(al, 0, 1) * 255); n++;
    }
    return `castshadow: ${from.map((l) => 'L' + l.id).join(',')} -> ${onto.map((l) => 'L' + l.id).join(',')} as L${out.id} "${name}" (light from ${dir}deg, offset ${dist}px, blur ${Math.round(blur)}${contact ? `, contact ${contact}px` : ''}; ${n} px)`;
  };

  const dofCmd = (S) => {
    const { doc, a } = S, W = doc.width, H = doc.height, N = W * H, map = doc.layer(a.req('map'));
    if (map.type !== 'pixel') fail('dof: map= must be a pixel layer (grey depth map: black = in focus, white = far)');
    if (map.visible) fail(`dof: hide the depth map first (layer hide L${map.id}) so it is not part of the image`);
    const max = a.num('max', 8, 0.5, 80), focus = a.num('focus', 0, 0, 1), range = a.num('range', 0.05, 0, 0.95), levels = Math.round(a.num('levels', 6, 2, 12)), name = a.str('name', 'DOF');
    a.finish();
    const { toPremul, fromPremul, gaussPremul } = R(), img = flatten(doc, [0, 0, W, H], {}).data, mp = doc.pixels(map.id);
    const pre = toPremul(img, W, H), lv = [img];
    for (let k = 1; k <= levels; k++) lv.push(fromPremul(gaussPremul(pre, W, H, 4, (max * k) / levels), W, H));
    const out = doc.addLayer({ name, above: doc.layers.filter((l) => l.parent === null).pop().id, parent: null }), buf = doc.pixels(out.id);
    const maxDiff = Math.max(focus, 1 - focus, 1e-3);
    for (let i = 0; i < N; i++) {
      const o = i * 4, d = ((0.299 * mp[o] + 0.587 * mp[o + 1] + 0.114 * mp[o + 2]) / 255) * (mp[o + 3] / 255);
      const amt = clamp((Math.abs(d - focus) - range) / Math.max(1e-3, maxDiff - range), 0, 1) * levels, k0 = Math.floor(amt), k1 = Math.min(levels, k0 + 1), t = amt - k0;
      for (let c = 0; c < 4; c++) buf[o + c] = Math.round(lerp(lv[k0][o + c], lv[k1][o + c], t));
    }
    return `dof: visible image blurred by depth map L${map.id} (max ${max}px, focus ${focus}, range ${range}) -> L${out.id} "${name}" on top`;
  };
  return { castshadow: { fn: castCmd }, dof: { fn: dofCmd } };
}
module.exports = { build };
