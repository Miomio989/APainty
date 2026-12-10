'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { decodePNG } = require('../src/png');
const R = require('../src/raster');

const BIN = path.join(__dirname, '..', 'bin', 'apainty.js');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'apt-'));
const ap = (dir, ...args) => { const r = spawnSync(process.execPath, [BIN, '-p', path.join(dir, 'p'), ...args], { encoding: 'utf8', cwd: dir }); return { code: r.status, out: r.stdout, err: r.stderr }; };
const px = (dir, f, x, y) => { const i = decodePNG(fs.readFileSync(path.join(dir, f))); const o = (y * i.width + x) * 4; return Array.from(i.data.subarray(o, o + 4)); };

test('warpQuad with the identity quad reproduces the image; a shrunk quad clips and moves content', () => {
  const W = 40, H = 30, src = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) { src[i * 4] = (i % W) * 6; src[i * 4 + 1] = 90; src[i * 4 + 2] = 200; src[i * 4 + 3] = 255; }
  const same = R.warpQuad(src, W, H, [0, 0, W, H], [[0, 0], [W, 0], [W, H], [0, H]]);
  let err = 0; for (let i = 0; i < W * H * 4; i++) err = Math.max(err, Math.abs(same[i] - src[i]));
  assert.ok(err <= 7, 'identity warp max error ' + err);
  const small = R.warpQuad(src, W, H, [0, 0, W, H], [[10, 10], [30, 10], [30, 20], [10, 20]]);
  assert.strictEqual(small[(2 * W + 2) * 4 + 3], 0); assert.strictEqual(small[(15 * W + 20) * 4 + 3], 255);
  assert.throws(() => R.warpQuad(src, W, H, [0, 0, W, H], [[0, 0], [10, 0], [20, 0], [30, 0]]), /degenerate/);
});
test('CLI: transform quad= / skew= and filters clouds / vignette', () => {
  const dir = tmp(); ap(dir, 'new', '120x80', 'bg=#ffffff');
  let r = ap(dir, 'run', '-'); // empty stdin script is a no-op
  assert.strictEqual(ap(dir, 'rect', '20', '20', '40', '30', 'fill=#ff0000').code, 0);
  r = ap(dir, 'transform', 'quad=60,10 110,20 100,70 50,60', 'from=20,20,40,30');
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(ap(dir, 'view', 'out=v.png', 'grid=0', 'rulers=0', 'zoom=1', 'max=120').code, 0);
  assert.ok(px(dir, 'v.png', 80, 40)[0] > 200 && px(dir, 'v.png', 80, 40)[1] < 60, 'warped red patch at its new place');
  assert.deepStrictEqual(px(dir, 'v.png', 30, 30).slice(0, 3), [255, 255, 255]);
  r = ap(dir, 'transform', 'quad=1,1 2,2');
  assert.strictEqual(r.code, 1); assert.match(r.err, /4 corner points/);
  r = ap(dir, 'transform', 'skew=20,0');
  assert.strictEqual(r.code, 0, r.err);
  r = ap(dir, 'transform', 'skew=90');
  assert.strictEqual(r.code, 1); assert.match(r.err, /skew/);
  r = ap(dir, 'layer', 'new', 'name=fx');
  assert.strictEqual(ap(dir, 'filter', 'clouds', 'scale=20', 'stops=#000 #fff', 'seed=3').code, 0);
  assert.strictEqual(ap(dir, 'export', 'c.png').code, 0);
  const a = px(dir, 'c.png', 5, 5), b = px(dir, 'c.png', 60, 40), c = px(dir, 'c.png', 100, 70);
  assert.ok(new Set([a[0], b[0], c[0]]).size > 1, 'clouds vary spatially');
  ap(dir, 'layer', 'clear'); // fresh transparent layer for the vignette
  assert.strictEqual(ap(dir, 'filter', 'vignette', 'amount=1', 'radius=0', 'softness=0.5', 'color=#000').code, 0);
  ap(dir, 'export', 'vig.png', 'layers=' + 'fx');
  assert.ok(px(dir, 'vig.png', 60, 40)[3] < px(dir, 'vig.png', 1, 1)[3], 'vignette is stronger at the corner than at the centre');
});
test('CLI: saved brushes persist across calls, derive from each other and are validated', () => {
  const dir = tmp(); ap(dir, 'new', '100x60');
  let r = ap(dir, 'brush', 'oil', 'size=40', 'relief=0.9');
  assert.strictEqual(r.code, 0, r.err);
  r = ap(dir, 'brush', 'save', 'myoil', 'tone=0.8');
  assert.strictEqual(r.code, 0, r.err); assert.match(r.out, /saved as 'myoil'/);
  ap(dir, 'brush', 'round');
  r = ap(dir, 'brush', 'myoil');
  assert.match(r.out, /brush myoil size=40/);
  r = ap(dir, 'brush', 'save', 'myoil2', 'size=22');
  assert.match(r.out, /base=oil/);
  r = ap(dir, 'brush', 'list'); assert.match(r.out, /myoil\(base=oil/); assert.match(r.out, /myoil2/);
  r = ap(dir, 'stroke', 'brush=myoil2', 'pts=5,5 90,40 60,10', 'color=#336699');
  assert.strictEqual(r.code, 0, r.err); assert.match(r.out, /brush=myoil2/);
  r = ap(dir, 'brush', 'save', 'oil'); assert.strictEqual(r.code, 1); assert.match(r.err, /built-in/);
  r = ap(dir, 'brush', 'save', 'bad!name'); assert.strictEqual(r.code, 1);
  r = ap(dir, 'brush', 'del', 'myoil2'); assert.strictEqual(r.code, 0, r.err);
  r = ap(dir, 'brush', 'myoil2'); assert.strictEqual(r.code, 1); assert.match(r.err, /unknown brush/);
});

test('still-life example renders (clip masks, symmetry, oil strokes) and exports a layered PSD', () => {
  const dir = tmp();
  assert.strictEqual(ap(dir, 'new', '900x700', 'bg=#222222').code, 0);
  const r = ap(dir, 'run', path.join(__dirname, '..', 'examples', 'stilllife.apt'));
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(ap(dir, 'export', 'sl.psd').code, 0);
  const psd = fs.readFileSync(path.join(dir, 'sl.psd'));
  assert.strictEqual(psd.toString('latin1', 0, 4), '8BPS');
});
