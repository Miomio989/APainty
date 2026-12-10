'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { decodePNG } = require('../src/png');

const BIN = path.join(__dirname, '..', 'bin', 'apainty.js');
function session(size = '120x80', bg = 'none') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apt-'));
  const ap = (...args) => { const r = spawnSync(process.execPath, [BIN, '-p', path.join(dir, 'p'), ...args], { encoding: 'utf8', cwd: dir }); return { code: r.status, out: r.stdout, err: r.stderr }; };
  assert.strictEqual(ap('new', size, 'bg=' + bg).code, 0);
  const img = () => { const f = path.join(dir, 'o.png'); const r = ap('export', f); assert.strictEqual(r.code, 0, r.err); return decodePNG(fs.readFileSync(f)); };
  const px = (im, x, y) => { const o = (y * im.width + x) * 4; return [im.data[o], im.data[o + 1], im.data[o + 2], im.data[o + 3]]; };
  return { dir, ap, img, px };
}
const ok = (r, m) => assert.strictEqual(r.code, 0, (m || '') + ' ' + r.err);

test('quickshape snaps rough input to clean geometry', () => {
  const s = session('200x160');
  const circ = Array.from({ length: 36 }, (_, i) => `${Math.round(100 + 50 * Math.cos((i / 36) * 6.1) + Math.sin(i * 7) * 2)},${Math.round(80 + 48 * Math.sin((i / 36) * 6.1) + Math.cos(i * 5) * 2)}`).join(' ');
  const r = s.ap('quickshape', 'pts=' + circ, 'size=4', 'hardness=1'); ok(r);
  assert.match(r.out, /circle r=5\d/);
  const im = s.img(); assert.ok(s.px(im, 147, 80)[3] > 100 && s.px(im, 100, 30)[3] > 100 && s.px(im, 100, 80)[3] === 0);
  assert.match(s.ap('quickshape', 'pts=10,10 80,14 150,9 200,12').out, /line/);
  assert.match(s.ap('quickshape', 'pts=10,10 100,12 100,100 12,98 9,12').out, /rectangle|polygon/);
  assert.match(s.ap('quickshape', 'pts=10,10 100,12 55,100 12,12', 'kind=triangle').out, /triangle|polygon/);
});
test('drawing guide: assisted drawing straightens strokes; overlay renders; symmetry-free', () => {
  const s = session('160x100');
  ok(s.ap('guide', 'grid', 'size=20', 'assist=1'));
  ok(s.ap('stroke', 'pts=10,20 140,30', 'size=3', 'hardness=1', 'curve=0'));
  const im = s.img();
  assert.ok(s.px(im, 140, 20)[3] > 100, 'snapped horizontal'); assert.strictEqual(s.px(im, 140, 30)[3], 0);
  ok(s.ap('stroke', 'pts=30,50 100,80', 'assist=0', 'size=3', 'hardness=1', 'curve=0'));
  assert.ok(s.px(s.img(), 100, 80)[3] > 100, 'assist=0 keeps free line');
  ok(s.ap('view', 'guide=1', 'out=' + path.join(s.dir, 'v.png')));
  ok(s.ap('guide', 'persp', 'vp=80,10 200,50')); ok(s.ap('guide', 'iso', 'size=30')); ok(s.ap('view', 'guide=1', 'out=' + path.join(s.dir, 'v.png')));
  ok(s.ap('guide', 'off')); assert.match(s.ap('guide').out, /no guide/);
  assert.strictEqual(s.ap('guide', 'persp').code, 1);
});
test('harmony, histogram, text', () => {
  const s = session('120x60', '#808080');
  const h = s.ap('harmony', 'base=#ff0000', 'scheme=triadic', 'save=tri'); ok(h); assert.match(h.out, /#00ff00|#00ff01|#01ff00/i); ok(s.ap('color', '@tri2'));
  assert.strictEqual(s.ap('harmony', 'scheme=bogus').code, 1);
  const hist = s.ap('histogram'); ok(hist); assert.match(hist.out, /mean luma=128/);
  ok(s.ap('layer', 'new')); ok(s.ap('text', 'HI 5', '10', '10', 'size=21', 'color=#fff'));
  const im = s.img(); let lit = 0; for (let y = 10; y < 31; y++) for (let x = 10; x < 70; x++) if (s.px(im, x, y)[0] > 230) lit++;
  assert.ok(lit > 120, 'text pixels ' + lit);
});
test('selections: save/load, copy and cut to new layer', () => {
  const s = session('100x60');
  ok(s.ap('dot', '30,30', 'size=20', 'hardness=1', 'color=#f00'));
  ok(s.ap('select', 'rect', '20', '20', '20', '20')); ok(s.ap('select', 'save', 'box')); ok(s.ap('select', 'none'));
  assert.match(s.ap('select', 'saved').out, /box/);
  assert.match(s.ap('select', 'load', 'box').out, /selection bbox=20,20,20,20/);
  const c = s.ap('cut'); ok(c); assert.match(c.out, /cut selection to new layer/);
  assert.match(s.ap('layer', 'list').out, /cut/);
  const nid = /new layer (L\d+)/.exec(c.out)[1]; ok(s.ap('layer', 'hide', nid));
  assert.strictEqual(s.px(s.img(), 30, 30)[3], 0, 'cut removed pixels from the source layer');
  ok(s.ap('layer', 'show', nid)); assert.ok(s.px(s.img(), 30, 30)[3] > 200, 'new layer holds the pixels');
  assert.strictEqual(s.ap('select', 'load', 'nope').code, 1);
});
test('reference layer + ColorDrop with gap closing', () => {
  const s = session('100x100', '#ffffff');
  ok(s.ap('layer', 'new', 'name=lines'));
  ok(s.ap('ellipse', '50', '50', '30', 'stroke=#000', 'sw=3'));
  ok(s.ap('stroke', 'pts=80,50 83,50', 'brush=eraser', 'size=6', 'curve=0')); // gap in the outline
  ok(s.ap('layer', 'set', 'lines', 'ref=1'));
  ok(s.ap('layer', 'new', 'name=colour'));
  let r = s.ap('colordrop', '50,50', 'color=#00f', 'tol=10', 'grow=0'); ok(r);
  const leak = s.px(s.img(), 5, 5); assert.ok(leak[2] > 200 && leak[0] < 50, 'without gap=: leaks outside');
  ok(s.ap('undo'));
  r = s.ap('colordrop', '50,50', 'color=#00f', 'gap=4', 'grow=0'); ok(r);
  const im = s.img();
  assert.ok(s.px(im, 50, 50)[2] > 200 && s.px(im, 50, 50)[0] < 50, 'inside filled'); assert.ok(s.px(im, 5, 5)[0] > 200, 'outside stays white');
});
test('canvas flip/rotate and warp', () => {
  const s = session('40x20');
  ok(s.ap('dot', '10,5', 'size=3', 'hardness=1', 'color=#f00'));
  ok(s.ap('canvas', 'rotate=90')); let im = s.img(); assert.deepStrictEqual([im.width, im.height], [20, 40]); assert.ok(s.px(im, 14, 10)[3] > 200);
  ok(s.ap('canvas', 'flip=h')); im = s.img(); assert.ok(s.px(im, 5, 10)[3] > 200);
  assert.strictEqual(s.ap('canvas').code, 1);
  const w = session('100x60');
  ok(w.ap('dot', '30,30', 'size=12', 'hardness=1', 'color=#f00'));
  ok(w.ap('warp', 'pins=30,30>60,30', 'radius=40'));
  assert.ok(w.px(w.img(), 58, 30)[3] > 150 && w.px(w.img(), 30, 30)[3] < 120, 'content dragged by the pin');
  assert.strictEqual(w.ap('warp', 'pins=bad').code, 1);
});
