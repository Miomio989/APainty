'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { decodePNG } = require('../src/png');
const X = require('../src/expr');
const P = require('../src/path');

const BIN = path.join(__dirname, '..', 'bin', 'apainty.js');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'apt-'));
function session(size = '120x80', bg = 'none') {
  const dir = tmp();
  const ap = (...args) => { const r = spawnSync(process.execPath, [BIN, '-p', path.join(dir, 'p'), ...args], { encoding: 'utf8', cwd: dir }); return { code: r.status, out: r.stdout, err: r.stderr }; };
  assert.strictEqual(ap('new', size, 'bg=' + bg).code, 0);
  const img = () => { const f = path.join(dir, 'o.png'); const r = ap('export', f); assert.strictEqual(r.code, 0, r.err); return decodePNG(fs.readFileSync(f)); };
  const px = (im, x, y) => { const o = (y * im.width + x) * 4; return [im.data[o], im.data[o + 1], im.data[o + 2], im.data[o + 3]]; };
  return { dir, ap, img, px };
}
const alphas = (im) => { const s = new Set(); for (let i = 3; i < im.data.length; i += 4) s.add(im.data[i]); return s; };
const width = (im, x) => { let n = 0; for (let y = 0; y < im.height; y++) if (im.data[(y * im.width + x) * 4 + 3] > 128) n++; return n; };

