'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { encodePNG, decodePNG } = require('../src/png');
const { encodeJPEG } = require('../src/jpeg');
const { parseColor, mixPaint } = require('../src/color');
const { parsePoints, parseSvgPath, Stroke, catmull } = require('../src/path');
const { blendPixel } = require('../src/blend');
const { Doc } = require('../src/document');
const { rasterize, rectPoly, floodFill, curveLUT } = require('../src/raster');
const { tokenizeScript, Args } = require('../src/args');
const { packBits } = require('../src/psd');

const BIN = path.join(__dirname, '..', 'bin', 'apainty.js');
function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'apt-')); }
function ap(dir, ...args) {
  const r = spawnSync(process.execPath, [BIN, '-p', path.join(dir, 'p'), ...args], { encoding: 'utf8', cwd: dir });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
function pixel(file, x, y) { const i = decodePNG(fs.readFileSync(file)); const o = (y * i.width + x) * 4; return [i.data[o], i.data[o + 1], i.data[o + 2], i.data[o + 3]]; }

test('png encode/decode round trip', () => {
  const d = new Uint8Array(17 * 9 * 4).map((_, i) => (i * 37) & 255);
  const r = decodePNG(encodePNG(d, 17, 9, 4));
  assert.deepStrictEqual(Array.from(r.data), Array.from(d));
});
test('jpeg encoder emits SOI/EOI', () => {
  const j = encodeJPEG(new Uint8Array(16 * 16 * 4).fill(200), 16, 16, 80);
  assert.strictEqual(j[0], 0xff); assert.strictEqual(j[1], 0xd8); assert.strictEqual(j[j.length - 1], 0xd9);
});
test('colour parsing', () => {
  assert.deepStrictEqual(parseColor('#f80'), { r: 255, g: 136, b: 0, a: 1 });
  assert.strictEqual(parseColor('rgba(1,2,3,0.5)').a, 0.5);
  assert.throws(() => parseColor('nope'));
  assert.strictEqual(parseColor('@sky', { sky: '#000' }).r, 0);
});
test('RYB mixing: blue + yellow is green', () => {
  const m = mixPaint([0, 0, 255], [255, 255, 0], 0.5);
  assert.ok(m[1] > m[0] + 60 && m[1] > m[2] + 60, String(m));
});
test('point and path parsing', () => {
  assert.strictEqual(parsePoints('1,2 3,4,0.5').length, 2);
  assert.ok(Number.isNaN(parsePoints('1,2')[0].p));
  const s = parseSvgPath('M0 0 L10 0 L10 10 Z');
  assert.strictEqual(s[0].closed, true);
  const st = new Stroke(catmull(parsePoints('0,0 50,0 100,0')), {});
  assert.ok(Math.abs(st.total - 100) < 0.5);
});
test('multiply blend', () => {
  const dst = new Uint8ClampedArray([200, 100, 50, 255]);
  blendPixel(dst, 0, 128, 128, 128, 1, 'multiply');
  assert.ok(Math.abs(dst[0] - 100) <= 1 && Math.abs(dst[1] - 50) <= 1);
});
test('rasteriser area and flood fill', () => {
  const c = rasterize([rectPoly(2.5, 2.5, 10, 4, 0)], 32, 32);
  let s = 0; for (const v of c.data) s += v;
  assert.ok(Math.abs(s / 255 - 40) < 0.5);
  const img = new Uint8Array(10 * 10 * 4).fill(255);
  for (let y = 0; y < 10; y++) { const o = (y * 10 + 5) * 4; img[o] = img[o + 1] = img[o + 2] = 0; }
  const f = floodFill(img, 10, 10, 1, 1, 5, true, null);
  assert.strictEqual(f.w, 5);
});
test('curve LUT is monotone identity', () => {
  const l = curveLUT([[0, 0], [255, 255]]);
  assert.strictEqual(l[128], 128);
});
test('script tokenizer', () => {
  const c = tokenizeScript('a x="1 2" ; b y=3 // c\n// skip\nd');
  assert.deepStrictEqual(c.map((x) => x.tokens), [['a', 'x=1 2'], ['b', 'y=3'], ['d']]);
  const a = new Args(['k', 'foo=1', 'bar'], {});
  a.num('fooo', 0);
  assert.throws(() => a.finish(), /unknown parameter 'foo'/);
});
test('psd packbits', () => {
  assert.deepStrictEqual(Array.from(packBits(new Uint8Array([5, 5, 5, 5, 1, 2, 3]))), [253, 5, 2, 1, 2, 3]);
});
test('document undo/redo patches', () => {
  const dir = tmp();
  const d = Doc.create(path.join(dir, 'd'), 8, 8);
  const l = d.addLayer({ name: 'a' });
  d.begin('paint'); d.touch('L' + l.id, [0, 0, 4, 4]); d.pixels(l.id).fill(9, 0, 16); d.end();
  d.undo(1); assert.strictEqual(d.pixels(l.id)[0], 0);
  d.redo(1); assert.strictEqual(d.pixels(l.id)[0], 9);
});
test('CLI: paint, selection limits, undo, export (png/jpg/psd), errors', () => {
  const dir = tmp();
  assert.strictEqual(ap(dir, 'new', '120x80', 'bg=#ffffff').code, 0);
  let r = ap(dir, 'rect', '10', '10', '40', '30', 'fill=#ff0000');
  assert.strictEqual(r.code, 0, r.err);
  r = ap(dir, 'export', 'a.png');
  assert.deepStrictEqual(pixel(path.join(dir, 'a.png'), 20, 20), [255, 0, 0, 255]);
  // selection: only the selected half is filled
  ap(dir, 'select', 'rect', '60', '0', '30', '80');
  ap(dir, 'fill', 'color=#0000ff');
  ap(dir, 'export', 'b.png');
  assert.deepStrictEqual(pixel(path.join(dir, 'b.png'), 70, 40), [0, 0, 255, 255]);
  assert.deepStrictEqual(pixel(path.join(dir, 'b.png'), 100, 40), [255, 255, 255, 255]);
  // undo restores
  ap(dir, 'undo', '1');
  ap(dir, 'export', 'c.png');
  assert.deepStrictEqual(pixel(path.join(dir, 'c.png'), 70, 40), [255, 255, 255, 255]);
  assert.strictEqual(ap(dir, 'export', 'd.jpg').code, 0);
  assert.strictEqual(ap(dir, 'export', 'e.psd').code, 0);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'e.psd')).toString('latin1', 0, 4), '8BPS');
  r = ap(dir, 'stroke', 'pts=1,2', 'sizee=5');
  assert.strictEqual(r.code, 1); assert.match(r.err, /did you mean 'size'/);
  r = ap(dir, 'bogus');
  assert.strictEqual(r.code, 1); assert.match(r.err, /unknown command/);
});
test('CLI: brush stroke leaves paint; view maps coordinates; batch is atomic with --atomic', () => {
  const dir = tmp();
  ap(dir, 'new', '200x100', 'bg=#ffffff');
  let r = ap(dir, '-c', 'brush round size=10 color=#00aa00 ; stroke pts="20,50 100,50 180,50"');
  assert.strictEqual(r.code, 0, r.err);
  r = ap(dir, 'view', 'out=v.png', 'grid=0');
  assert.strictEqual(r.code, 0);
  assert.deepStrictEqual(pixel(path.join(dir, 'v.png'), 100, 50).slice(0, 3), [0, 170, 0]);
  r = ap(dir, '--atomic', '-c', 'rect 0 0 50 50 fill=red ; nosuchcmd');
  assert.strictEqual(r.code, 1);
  ap(dir, 'export', 'x.png');
  assert.deepStrictEqual(pixel(path.join(dir, 'x.png'), 10, 10), [255, 255, 255, 255]);
});
test('CLI: layers, clipping and masks composite correctly', () => {
  const dir = tmp();
  ap(dir, 'new', '60x60', 'bg=#ffffff');
  const script = ['layer new name=base', 'rect 10 10 30 30 fill=#0000ff', 'layer new name=clip clip=1', 'fill color=#ff0000', 'layer new name=m', 'fill color=#00ff00', 'mask add black', 'select rect 0 0 20 60', 'fill color=white mask=1', 'select none'].join('\n');
  const r = ap(dir, '-c', script);
  assert.strictEqual(r.code, 0, r.err);
  ap(dir, 'export', 'o.png');
  const f = path.join(dir, 'o.png');
  assert.deepStrictEqual(pixel(f, 30, 30).slice(0, 3), [255, 0, 0]); // clipped red over blue rect
  assert.deepStrictEqual(pixel(f, 50, 50).slice(0, 3), [255, 255, 255]); // red clipped away outside the base
  assert.deepStrictEqual(pixel(f, 5, 55).slice(0, 3), [0, 255, 0]); // green visible where mask is white
});

