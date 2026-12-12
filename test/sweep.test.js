'use strict';
// 0.8: sweep solids (tube / coil / braid) and the `face` proportion tool
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { decodePNG } = require('../src/png');
const { profile, sampler, genTube, genCoil, genBraid } = require('../src/sweep');
const { layout, STYLES } = require('../src/face');

const BIN = path.join(__dirname, '..', 'bin', 'apainty.js');
function session(size = '240x300', bg = '#c8d0d8') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apt-w-'));
  const ap = (...args) => { const r = spawnSync(process.execPath, [BIN, '-p', path.join(dir, 'p'), ...args], { encoding: 'utf8', cwd: dir }); return { code: r.status, out: r.stdout, err: r.stderr }; };
  assert.strictEqual(ap('new', size, 'bg=' + bg).code, 0);
  const img = () => { const f = path.join(dir, 'o.png'); const r = ap('export', f); assert.strictEqual(r.code, 0, r.err); return decodePNG(fs.readFileSync(f)); };
  const px = (im, x, y) => { const o = (y * im.width + x) * 4; return [im.data[o], im.data[o + 1], im.data[o + 2], im.data[o + 3]]; };
  const script = (text) => { const f = path.join(dir, 's.apt'); fs.writeFileSync(f, text); const r = ap('run', f); assert.strictEqual(r.code, 0, r.out + r.err); return r; };
  return { dir, ap, img, px, script };
}

test('profile: piecewise linear over 0..1; bad lists are rejected', () => {
  const p = profile('10,20,40', 'x');
  assert.strictEqual(p(0), 10); assert.strictEqual(p(0.5), 20); assert.strictEqual(p(1), 40); assert.ok(Math.abs(p(0.75) - 30) < 1e-9);
  assert.strictEqual(profile('7', 'x')(0.3), 7);
  assert.throws(() => profile('a,b', 'x'), /expected numbers/);
});

test('generators: tube keeps its radius profile, coil winds round the guide in depth, braid has three strands', () => {
  const g = sampler([{ x: 50, y: 10 }, { x: 50, y: 110 }, { x: 50, y: 210 }]);
  assert.ok(Math.abs(g.length - 200) < 1);
  const t = genTube(g, { r: '12,6', tip: 0 })[0];
  assert.ok(Math.abs(t[0].r - 12) < 0.01 && Math.abs(t[t.length - 1].r - 6) < 0.2);
  const c = genCoil(g, { r: '6', radius: '20', pitch: 0, phase: 0, tip: 0, tighten: 1, depth: 1 })[0];
  const xs = c.map((q) => q.x), zs = c.map((q) => q.z);
  assert.ok(Math.max(...xs) > 66 && Math.min(...xs) < 34, 'swings sideways by the coil radius');
  assert.ok(Math.max(...zs) > 18 && Math.min(...zs) < -18, 'and in depth (front and back of the helix)');
  const b = genBraid(g, { r: '7', amp: '8', pitch: 0, phase: 0, tip: 0, tighten: 1, depth: 1, vary: 0.04 });
  assert.strictEqual(b.length, 3);
  assert.ok(b[0].length === b[1].length && b[1].length === b[2].length);
});

test('tube: round, lit from the light side, one undo step, deterministic', () => {
  const s = session(); s.script('layer new name=T\ntube pts="120,40 120,260" r=30 color=#c06040 dir=180 elev=35 spec=0 ao=0 occl=0');
  const im = s.img(), left = s.px(im, 100, 150), right = s.px(im, 140, 150), edgeOut = s.px(im, 70, 150), mid = s.px(im, 120, 150);
  assert.ok(left[0] + left[1] + left[2] > right[0] + right[1] + right[2] + 40, 'light from the left (dir=180): left flank brighter');
  assert.ok(Math.abs(edgeOut[0] - 0xc8) < 4, 'outside the tube is untouched');
  assert.ok(mid[0] > 60);
  const w = []; for (let x = 0; x < 240; x++) { const p = s.px(im, x, 150); if (Math.abs(p[0] - 0xc8) > 12 || Math.abs(p[2] - 0xd8) > 12) w.push(x); }
  assert.ok(w.length >= 58 && w.length <= 62, `tube width ~60px (got ${w.length})`);
  const s2 = session(); s2.script('layer new name=T\ntube pts="120,40 120,260" r=30 color=#c06040 dir=180 elev=35 spec=0 ao=0 occl=0');
  assert.ok(Buffer.from(im.data).equals(Buffer.from(s2.img().data)), 'deterministic');
  s.ap('undo'); const after = s.img(); assert.ok(Math.abs(s.px(after, 120, 150)[0] - 0xc8) < 3, 'undo removes the layer content');
});