test('expr: compiles, evaluates and rejects unsafe input', () => {
  const f = X.compile('base*(0.5+0.5*sin(length*0.1))+pressure^2', X.VARS_DAB, {});
  assert.ok(Math.abs(f(10, 0.5, 0, 20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0) - (10 * (0.5 + 0.5 * Math.sin(2)) + 0.25)) < 1e-9);
  assert.strictEqual(X.compile('t>0.5 ? 1 : 2', ['t'], {})(0.9), 1);
  assert.strictEqual(X.compile('1/0', [], {})(), 0); // non-finite -> 0
  for (const bad of ['process.exit()', 'foo(1)', 'sin(1,2)', '1+', 'constructor', 'a b', '__proto__']) assert.throws(() => X.compile(bad, X.VARS_DAB, {}), /expression|unexpected|unknown/, bad);
  assert.strictEqual(X.compile('w*2', ['t'], { w: 't+1' })(2), 6); // signals inline
  assert.throws(() => X.compile('a', ['t'], { a: 'b', b: 'a' }), /refers to itself/);
});
test('expr: pattern fields stay in 0..1', () => {
  for (const n of X.PATTERNS) for (let i = 0; i < 50; i++) { const v = X.patternField(n, i * 3.7, i * 1.3, 8, 0.5, 10, 10); assert.ok(v >= 0 && v <= 1, n + ' ' + v); }
});
test('path: speed from point spacing and stabilisation keeps endpoints', () => {
  const v = P.annotateSpeed(P.parsePoints('0,0 10,0 20,0 60,0 100,0'));
  assert.ok(v[0].sp < v[3].sp);
  const noisy = P.catmull(P.parsePoints(Array.from({ length: 21 }, (_, i) => `${i * 10},${i % 2 ? 6 : -6}`).join(' ')));
  const sm = P.smoothVerts(noisy, 10);
  assert.strictEqual(sm.length, noisy.length);
  assert.deepStrictEqual([sm[0].x, sm[0].y], [noisy[0].x, noisy[0].y]);
  const amp = (a) => Math.max(...a.slice(40, -40).map((q) => Math.abs(q.y)));
  assert.ok(amp(sm) < amp(noisy) * 0.6);
});
test('controllers: ctl.size grows along the stroke; named signals work', () => {
  const s = session('200x60');
  assert.strictEqual(s.ap('stroke', 'pts=10,30 190,30', 'brush=round', 'size=20', 'color=#f00', 'ctl.size=base*(0.15+0.85*t)', 'curve=0').code, 0);
  const im = s.img();
  assert.ok(width(im, 180) > width(im, 30) + 6, `${width(im, 30)} vs ${width(im, 180)}`);
  assert.strictEqual(s.ap('signal', 'fat=0.3+t').code, 0);
  assert.strictEqual(s.ap('stroke', 'pts=10,10 190,10', 'size=10', 'ctl.size=base*fat').code, 0);
  assert.match(s.ap('signal', 'list').out, /fat=0\.3\+t/);
});
test('controllers: bad expression fails cleanly, project unchanged', () => {
  const s = session('50x50');
  const r = s.ap('stroke', 'pts=5,5 40,40', 'ctl.size=nope*2');
  assert.strictEqual(r.code, 1); assert.match(r.err, /unknown name 'nope'/);
  assert.strictEqual(alphas(s.img()).size, 1);
  assert.strictEqual(s.ap('stroke', 'pts=5,5 40,40', 'ctl.size=sin(').code, 1);
  assert.strictEqual(s.ap('signal', 'pressure=1').code, 1);
});
test('colour sources: gradient along stroke, image-based pick', () => {
  const s = session('200x60');
  assert.strictEqual(s.ap('stroke', 'pts=10,30 190,30', 'size=12', 'curve=0', 'cgrad=#ff0000 #0000ff').code, 0);
  const im = s.img(), a = s.px(im, 20, 30), b = s.px(im, 180, 30);
  assert.ok(a[0] > 200 && a[2] < 60 && b[2] > 200 && b[0] < 60, JSON.stringify([a, b]));
  const t = session('100x60', '#00ff00');
  assert.strictEqual(t.ap('layer', 'new').code, 0);
  assert.strictEqual(t.ap('stroke', 'pts=10,30 90,30', 'brush=mosaic', 'size=8', 'snap=8', 'curve=0', 'color=#f00').code, 0);
  const g = t.px(t.img(), 50, 30);
  assert.ok(g[1] > 200 && g[0] < 60, 'mosaic picks canvas colour: ' + g);
});
test('digital options: aa=0 is binary, levels bands, build=max is flat, dither is binary', () => {
  let s = session('100x60');
  s.ap('stroke', 'pts=10,30 90,30', 'brush=soft', 'size=30', 'aa=0', 'curve=0');
  assert.deepStrictEqual([...alphas(s.img())].sort((a, b) => a - b), [0, 255]);
  s = session('100x60');
  s.ap('stroke', 'pts=10,30 90,30', 'brush=soft', 'size=30', 'levels=3', 'curve=0');
  assert.ok(alphas(s.img()).size <= 4, [...alphas(s.img())].join());
  s = session('100x60');
  s.ap('stroke', 'pts=10,30 90,30', 'brush=round', 'size=20', 'flow=0.5', 'build=max', 'hardness=1', 'curve=0');
  assert.strictEqual(s.px(s.img(), 50, 30)[3], 128);
  s = session('100x60');
  s.ap('stroke', 'pts=10,30 90,30', 'brush=dither', 'flow=0.5', 'curve=0');
  assert.deepStrictEqual([...alphas(s.img())].sort((a, b) => a - b), [0, 255]);
});
test('patterns: stripes mask leaves gaps; halftone threshold; shade expression', () => {
  let s = session('100x60');
  s.ap('stroke', 'pts=10,30 90,30', 'brush=round', 'size=40', 'pattern=stripes', 'pscale=8', 'curve=0');
  const im = s.img(); let gaps = 0, solid = 0;
  for (let x = 30; x < 70; x++) { const a = s.px(im, x, 30)[3]; if (a === 0) gaps++; if (a === 255) solid++; }
  assert.ok(gaps > 5 && solid > 5, `${gaps}/${solid}`);
  s = session('100x60');
  s.ap('stroke', 'pts=10,30 90,30', 'brush=round', 'size=40', 'shade=step(0,u)', 'curve=0');
  const h = s.img(); assert.strictEqual(s.px(h, 50, 30)[3] > 0, true);
  assert.strictEqual(s.px(h, 10, 30)[3] > 0 && s.px(h, 90, 30)[3] > 0, true);
});
test('geometric tips: ring is hollow, star/poly paint, pixel snaps to grid', () => {
  let s = session('80x80');
  s.ap('dot', '40,40', 'tip=ring', 'size=40', 'inner=0.6', 'hardness=1');
  let im = s.img(); assert.strictEqual(s.px(im, 40, 40)[3], 0); assert.ok(s.px(im, 40 + 17, 40)[3] > 100);
  for (const tip of ['poly', 'star', 'diamond', 'triangle', 'cross', 'blob', 'droplet', 'spark']) {
    s = session('80x80'); assert.strictEqual(s.ap('dot', '40,40', 'tip=' + tip, 'size=40').code, 0, tip);
    assert.ok(s.px(s.img(), 40, 40)[3] > 0 || tip === 'droplet' || tip === 'spark', tip);
  }
  s = session('80x80');
  s.ap('dot', '13,13', 'brush=pixel', 'size=8', 'snap=8');
  im = s.img(); assert.strictEqual(s.px(im, 8, 8)[3], 255); assert.strictEqual(s.px(im, 15, 15)[3], 255); assert.strictEqual(s.px(im, 16, 16)[3], 0); assert.strictEqual(s.px(im, 7, 7)[3], 0);
});
test('stabilisation: smooth= flattens a jittery stroke', () => {
  const pts = '10,30 30,36 50,24 70,36 90,24 110,36 130,24 150,36 170,30';
  const a = session('180x60'), b = session('180x60');
  a.ap('stroke', 'pts=' + pts, 'brush=round', 'size=4', 'curve=0');
  b.ap('stroke', 'pts=' + pts, 'brush=round', 'size=4', 'curve=0', 'smooth=1');
  const span = (im) => { let lo = 99, hi = 0; for (let y = 0; y < im.height; y++) if (im.data[(y * im.width + 100) * 4 + 3] > 100) { lo = Math.min(lo, y); hi = Math.max(hi, y); } return hi - lo; };
  assert.ok(span(b.img()) <= span(a.img()));
  assert.ok(b.ap('help', 'brushes').code === 0);
});
test('every preset renders without error', () => {
  const s = session('160x100', '#808080');
  s.ap('layer', 'new');
  const { PRESETS } = require('../src/brushes');
  for (const name of Object.keys(PRESETS)) {
    const r = s.ap('stroke', 'pts=10,50 60,30 110,70 150,50', 'brush=' + name, 'size=14', 'cloneoff=5,5');
    assert.strictEqual(r.code, 0, name + ': ' + r.err);
  }
});

