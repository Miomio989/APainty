'use strict';
// 0.6: volumetric form shading (`form`) - distance transform, local thickness, lighting, layer output
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { decodePNG } = require('../src/png');
const { insideDistance, maxFilter } = require('../src/form');

const BIN = path.join(__dirname, '..', 'bin', 'apainty.js');
function session(size = '200x200', bg = '#c8d0d8') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apt-f-'));
  const ap = (...args) => { const r = spawnSync(process.execPath, [BIN, '-p', path.join(dir, 'p'), ...args], { encoding: 'utf8', cwd: dir }); return { code: r.status, out: r.stdout, err: r.stderr }; };
  assert.strictEqual(ap('new', size, 'bg=' + bg).code, 0);
  const img = () => { const f = path.join(dir, 'o.png'); const r = ap('export', f); assert.strictEqual(r.code, 0, r.err); return decodePNG(fs.readFileSync(f)); };
  const px = (im, x, y) => { const o = (y * im.width + x) * 4; return [im.data[o], im.data[o + 1], im.data[o + 2], im.data[o + 3]]; };
  const script = (text) => { const f = path.join(dir, 's.apt'); fs.writeFileSync(f, text); const r = ap('run', f); assert.strictEqual(r.code, 0, r.out + r.err); return r; };
  return { dir, ap, img, px, script };
}
const lum = (c) => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];

test('insideDistance equals the brute-force Euclidean distance; the canvas border is not an edge', () => {
  const w = 23, h = 17, inside = new Uint8Array(w * h);
  let s = 7; const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) inside[y * w + x] = rnd() < 0.8 ? 1 : 0;
  const d = insideDistance(inside, w, h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let best = Infinity;
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) if (!inside[j * w + i]) best = Math.min(best, Math.hypot(i - x, j - y));
    if (!inside[y * w + x]) assert.strictEqual(d[y * w + x], 0);
    else assert.ok(Math.abs(d[y * w + x] - best) < 1e-3, `(${x},${y}) ${d[y * w + x]} vs ${best}`);
  }
  const all = insideDistance(new Uint8Array(25).fill(1), 5, 5);
  assert.ok(all.every((v) => v > 1000), 'a fully covered canvas has no edge');
});

test('maxFilter is a square sliding maximum', () => {
  const w = 9, h = 7, a = new Float32Array(w * h); a[3 * w + 4] = 5; a[0] = 2;
  const m = maxFilter(a, w, h, 2);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let best = 0; for (let j = Math.max(0, y - 2); j <= Math.min(h - 1, y + 2); j++) for (let i = Math.max(0, x - 2); i <= Math.min(w - 1, x + 2); i++) best = Math.max(best, a[j * w + i]);
    assert.strictEqual(m[y * w + x], best);
  }
});

test('form: sphere is lit top-left and shaded bottom-right, nothing leaks outside, undo removes the layers', () => {
  const s = session();
  s.script('layer new name=Ball\nellipse 100 100 80 80 fill=#d8443a');
  const flat = s.img();
  const r = s.ap('form', 'round=80');
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.ok(/L\d+ shade, L\d+ light/.test(r.out), r.out);
  const im = s.img();
  assert.ok(lum(s.px(im, 70, 70)) > lum(s.px(flat, 70, 70)) + 6, 'lit side is lighter than the flat colour');
  assert.ok(lum(s.px(im, 150, 150)) < lum(s.px(flat, 150, 150)) - 25, 'shadow side is darker');
  assert.deepStrictEqual(s.px(im, 10, 10), s.px(flat, 10, 10), 'background untouched (layers are clipped to the shape)');
  assert.deepStrictEqual(s.px(im, 190, 100), s.px(flat, 190, 100));
  assert.ok(/Form shade/.test(s.ap('layer', 'list').out));
  assert.strictEqual(s.ap('undo').code, 0);
  assert.ok(!/Form shade|Form light/.test(s.ap('layer', 'list').out), 'one undo step removes every form layer');
  assert.deepStrictEqual(s.px(s.img(), 70, 70), s.px(flat, 70, 70));
});

