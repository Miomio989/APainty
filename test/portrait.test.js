'use strict';
// 0.8.1: portrait toolkit - `brow`, `contour`, `eye style=real`
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { decodePNG } = require('../src/png');
const { browSpine, browHalf, contourFields } = require('../src/portrait');
const { layout } = require('../src/face');

const BIN = path.join(__dirname, '..', 'bin', 'apainty.js');
function session(size = '320x260', bg = '#e9c4ad') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apt-p-'));
  const ap = (...args) => { const r = spawnSync(process.execPath, [BIN, '-p', path.join(dir, 'p'), ...args], { encoding: 'utf8', cwd: dir }); return { code: r.status, out: r.stdout, err: r.stderr }; };
  assert.strictEqual(ap('new', size, 'bg=' + bg).code, 0);
  const img = () => { const f = path.join(dir, 'o.png'); const r = ap('export', f); assert.strictEqual(r.code, 0, r.err); return decodePNG(fs.readFileSync(f)); };
  const px = (im, x, y) => { const o = (y * im.width + x) * 4; return [im.data[o], im.data[o + 1], im.data[o + 2], im.data[o + 3]]; };
  const script = (text) => { const f = path.join(dir, 's.apt'); fs.writeFileSync(f, text); const r = ap('run', f); assert.strictEqual(r.code, 0, r.out + r.err); return r; };
  return { dir, ap, img, px, script };
}
const diff = (A, B) => { let n = 0; for (let i = 0; i < A.data.length; i++) if (A.data[i] !== B.data[i]) n++; return n; };

test('browSpine goes through inner / peak / outer and is arc-length parametrised; the brow tapers to a fine tail', () => {
  const sp = browSpine([[100, 100], [140, 88], [190, 100]]);
  const a = sp.at(0), b = sp.at(1);
  assert.ok(Math.hypot(a.x - 100, a.y - 100) < 0.5 && Math.hypot(b.x - 190, b.y - 100) < 0.5);
  assert.ok(sp.length > 90 && sp.length < 110);
  const m = sp.at(0.5); assert.ok(m.y < 99, 'the arch is above the end points');
  assert.ok(m.ny < 0, 'normals point up the canvas');
  assert.ok(browHalf(12, 1, 0) < browHalf(12, 1, 0.3), 'head grows into the body');
  assert.ok(browHalf(12, 1, 1) < browHalf(12, 1, 0.3) * 0.15, 'tail is fine');
  assert.ok(browHalf(12, 0, 1) > browHalf(12, 1, 1), 'tail=0 keeps the thickness');
});

test('brow: paints hairs only around the brow, is seeded, one undo step, and validates its input', () => {
  const s = session();
  const empty = s.img();
  s.script('layer new name=B\nbrow inner=90,100 peak=140,86 outer=200,100 thick=12 color=#3a2418 seed=3\n');
  const a = s.img();
  assert.ok(diff(empty, a) > 600, 'something was painted');
  assert.deepStrictEqual(s.px(a, 20, 230), s.px(empty, 20, 230), 'far away pixels untouched');
  let dark = 0; for (let x = 100; x < 190; x++) for (let y = 80; y < 108; y++) if (s.px(a, x, y)[0] < 140) dark++;
  assert.ok(dark > 150, 'dark hair pixels along the brow');
  // same seed -> same pixels; other seed -> other pixels
  const s2 = session(); s2.script('layer new name=B\nbrow inner=90,100 peak=140,86 outer=200,100 thick=12 color=#3a2418 seed=3\n');
  assert.strictEqual(diff(a, s2.img()), 0);
  const s3 = session(); s3.script('layer new name=B\nbrow inner=90,100 peak=140,86 outer=200,100 thick=12 color=#3a2418 seed=4\n');
  assert.ok(diff(a, s3.img()) > 100);
  assert.strictEqual(s.ap('undo').code, 0);
  assert.strictEqual(diff(empty, s.img()), 0, 'one command = one undo step');
  assert.notStrictEqual(s.ap('brow', 'inner=1,1').code, 0, 'peak / outer are required');
  assert.notStrictEqual(s.ap('brow', 'inner=5,5', 'peak=6,5', 'outer=7,5').code, 0, 'too short');
});

