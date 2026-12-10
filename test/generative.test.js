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
  const img = () => { const f = path.join(dir, 'o.png'); assert.strictEqual(ap('export', f).code, 0); return decodePNG(fs.readFileSync(f)); };
  const px = (im, x, y) => { const o = (y * im.width + x) * 4; return [im.data[o], im.data[o + 1], im.data[o + 2], im.data[o + 3]]; };
  const cover = (im) => { let n = 0; for (let i = 3; i < im.data.length; i += 4) if (im.data[i] > 128) n++; return n; };
  return { ap, img, px, cover };
}
const ok = (r, m) => assert.strictEqual(r.code, 0, (m || '') + ' ' + r.err);

test('generate: every type draws, is deterministic per seed, and respects the selection', () => {
  for (const args of [['flow', 'n=40', 'len=60'], ['hatch', 'dir=30', 'gap=10', 'cross=1'], ['stipple', 'n=80'], ['spiral', 'turns=3'], ['rings', 'n=4']]) {
    const s = session('140x100'); const r = s.ap('generate', ...args, 'size=3', 'hardness=1', 'color=#f00'); ok(r, args[0]);
    assert.ok(s.cover(s.img()) > 30, args[0] + ' drew');
  }
  const a = session('100x80'), b = session('100x80');
  for (const s of [a, b]) ok(s.ap('generate', 'flow', 'n=30', 'seed=5', 'size=3'));
  assert.deepStrictEqual(Buffer.from(a.img().data), Buffer.from(b.img().data));
  const c = session('100x80'); ok(c.ap('select', 'rect', '0', '0', '40', '80')); ok(c.ap('generate', 'hatch', 'gap=6', 'size=2', 'hardness=1'));
  const im = c.img(); assert.ok(c.px(im, 20, 40)[3] > 0 || c.px(im, 20, 41)[3] > 0 || c.cover(im) > 0); assert.strictEqual(c.px(im, 80, 40)[3], 0);
  assert.strictEqual(session().ap('generate', 'nope').code, 1);
});
test('generate stipple follows the darkness of a source layer; controllers apply per stroke', () => {
  const s = session('120x60', '#ffffff');
  ok(s.ap('layer', 'new', 'name=dark')); ok(s.ap('rect', '0', '0', '60', '60', 'fill=#000')); ok(s.ap('layer', 'set', 'dark', 'visible=0'));
  ok(s.ap('layer', 'new', 'name=dots')); ok(s.ap('generate', 'stipple', 'n=300', 'from=dark', 'size=3', 'hardness=1', 'color=#f00'));
  const im = s.img(); let left = 0, right = 0;
  for (let y = 0; y < 60; y++) for (let x = 0; x < 120; x++) if (s.px(im, x, y)[0] > 200 && s.px(im, x, y)[1] < 60) { if (x < 60) left++; else right++; }
  assert.ok(left > 50 && right < 30, `${left}/${right}`);
  ok(s.ap('generate', 'flow', 'n=10', 'cgrad=#f00 #00f', 'ctl.size=base*(0.5+t)', 'size=4'));
});
test('tile, offset', () => {
  const s = session('80x40');
  ok(s.ap('rect', '0', '0', '10', '10', 'fill=#f00')); ok(s.ap('rect', '10', '0', '10', '10', 'fill=#00f'));
  ok(s.ap('tile', 'from=0,0,20,10', 'to=0,0,80,40'));
  let im = s.img(); assert.deepStrictEqual(s.px(im, 65, 25).slice(0, 3), [255, 0, 0]); assert.deepStrictEqual(s.px(im, 75, 35).slice(0, 3), [0, 0, 255]);
  ok(s.ap('tile', 'from=0,0,20,10', 'mirror=1')); im = s.img(); assert.deepStrictEqual(s.px(im, 34, 5).slice(0, 3), [255, 0, 0]); assert.deepStrictEqual(s.px(im, 25, 5).slice(0, 3), [0, 0, 255]);
  const o = session('80x40'); ok(o.ap('rect', '0', '0', '10', '10', 'fill=#f00')); ok(o.ap('rect', '10', '0', '10', '10', 'fill=#00f')); ok(o.ap('offset', '5', '0'));
  im = o.img(); assert.deepStrictEqual(o.px(im, 7, 5).slice(0, 3), [255, 0, 0]); assert.deepStrictEqual(o.px(im, 17, 5).slice(0, 3), [0, 0, 255]); assert.strictEqual(o.px(im, 3, 5)[3], 0);
  assert.strictEqual(s.ap('offset', 'x').code, 1);
});
