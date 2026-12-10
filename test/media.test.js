'use strict';
// 0.4: ArtRage-style traditional media + anime toolkit
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { decodePNG } = require('../src/png');
const P = require('../src/path');

const BIN = path.join(__dirname, '..', 'bin', 'apainty.js');
function session(size = '200x100', bg = 'none') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apt-m-'));
  const ap = (...args) => { const r = spawnSync(process.execPath, [BIN, '-p', path.join(dir, 'p'), ...args], { encoding: 'utf8', cwd: dir }); return { code: r.status, out: r.stdout, err: r.stderr }; };
  assert.strictEqual(ap('new', size, 'bg=' + bg).code, 0);
  const img = () => { const f = path.join(dir, 'o.png'); const r = ap('export', f); assert.strictEqual(r.code, 0, r.err); return decodePNG(fs.readFileSync(f)); };
  const px = (im, x, y) => { const o = (y * im.width + x) * 4; return [im.data[o], im.data[o + 1], im.data[o + 2], im.data[o + 3]]; };
  const run = (script) => { const r = ap('run', '-'); return r; };
  const script = (text) => { const f = path.join(dir, 's.apt'); fs.writeFileSync(f, text); const r = ap('run', f); assert.strictEqual(r.code, 0, r.out + r.err); return r; };
  return { dir, ap, img, px, script, run };
}
const diff = (a, b) => { let s = 0; for (let i = 0; i < a.data.length; i++) s += Math.abs(a.data[i] - b.data[i]); return s; };
const opaque = (im) => { let n = 0; for (let i = 3; i < im.data.length; i += 4) if (im.data[i] > 128) n++; return n; };

test('bristle oil: paints, keeps its colour, builds thickness, undo removes both', () => {
  const s = session();
  s.script('layer new name=p\nbrush artoil size=24 color=#ff0000\nstroke pts="20,50 100,50 180,50"');
  const im = s.img(), c = s.px(im, 100, 50);
  assert.ok(c[0] > 150 && c[1] < 90 && c[3] > 200, 'red paint at the stroke centre ' + c);
  assert.ok(/lit layers: L\d/.test(s.ap('light').out), 'painting thickness switches impasto lighting on for the layer');
  assert.strictEqual(s.ap('undo').code, 0);
  assert.strictEqual(s.px(s.img(), 100, 50)[3], 0, 'undo removes the paint');
  s.ap('redo');
  assert.ok(s.px(s.img(), 100, 50)[3] > 200, 'redo restores it (incl. thickness patch)');
});

test('bristles run dry: dry brush leaves gaps, a fully loaded brush does not', () => {
  const a = session('240x60', '#ffffff'), b = session('240x60', '#ffffff');
  a.script('layer new name=p\nbrush artdry size=30 color=#000000\nstroke pts="10,30 120,30 230,30"');
  b.script('layer new name=p\nbrush artoil size=30 color=#000000 dry=0 grain=0\nstroke pts="10,30 120,30 230,30"');
  const dark = (im) => { let n = 0, tot = 0; for (let y = 20; y < 40; y++) for (let x = 130; x < 220; x++) { tot++; if (im.data[(y * im.width + x) * 4] < 128) n++; } return n / tot; };
  const dry = dark(a.img()), full = dark(b.img());
  assert.ok(full > 0.85, 'loaded brush covers: ' + full);
  assert.ok(dry < 0.8 && dry > 0.02, 'dry brush is broken up: ' + dry);
});

test('impasto lighting is non-destructive and can be baked', () => {
  const s = session('160x80', '#e0e0e0');
  s.script('layer new name=p\nlight angle=135 elev=40 depth=2\nbrush artgloop size=22 color=#ffffff\nstroke pts="20,40 80,25 140,40"');
  const lit = s.img();
  s.ap('light', 'off');
  const flat = s.img();
  assert.ok(diff(lit, flat) > 2000, 'lit render differs from the unlit layer');
  s.ap('light', 'on');
  assert.ok(diff(s.img(), lit) === 0, 'toggling back restores the lit look exactly');
  assert.ok(/baked/.test(s.ap('light', 'bake').out));
  const baked = s.img();
  assert.ok(diff(baked, lit) < 200, 'baked pixels reproduce the lit look');
  assert.ok(/lit layers: none/.test(s.ap('light').out));
});

test('palette knife drags paint past the edge of a shape and levels thickness', () => {
  const s = session('160x100', '#ffffff');
  s.script('layer new name=p\ncolor #cc0000\nrect 20 30 60 40\nbrush artknife size=50 color=#000000\nstroke pts="40,50 100,50 150,50"');
  const im = s.img(), c = s.px(im, 110, 50);
  assert.ok(c[0] > c[2] + 60 && c[1] < 200, 'red smeared to the right of the rectangle: ' + c);
  assert.ok(s.px(im, 110, 90)[0] > 240, 'untouched paper stays white');
});

test('texture: shared canvas grain, schema validation, off', () => {
  const s = session('80x60', '#cccccc');
  assert.ok(/canvas texture canvas/.test(s.ap('texture', 'canvas', 'scale=3', 'depth=0.8').out));
  assert.ok(/lit layers: L1/.test(s.ap('light').out), 'background layer lit by the canvas bump');
  const withTex = s.img(), flatIm = (() => { const t = session('80x60', '#cccccc'); return t.img(); })();
  assert.ok(diff(withTex, flatIm) > 1000, 'canvas weave visible on the bare background');
  assert.ok(s.ap('texture', 'wood').code !== 0);
  assert.ok(/removed/.test(s.ap('texture', 'off').out));
});