test('eye style=real: iris, pupil, catchlight and sclera in the right places; mirrored for side=r; anime stays the default', () => {
  const s = session('300x200', '#e9c4ad');
  s.script('layer new name=Eyes\neye 90,100 w=100 style=real color=#3a7ab8 tilt=0 look=0,0 seed=2\neye 210,100 w=100 style=real side=r color=#3a7ab8 tilt=0 seed=2\n');
  const im = s.img();
  const hex = (p) => p.slice(0, 3);
  // eyeball white somewhere between the iris and the outer corner, below the lid shadow
  const white = hex(s.px(im, 90 + 30, 102));
  assert.ok(white[0] > 205 && white[1] > 190 && white[2] > 190, 'sclera is light: ' + white);
  // iris is blue-ish and the pupil is nearly black at the iris centre
  let blue = 0; for (let x = 70; x < 110; x++) for (let y = 95; y < 125; y++) { const p = s.px(im, x, y); if (p[2] > p[0] + 25) blue++; }
  assert.ok(blue > 300, 'blue iris pixels: ' + blue);
  // find the pupil: darkest pixel of the iris area
  let darkest = 999; for (let x = 78; x < 102; x++) for (let y = 98; y < 118; y++) { const p = s.px(im, x, y); darkest = Math.min(darkest, p[0] + p[1] + p[2]); }
  assert.ok(darkest < 90, 'pupil is dark: ' + darkest);
  let white2 = 0; for (let x = 70; x < 110; x++) for (let y = 90; y < 118; y++) { const p = s.px(im, x, y); if (p[0] > 238 && p[1] > 238 && p[2] > 238 && Math.hypot(x - 90, y - 106) < 18) white2++; }
  assert.ok(white2 >= 3, 'catchlight present');
  // catchlights follow the light, not the eye: both eyes get the highlight on the same canvas side
  const hl = (cx) => { let sx = 0, n = 0; for (let x = cx - 25; x < cx + 25; x++) for (let y = 92; y < 112; y++) { const p = s.px(im, x, y); if (p[0] > 238 && p[1] > 238 && p[2] > 238 && Math.hypot(x - cx, y - 106) < 18) { sx += x - cx; n++; } } return n ? sx / n : NaN; };
  assert.ok(hl(90) > 0 && hl(210) > 0, 'light from the right lights both eyes on their right: ' + hl(90) + ' / ' + hl(210));
  // without highlights the right eye is the exact mirror of the left one
  const m = session('300x200', '#e9c4ad');
  m.script('layer new name=Eyes\neye 90,100 w=100 style=real color=#3a7ab8 tilt=3 hi=0 seed=2\neye 210,100 w=100 style=real side=r color=#3a7ab8 tilt=3 hi=0 seed=2\n');
  const mi = m.img();
  let mismatch = 0;
  for (let x = 0; x < 90; x++) for (let y = 60; y < 150; y++) { const A = m.px(mi, 90 - 1 - x, y), B = m.px(mi, 210 + x, y); for (let c = 0; c < 3; c++) if (Math.abs(A[c] - B[c]) > 2) mismatch++; }
  assert.ok(mismatch < 40, `side=r mirrors side=l (${mismatch} channel differences)`);
  // eye without style keeps the anime renderer (different pixels from style=real)
  const t = session('300x200', '#e9c4ad'); t.script('layer new name=Eyes\neye 90,100 w=100 color=#3a7ab8\n');
  assert.ok(diff(t.img(), im) > 1000);
  assert.notStrictEqual(s.ap('eye', '90,100', 'w=100', 'style=oil').code, 0);
});

