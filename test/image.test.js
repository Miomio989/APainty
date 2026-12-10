'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { decodeJPEG } = require('../src/jpegdec');
const { encodeJPEG } = require('../src/jpeg');
const { decodePNG } = require('../src/png');
const { decodeImage, sniff } = require('../src/image');

const FX = path.join(__dirname, 'fixtures'), BIN = path.join(__dirname, '..', 'bin', 'apainty.js');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'apt-'));
const ap = (dir, ...args) => { const r = spawnSync(process.execPath, [BIN, '-p', path.join(dir, 'p'), ...args], { encoding: 'utf8', cwd: dir }); return { code: r.status, out: r.stdout, err: r.stderr }; };
const mae = (img, rgb) => { let s = 0; for (let i = 0; i < img.width * img.height; i++) for (let c = 0; c < 3; c++) s += Math.abs(img.data[i * 4 + c] - rgb[i * 3 + c]); return s / (img.width * img.height * 3); };

for (const name of ['baseline', 'progressive420', 'gray_progressive', 'cmyk']) {
  test(`jpeg decoder matches libjpeg reference: ${name}`, () => {
    const img = decodeJPEG(fs.readFileSync(path.join(FX, name + '.jpg')));
    assert.strictEqual(img.width, 45); assert.strictEqual(img.height, 29);
    const err = mae(img, fs.readFileSync(path.join(FX, name + '.rgb')));
    assert.ok(err < 2, `mean abs error ${err}`);
  });
}
test('jpeg encode -> decode round trip stays close', () => {
  const W = 32, H = 24, src = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) { src[i * 4] = (i % W) * 7; src[i * 4 + 1] = 120; src[i * 4 + 2] = 255 - (i % W) * 5; src[i * 4 + 3] = 255; }
  const back = decodeJPEG(encodeJPEG(src, W, H, 95));
  assert.strictEqual(back.width, W);
  let s = 0; for (let i = 0; i < W * H * 4; i++) if (i % 4 !== 3) s += Math.abs(back.data[i] - src[i]);
  assert.ok(s / (W * H * 3) < 6);
});
test('truncated jpeg decodes partially, garbage is rejected cleanly', () => {
  const b = fs.readFileSync(path.join(FX, 'progressive420.jpg'));
  assert.doesNotThrow(() => decodeJPEG(b.subarray(0, b.length >> 1)));
  assert.throws(() => decodeImage(Buffer.from('hello world, definitely not an image'), 'x.txt'), /not a PNG or JPEG/);
  assert.strictEqual(sniff(b), 'jpeg');
});
test('CLI: open and import accept JPEG; bad paths give clean errors', () => {
  const dir = tmp(), jpg = path.join(FX, 'baseline.jpg');
  let r = ap(dir, 'open', jpg);
  assert.strictEqual(r.code, 0, r.err); assert.match(r.out, /45x29/);
  r = ap(dir, 'import', jpg, 'fit=1');
  assert.strictEqual(r.code, 0, r.err); assert.match(r.out, /imported baseline\.jpg/);
  ap(dir, 'export', 'o.png');
  assert.strictEqual(decodePNG(fs.readFileSync(path.join(dir, 'o.png'))).width, 45);
  r = ap(dir, 'import', path.join(dir, 'missing.png'));
  assert.strictEqual(r.code, 1); assert.match(r.err, /cannot read image/); assert.doesNotMatch(r.err, /internal error/);
  r = ap(dir, 'run', path.join(dir, 'missing.apt'));
  assert.strictEqual(r.code, 1); assert.match(r.err, /cannot read script/);
});
test('CLI: absurd coordinates are rejected instead of hanging', () => {
  const dir = tmp(); ap(dir, 'new', '64x64');
  let r = ap(dir, 'stroke', 'pts=1e9,1e9 2e9,3e9 5,5');
  assert.strictEqual(r.code, 1); assert.match(r.err, /out of range/);
  r = ap(dir, 'stroke', 'd=M0 0 L 1e9 1e9');
  assert.strictEqual(r.code, 1); assert.match(r.err, /out of range/);
});