test('form: light direction follows dir= (light from the right lights the right side)', () => {
  const s = session();
  s.script('layer new name=Ball\nellipse 100 100 80 80 fill=#40a060');
  const flat = s.img();
  s.ap('form', 'round=80', 'dir=0', 'elev=35');
  const im = s.img();
  assert.ok(lum(s.px(im, 150, 100)) > lum(s.px(im, 50, 100)) + 20, 'right side lighter than the left');
  assert.ok(lum(s.px(im, 50, 100)) < lum(s.px(flat, 50, 100)) - 10);
});

test('form: thin shapes become round tubes (local thickness) while thick ones keep a flatter top', () => {
  const s = session('300x200');
  s.script('layer new name=Strand\nrect 20 40 260 24 r=12 fill=#e0b040\nlayer new name=Slab\nrect 20 90 260 100 r=10 fill=#e0b040');
  s.ap('form', 'layer=Strand', 'round=60', 'elev=35', 'edge=0');
  s.ap('form', 'layer=Slab', 'round=14', 'elev=35', 'edge=0');
  const im = s.img();
  const top = lum(s.px(im, 150, 44)), bottom = lum(s.px(im, 150, 60));
  assert.ok(top - bottom > 25, `the 24px strand is shaded across its width (${top} vs ${bottom})`);
  const mid1 = lum(s.px(im, 150, 130)), mid2 = lum(s.px(im, 150, 150));
  assert.ok(Math.abs(mid1 - mid2) < 6, `the middle of the slab stays flat (${mid1} vs ${mid2})`);
});

test('form: steps= makes hard bands, spec= adds a highlight layer, src= unites silhouettes, errors are clean', () => {
  const s = session();
  s.script('layer new name=Ball\nellipse 100 100 80 80 fill=#4060d0');
  const smooth = s.ap('form', 'round=80', 'name=S');
  assert.strictEqual(smooth.code, 0);
  s.ap('undo');
  const r = s.ap('form', 'round=80', 'steps=2', 'spec=0.8');
  assert.ok(/2 bands/.test(r.out) && /spec/.test(r.out), r.out);
  const im = s.img();
  const levels = new Set(); for (let x = 30; x <= 170; x += 2) levels.add(Math.round(lum(s.px(im, x, 100)) / 8));
  assert.ok(levels.size >= 3, 'bands + highlight produce several tones');
  s.script('layer new name=Empty');
  const e = s.ap('form', 'layer=Empty');
  assert.notStrictEqual(e.code, 0); assert.ok(/empty/.test(e.err + e.out));
  const t = s.ap('form', 'layer=Ball', 'rond=3');
  assert.notStrictEqual(t.code, 0); assert.ok(/did you mean 'round'/.test(t.err + t.out));
  assert.notStrictEqual(s.ap('form', 'layer=Ball', 'parts=glow').code, 0);
  const u = s.ap('form', 'layer=Ball', 'src=Ball,Background', 'round=30');
  assert.strictEqual(u.code, 0, u.out + u.err);
});

test('form: result does not depend on canvas size or position (works on the padded bounding box only)', () => {
  const a = session('260x260'), b = session('600x500');
  const run = (s, cx, cy) => { s.script(`layer new name=Ball\nellipse ${cx} ${cy} 60 50 fill=#d8443a\nform round=60 spec=.5 steps=0`); return s.img(); };
  const ia = run(a, 100, 100), ib = run(b, 300, 250);
  for (let y = 30; y < 170; y += 3) for (let x = 20; x < 180; x += 3) {
    const pa = a.px(ia, x, y), pb = b.px(ib, x + 200, y + 150);
    for (let k = 0; k < 3; k++) assert.ok(Math.abs(pa[k] - pb[k]) <= 1, `pixel ${x},${y} channel ${k}: ${pa[k]} vs ${pb[k]}`);
  }
});

test('form: a shape cut off by the canvas border is not rounded off there (only real silhouette edges turn away)', () => {
  const s = session();
  s.script('layer new name=Slab\nrect -40 -40 140 140 fill=#40a060');
  const flat = s.img();
  s.ap('form', 'round=50', 'elev=40', 'edge=0.3');
  const im = s.img();
  const d = (x, y) => Math.abs(lum(s.px(im, x, y)) - lum(s.px(flat, x, y)));
  assert.ok(d(1, 50) < 4 && d(50, 1) < 4, 'border pixels stay flat');
  assert.ok(d(97, 50) > 15 || d(50, 97) > 15, 'the real edge (bottom/right) is shaded');
});