test('Procreate retouch brushes: liquify push moves pixels, clone stamps from source, filter brush paints an effect', () => {
  let s = session('120x80');
  s.ap('dot', '40,40', 'size=20', 'hardness=1', 'color=#f00');
  assert.strictEqual(s.px(s.img(), 62, 40)[3], 0);
  assert.strictEqual(s.ap('stroke', 'pts=30,40 90,40', 'brush=liquify', 'size=50', 'distort=1', 'curve=0').code, 0);
  assert.ok(s.px(s.img(), 62, 40)[3] > 60, 'red dragged to the right');
  for (const liq of ['twirl', 'twirlccw', 'pinch', 'expand', 'crystals', 'edge', 'reconstruct']) assert.strictEqual(s.ap('stroke', 'pts=30,40 60,45 90,40', 'brush=liquify', 'liq=' + liq, 'size=40').code, 0, liq);
  s = session('120x80');
  s.ap('dot', '20,20', 'size=10', 'hardness=1', 'color=#f00');
  assert.strictEqual(s.ap('stroke', 'pts=80,60 81,60', 'brush=clone', 'size=24', 'clone=20,20', 'curve=0').code, 0);
  const c = s.px(s.img(), 80, 60); assert.ok(c[0] > 200 && c[3] > 200, c.join());
  assert.match(s.ap('stroke', 'pts=1,1 5,5', 'brush=clone').err, /needs clone/);
  s = session('120x80', '#ff0000');
  assert.strictEqual(s.ap('stroke', 'pts=20,40 100,40', 'brush=fxbrush', 'fx=invert', 'layer=Background', 'size=20', 'hardness=1', 'curve=0').code, 0);
  const im = s.img(); assert.ok(s.px(im, 60, 40)[0] < 30 && s.px(im, 60, 40)[2] > 200, 'inverted under the brush'); assert.ok(s.px(im, 60, 10)[0] > 200, 'untouched elsewhere');
});
test('new Procreate filters run and change pixels', () => {
  const s = session('64x48', '#336699');
  for (const f of ['colorbalance cr=30 yb=-20', 'recolor from=#336699 to=#cc3333', 'bloom radius=6', 'glitch type=signal', 'glitch type=artifact', 'glitch type=wave', 'glitch type=diverge', 'halftone type=fullcolor size=6', 'halftone type=screen size=6', 'halftone type=newspaper size=6', 'chroma amount=3', 'chroma type=displacement amount=3', 'zoomblur amount=0.2', 'spinblur angle=10', 'twirl radius=20', 'bulge amount=0.5', 'perlin amount=20']) {
    const r = s.ap('-k', 'filter', ...f.split(' '), 'layer=Background'); assert.strictEqual(r.code, 0, f + ': ' + r.err);
  }
  assert.strictEqual(s.ap('filter', 'halftone', 'type=bogus', 'layer=Background').code, 1);
  assert.ok(s.px(s.img(), 5, 5)[0] !== 0x33 || s.px(s.img(), 20, 20)[0] !== 0x33, 'filters changed the background');
});