test('watercolour granulation + blooms change the wash', () => {
  const a = session('160x80', '#ffffff'), b = session('160x80', '#ffffff');
  a.script('brush watercolor size=40 color=#2060c0\nstroke pts="20,40 80,35 140,40"');
  b.script('brush watercolor size=40 color=#2060c0 granul=1 bloom=1 grain=0.5\nstroke pts="20,40 80,35 140,40"');
  assert.ok(diff(a.img(), b.img()) > 5000);
});

test('celshade: crescent on the side away from the light, clipped multiply layer', () => {
  const s = session('120x80');
  s.script('layer new name=disc\ncolor #ffffff\nellipse 60 40 30 30\ncelshade dir=135 dist=8 steps=1 color=#606060');
  assert.ok(/Cel shade/.test(s.ap('layer', 'list').out));
  const im = s.img();
  assert.ok(s.px(im, 80, 60)[0] < 200, 'shadow bottom-right ' + s.px(im, 80, 60));
  assert.ok(s.px(im, 40, 20)[0] > 245, 'lit top-left stays white');
  assert.ok(s.px(im, 60, 40)[0] > 245, 'centre stays white');
  assert.strictEqual(s.px(im, 100, 60)[3] === 0 || s.px(im, 110, 75)[3] === 0, true, 'no shade outside the shape');
});

test('rimlight brightens the lit edge only', () => {
  const s = session('120x80');
  s.script('layer new name=disc\ncolor #404040\nellipse 60 40 30 30\nrimlight dir=45 dist=6 color=#ffffff');
  const im = s.img();
  assert.ok(s.px(im, 80, 20)[0] > s.px(im, 40, 60)[0] + 30, 'top-right edge lit: ' + s.px(im, 80, 20) + ' vs ' + s.px(im, 40, 60));
});

test('lineart: tint, weight (thicken / thin) and colorize from the fills', () => {
  const s = session('120x60');
  s.script('layer new name=fill\ncolor #f0c0a0\nrect 0 10 120 40\nlayer new name=line\nbrush pen size=3 color=#000000\nline "10,30 110,30"');
  const base = opaque(s.img());
  s.script('lineart tint color=#ff0000');
  const red = s.px(s.img(), 60, 30);
  assert.ok(red[0] > 200 && red[1] < 60, 'tinted ' + red);
  s.script('lineart colorize dark=0.5');
  const col = s.px(s.img(), 60, 30);
  assert.ok(col[0] < 160 && col[0] > col[2], 'line is a darker version of the skin fill: ' + col);
  const thick = (() => { s.script('lineart weight amount=2'); return s.img(); })();
  const rowCount = (im) => { let n = 0; for (let y = 0; y < 60; y++) if (im.data[(y * 120 + 60) * 4 + 3] > 0 && im.data[(y * 120 + 60) * 4] < 200) n++; return n; };
  const w1 = rowCount(thick);
  s.script('lineart weight amount=-2');
  assert.ok(rowCount(s.img()) < w1, 'thinning makes the line narrower than thickened one');
  assert.ok(base > 0);
});

test('eye: draws a recognisable eye, right eye is the exact mirror of the left', () => {
  const l = session('160x100'), r = session('160x100');
  l.script('eye 80,50 w=80 side=l tilt=0 color=#2080e0');
  r.script('eye 80,50 w=80 side=r tilt=0 color=#2080e0');
  const a = l.img(), b = r.img();
  assert.ok(opaque(a) > 1500, 'eye has area ' + opaque(a));
  let blue = 0, white = 0;
  for (let i = 0; i < a.data.length; i += 4) { if (a.data[i + 3] > 200 && a.data[i + 2] > a.data[i] + 60) blue++; if (a.data[i + 3] > 200 && a.data[i] > 235 && a.data[i + 1] > 235) white++; }
  assert.ok(blue > 300, 'iris colour present ' + blue);
  assert.ok(white > 30, 'sclera / highlights present ' + white);
  let mism = 0;
  for (let y = 0; y < 100; y++) for (let x = 0; x < 160; x++) { const p = s2(a, x, y), q = s2(b, 159 - x, y); if (Math.abs(p - q) > 3) mism++; }
  assert.ok(mism < 40, 'mirror image (centre x=80 -> 79.5 so up to 1px off): ' + mism);
  function s2(im, x, y) { return im.data[(y * im.width + x) * 4 + 3]; }
});

test('animesetup builds the clipped layer stack and selects maru', () => {
  const s = session('100x100', '#ffffff');
  const r = s.ap('animesetup');
  assert.strictEqual(r.code, 0, r.err);
  const list = s.ap('layer', 'list').out;
  for (const n of ['Flats', 'Shade', 'Lineart', 'Glow', 'Grade', 'Sketch']) assert.ok(list.includes(n), n);
  assert.ok(/Shade" pixel blend=multiply/.test(list));
});

test('pressure profile nuki: sharp entry, long exit', () => {
  const f = P.profile('nuki');
  assert.ok(f(0) < 0.2 && f(0.3) > 0.9 && f(0.7) < 0.75 && f(1) < 0.15);
  assert.ok(P.profile('swell')(0.5) > 0.95);
});

test('every example script has a JPG preview next to it', () => {
  const dir = path.join(__dirname, '..', 'examples');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.apt'))) {
    const j = path.join(dir, f.replace(/\.apt$/, '.jpg'));
    assert.ok(fs.existsSync(j), 'missing preview for ' + f);
    const head = fs.readFileSync(j).subarray(0, 3);
    assert.deepStrictEqual([...head], [0xff, 0xd8, 0xff], f + ' preview is a JPEG');
  }
});