test('CLI: enum brush params validate, eraser mode erases, help renders', () => {
  const dir = tmp();
  ap(dir, 'new', '80x40', 'bg=none');
  assert.strictEqual(ap(dir, 'rect', '0', '0', '80', '40', 'fill=#ff0000').code, 0);
  let r = ap(dir, 'stroke', 'pts=0,20 80,20', 'brush=round', 'mode=erase', 'size=10');
  assert.strictEqual(r.code, 0, r.err);
  ap(dir, 'export', 'a.png');
  assert.strictEqual(pixel(path.join(dir, 'a.png'), 40, 20)[3], 0);
  assert.strictEqual(pixel(path.join(dir, 'a.png'), 40, 2)[3], 255);
  r = ap(dir, 'stroke', 'pts=0,20 80,20', 'mode=bogus');
  assert.strictEqual(r.code, 1); assert.match(r.err, /mode/);
  r = ap(dir, 'help', 'brushes');
  assert.strictEqual(r.code, 0); assert.match(r.out, /watercolor/); assert.match(r.out, /hardness/);
});
test('example script renders without errors', () => {
  const dir = tmp();
  ap(dir, 'new', '1200x800', 'bg=#10131f');
  const r = ap(dir, 'run', path.join(__dirname, '..', 'examples', 'sunset.apt'));
  assert.strictEqual(r.code, 0, r.err);
});

test('CLI: new refuses to overwrite an existing project without force=1', () => {
  const dir = tmp();
  assert.strictEqual(ap(dir, 'new', '20x20').code, 0);
  const r = ap(dir, 'new', '30x30');
  assert.strictEqual(r.code, 1); assert.match(r.err, /refusing to overwrite/);
  assert.strictEqual(ap(dir, 'new', '30x30', 'force=1').code, 0);
});