test('contour: shade falls on the far side of the nose, light on the lit side; deterministic fields', () => {
  const L = layout({ cx: 200, top: 40, chin: 400, w: 0, style: 'kpop' });
  const xs = L.outlinePts.map((p) => p.x), ys = L.outlinePts.map((p) => p.y);
  const rect = [Math.floor(Math.min(...xs)), Math.floor(Math.min(...ys)), Math.ceil(Math.max(...xs) - Math.min(...xs)), Math.ceil(Math.max(...ys) - Math.min(...ys))];
  const F = contourFields(L, { lightDeg: 35, strength: 1, side: 0.3, rect }), at = (A, x, y) => A[(Math.round(y) - rect[1]) * rect[2] + Math.round(x) - rect[0]];
  const y = L.noseBase.y - 12, nw = Math.abs(L.nostrilR.x - L.nostrilL.x) / 2;
  assert.ok(at(F.shade, L.noseBase.x - nw, y) > at(F.shade, L.noseBase.x + nw * 1.6, y) + 0.05, 'light from the right: the left side of the nose is in shade');
  assert.ok(at(F.light, L.noseTip.x + 2, L.noseTip.y) > 0.15, 'the nose tip catches light');
  const G = contourFields(L, { lightDeg: 35 + 180, strength: 1, side: 0.3, rect });
  assert.ok(at(G.shade, L.noseBase.x + nw, y) > at(G.shade, L.noseBase.x - nw * 1.6, y) + 0.05, 'light from the left flips the shading');
  const Z = contourFields(L, { lightDeg: 35, strength: 0, side: 0, rect });
  assert.ok(Z.shade.every((v) => v === 0) && Z.light.every((v) => v === 0), 'strength=0 paints nothing');
  assert.deepStrictEqual(Array.from(F.shade.slice(0, 5000)), Array.from(contourFields(L, { lightDeg: 35, strength: 1, side: 0.3, rect }).shade.slice(0, 5000)));
});

test('contour command: clipped shade + light layers above the face, refuses clipped layers, undoable', () => {
  const s = session('420x460', '#3a3430');
  s.script('layer new name=Face\nshape d="M 210 50 C 300 50 330 150 325 250 C 320 340 270 410 210 410 C 150 410 100 340 95 250 C 90 150 120 50 210 50 Z" fill=#f2cdb6\n');
  const before = s.img();
  assert.notStrictEqual(s.ap('contour', 'top=50').code, 0, 'chin= is required');
  assert.notStrictEqual(s.ap('contour', 'top=50', 'chin=410', 'style=cubist').code, 0, 'unknown style');
  const ok = s.ap('contour', 'top=50', 'chin=410', 'cx=210', 'style=kpop', 'layer=3', 'dir=35');
  assert.strictEqual(ok.code, 0, ok.out + ok.err);
  assert.match(ok.out, /L4 shade, L5 light/);
  const after = s.img();
  assert.ok(diff(before, after) > 800, 'modelling was painted');
  assert.deepStrictEqual(s.px(after, 10, 10), s.px(before, 10, 10), 'nothing outside the face (clipped)');
  const again = s.ap('contour', 'top=50', 'chin=410', 'layer=4');
  assert.notStrictEqual(again.code, 0); assert.match(again.out + again.err, /clipped/);
  assert.strictEqual(s.ap('undo').code, 0);
  assert.strictEqual(diff(before, s.img()), 0, 'one undo step removes both layers');
});

test('face: neck + shoulder landmarks sit under the chin, are narrower than the face and flare into the shoulders', () => {
  const L = layout({ cx: 300, top: 100, chin: 460, w: 0, style: 'kpop' });
  assert.match(L.neck, /^M [\d. -]+ C/);
  const nums = L.neck.match(/-?\d+(\.\d+)?/g).map(Number), ys = [], xs = [];
  for (let i = 0; i + 1 < nums.length; i += 2) { xs.push(nums[i]); ys.push(nums[i + 1]); }
  assert.ok(Math.min(...ys) < 460, 'starts under the jaw (hidden behind the face)');
  assert.ok(L.shoulderY > 460 && L.shoulderY < 460 + 0.5 * L.height, 'shoulder line below the chin: ' + L.shoulderY);
  assert.ok(L.neckBase.x === 300 && L.neckBase.y > 460);
  const half = (Math.max(...xs) - Math.min(...xs)) / 2;
  assert.ok(half > L.width * 0.9, 'the shoulders are wider than the head');
  // tilt rotates the whole neck with the head
  const T = layout({ cx: 300, top: 100, chin: 460, w: 0, style: 'kpop', tilt: 10 });
  assert.notStrictEqual(T.neck, L.neck);
});