test('coil: the front of a turn hides the back (depth buffer) and nothing wraps around 255', () => {
  const s = session(); s.script('layer new name=C\ncoil pts="120,30 120,270" r=9 radius=40 color=#ffffff grain=1 spec=1 gloss=20 aniso=1 ao=0 occl=0 dark=.3');
  const im = s.img(); let bad = 0, n = 0;
  for (let y = 0; y < im.height; y++) for (let x = 0; x < im.width; x++) { const p = s.px(im, x, y); if (p[0] > 232 || p[0] < 190) { n++; if (p[0] < 90) bad++; } }
  assert.ok(n > 500, 'drew something');
  assert.strictEqual(bad, 0, 'no channel overflow (values wrapping to dark / cyan)');
});

test('braid + steps + outline run, outline adds pixels outside the solid', () => {
  const a = session(); a.script('layer new name=B\nbraid pts="100,20 110,150 100,280" r=9 amp=10 color=#d8a030');
  const b = session(); b.script('layer new name=B\nbraid pts="100,20 110,150 100,280" r=9 amp=10 color=#d8a030 outline=#201000 ow=2');
  const ia = a.img(), ib = b.img(); let da = 0, db = 0;
  for (let i = 0; i < ia.data.length; i += 4) { if (Math.abs(ia.data[i] - 0xc8) > 6) da++; if (Math.abs(ib.data[i] - 0xc8) > 6) db++; }
  assert.ok(da > 1500 && db > da + 200, `outline grows the silhouette (${da} -> ${db})`);
});

test('sweep commands: clean errors', () => {
  const s = session();
  assert.notStrictEqual(s.ap('tube', 'pts=10,10 50,50').code, 0, 'colour required');
  assert.match(s.ap('tube', 'pts=10,10 50,50').err + s.ap('tube', 'pts=10,10 50,50').out, /color/);
  assert.match(s.ap('coil', 'pts=10,10 50,50', 'color=#fff', 'r=a,b').err, /expected numbers/);
  assert.match(s.ap('braid', 'color=#fff').err, /pts/);
});

test('face: landmarks are symmetric, in the right order, and K-pop differs from realistic', () => {
  const k = layout({ cx: 300, top: 100, chin: 500, style: 'kpop' }), r = layout({ cx: 300, top: 100, chin: 500, style: 'realistic' });
  assert.ok(Math.abs(k.eyeL.centre.x + k.eyeR.centre.x - 600) < 1e-6, 'eyes mirror about the centre line');
  assert.ok(k.eyeL.centre.y > 100 && k.eyeL.centre.y < k.noseBase.y && k.noseBase.y < k.mouth.y && k.mouth.y < k.chin.y);
  assert.ok(k.browL.peak.y < k.eyeL.centre.y, 'brows above eyes');
  assert.ok(k.width < r.width, 'K-pop face is narrower');
  assert.ok(k.eyeL.w / k.width > r.eyeL.w / r.width, 'and the eyes are larger relative to it');
  assert.ok(k.eyeL.h / k.eyeL.w > r.eyeL.h / r.eyeL.w, 'and rounder / more open');
  assert.ok(k.mouthCornerR.x - k.mouthCornerL.x < r.mouthCornerR.x - r.mouthCornerL.x, 'smaller mouth');
  assert.ok(/^M [\d.]+ [\d.]+ C /.test(k.outline) && k.outline.endsWith(' Z'));
  for (const name of Object.keys(STYLES)) assert.ok(layout({ cx: 100, top: 0, chin: 200, style: name, yaw: 20, tilt: 5 }).outline.length > 100);
  const jawW = (L) => L.jawR.x - L.jawL.x; assert.ok(jawW(k) / k.width < jawW(r) / r.width, 'V-line: narrower jaw than the realistic head');
});

test('face command prints the landmarks and can draw a guide layer', () => {
  const s = session('400x500');
  const r = s.ap('face', 'top=60', 'chin=440', 'cx=200', 'style=anime', 'guide=1');
  assert.strictEqual(r.code, 0, r.err); assert.match(r.out, /outline d="M /); assert.match(r.out, /eyeL: inner/); assert.match(r.out, /guide layer L/);
  const im = s.img(); let pink = 0; for (let i = 0; i < im.data.length; i += 4) if (im.data[i] > 200 && im.data[i + 1] < 150) pink++;
  assert.ok(pink > 400, 'guide lines drawn');
  assert.notStrictEqual(s.ap('face', 'top=10').code, 0);
  assert.match(s.ap('face', 'top=0', 'chin=100', 'style=zzz').err, /style=/);
});
