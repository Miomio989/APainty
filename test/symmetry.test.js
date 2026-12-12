'use strict';
// 0.5: symmetry applies to filled shapes too; procedural `scales` filter; layered PSD export of a clipped, symmetric painting
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { decodePNG } = require('../src/png');

const BIN = path.join(__dirname, '..', 'bin', 'apainty.js');
function session(size = '200x100', bg = '#ffffff') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apt-s-'));
  const ap = (...args) => { const r = spawnSync(process.execPath, [BIN, '-p', path.join(dir, 'p'), ...args], { encoding: 'utf8', cwd: dir }); return { code: r.status, out: r.stdout, err: r.stderr }; };
  assert.strictEqual(ap('new', size, 'bg=' + bg).code, 0);
  const script = (text) => { const f = path.join(dir, 's.apt'); fs.writeFileSync(f, text); const r = ap('run', f); assert.strictEqual(r.code, 0, r.out + r.err); return r; };
  const img = () => { const f = path.join(dir, 'o.png'); assert.strictEqual(ap('export', f).code, 0); return decodePNG(fs.readFileSync(f)); };
  const px = (im, x, y) => { const o = (y * im.width + x) * 4; return [im.data[o], im.data[o + 1], im.data[o + 2], im.data[o + 3]]; };
  return { dir, ap, script, img, px };
}

test('symmetry x mirrors polygons, ellipses, outlines and gradients exactly', () => {
  const s = session('200x100');
  s.script('symmetry x\npolygon pts="20,10 60,10 40,60" color=#ff0000\nellipse 40 80 15 8 fill=#00aa00 stroke=#000000 sw=3\nshape d="M 10 70 L 30 70 L 30 95 Z" gradient="#ff0000 #0000ff" gfrom=10,0 gto=30,0');
  const im = s.img();
  for (const [x, y] of [[40, 30], [25, 12], [40, 80], [27, 80], [15, 80], [12, 90], [28, 72]]) {
    const a = s.px(im, x, y), b = s.px(im, 199 - x, y);
    assert.ok(a.every((v, i) => Math.abs(v - b[i]) <= 2), `(${x},${y}) ${a} vs mirrored ${b}`);
  }
  assert.ok(s.px(im, 160, 30)[0] > 200 && s.px(im, 160, 30)[1] < 60, 'mirrored red triangle');
});

test('sym=off bypasses symmetry for a shape; symmetry off stops it', () => {
  const s = session('200x100');
  s.script('symmetry x\nrect 10 10 20 20 color=#000000 sym=off');
  assert.deepStrictEqual(s.px(s.img(), 185, 20).slice(0, 3), [255, 255, 255]);
  s.script('symmetry off\nrect 10 40 20 20 color=#000000');
  assert.deepStrictEqual(s.px(s.img(), 185, 50).slice(0, 3), [255, 255, 255]);
});

test('overlapping mirrored copies keep their winding (no holes where halves overlap)', () => {
  const s = session('200x100');
  s.script('symmetry x\nrect 60 10 80 40 color=#000000');
  const im = s.img();
  assert.deepStrictEqual(s.px(im, 100, 30).slice(0, 3), [0, 0, 0]);
  assert.deepStrictEqual(s.px(im, 70, 30).slice(0, 3), [0, 0, 0]);
});

test('scales filter: deterministic neutral relief with visible structure, controllable by parameters', () => {
  const s = session('120x120', '#808080');
  s.script('layer new name=sc blend=overlay\nfilter scales size=20 amount=1 seed=3');
  const a = s.img();
  let lo = 255, hi = 0;
  for (let i = 0; i < a.data.length; i += 4) { lo = Math.min(lo, a.data[i]); hi = Math.max(hi, a.data[i]); }
  assert.ok(hi - lo > 40, 'relief has contrast ' + lo + '..' + hi);
  const t = session('120x120', '#808080');
  t.script('layer new name=sc blend=overlay\nfilter scales size=20 amount=1 seed=3');
  assert.deepStrictEqual([...t.img().data], [...a.data], 'same parameters -> identical pixels');
  const u = session('120x120', '#808080');
  u.script('layer new name=sc blend=overlay\nfilter scales size=20 amount=1 seed=4 vary=.4');
  assert.notDeepStrictEqual([...u.img().data], [...a.data], 'seed changes the per-scale variation');
  assert.strictEqual(s.ap('filter', 'scales', 'size=1').code, 0, 'a tiny size is clamped, not an error');
});

test('clipped symmetric painting exports a layered PSD', () => {
  const s = session('160x120', '#222222');
  s.script('symmetry x\nlayer new name=base\npolygon pts="30,20 80,20 80,100 30,100" color=#ccaa88\nlayer new name=shade blend=multiply clip=1\nbrush airbrush color=#664422 size=30\nstroke pts="40,30 40,90"');
  assert.strictEqual(s.ap('export', path.join(s.dir, 'x.psd')).code, 0);
  assert.strictEqual(fs.readFileSync(path.join(s.dir, 'x.psd')).toString('latin1', 0, 4), '8BPS');
});
