'use strict';
// 0.7: procedural strands, cast shadows, depth of field, subsurface scattering in `form`
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { decodePNG } = require('../src/png');
const { densify, parsePoints } = require('../src/strands');

const BIN = path.join(__dirname, '..', 'bin', 'apainty.js');
function session(size = '240x200', bg = '#c8d0d8') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apt-s-'));
  const ap = (...args) => { const r = spawnSync(process.execPath, [BIN, '-p', path.join(dir, 'p'), ...args], { encoding: 'utf8', cwd: dir }); return { code: r.status, out: r.stdout, err: r.stderr }; };
  assert.strictEqual(ap('new', size, 'bg=' + bg).code, 0);
  const img = () => { const f = path.join(dir, 'o.png'); const r = ap('export', f); assert.strictEqual(r.code, 0, r.err); return decodePNG(fs.readFileSync(f)); };
  const px = (im, x, y) => { const o = (y * im.width + x) * 4; return [im.data[o], im.data[o + 1], im.data[o + 2], im.data[o + 3]]; };
  const script = (text) => { const f = path.join(dir, 's.apt'); fs.writeFileSync(f, text); const r = ap('run', f); assert.strictEqual(r.code, 0, r.out + r.err); return r; };
  return { dir, ap, img, px, script };
}
const HAIR = 'layer new name=Hair\nellipse 120,100 90 70 fill=#c89a3c\n';
const STR = 'strands layer=Hair guides="60,100 120,60 180,100|80,150 120,110 160,150" count=90 spread=20 seed=';

test('densify: Catmull-Rom passes through its points, arc length is cumulative, normals are unit', () => {
  const d = densify(parsePoints('0,0 50,0 100,40', 't'), 1.2);
  assert.ok(d.pts.length > 80 && d.length > 100);
  const first = d.pts[0], last = d.pts[d.pts.length - 1];
  assert.deepStrictEqual([first.x, first.y, last.x, last.y], [0, 0, 100, 40]);
  for (let i = 1; i < d.pts.length; i++) assert.ok(d.pts[i].s >= d.pts[i - 1].s);
  for (const p of d.pts) assert.ok(Math.abs(Math.hypot(p.nx, p.ny) - 1) < 1e-6);
  assert.throws(() => parsePoints('1,2 x,3', 't'), /bad point/);
});

test('strands: clipped to the shape, adds texture, deterministic per seed, different for another seed', () => {
  const run = (seed) => { const s = session(); s.script(HAIR + STR + seed); return s; };
  const a = run(3), b = run(3), c = run(4);
  const ia = a.img(), ib = b.img(), ic = c.img();
  assert.ok(Buffer.from(ia.data).equals(Buffer.from(ib.data)), 'same seed = same strands');
  assert.ok(!Buffer.from(ia.data).equals(Buffer.from(ic.data)), 'other seed = other strands');
  const flat = session(); flat.script(HAIR); const f = flat.img();
  let changed = 0, outside = 0;
  for (let y = 0; y < ia.height; y++) for (let x = 0; x < ia.width; x++) {
    const p = a.px(ia, x, y), q = flat.px(f, x, y), diff = Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) + Math.abs(p[2] - q[2]);
    const inside = ((x - 120) / 90) ** 2 + ((y - 100) / 70) ** 2 < 0.97;
    if (inside && diff > 12) changed++;
    if (((x - 120) / 90) ** 2 + ((y - 100) / 70) ** 2 > 1.06 && diff > 0) outside++;
  }
  assert.ok(changed > 400, `strands visibly modulate the fill (${changed})`);
  assert.strictEqual(outside, 0, 'nothing leaks outside the clip shape');
});

test('strands: sheen band is lighter than the same strands without sheen; errors are clean', () => {
  const plain = session(); plain.script(HAIR + STR + '2');
  const sh = session(); sh.script(HAIR + STR + '2 sheen="120,80,60,12" sheenamt=1');
  const ip = plain.img(), is = sh.img();
  let lp = 0, ls = 0;
  for (let y = 74; y < 86; y++) for (let x = 80; x < 160; x++) { lp += plain.px(ip, x, y)[1]; ls += sh.px(is, x, y)[1]; }
  assert.ok(ls > lp * 1.03, `sheen brightens the band (${ls} vs ${lp})`);
  const e = session(); e.script('layer new name=Empty');
  assert.notStrictEqual(e.ap('strands', 'guides=10,10 50,50').code, 0, 'empty layer is rejected');
  assert.match(e.ap('strands', 'guides=10,10').err + e.ap('strands', 'guides=10,10').out, /at least 2 points/);
});

test('castshadow: falls away from the light, only onto the target, contact adds a tight shade', () => {
  const s = session('260x200', '#ffffff');
  s.script('layer new name=Wall\nrect 0,0 260 200 fill=#e8d8c8\nlayer new name=Ball\nellipse 90,70 30 30 fill=#cc3333\ncastshadow from=Ball onto=Wall dir=135 dist=24 blur=4\n');
  const im = s.img(), wall = [232, 216, 200];
  const darker = (p) => p[0] + p[1] + p[2] < wall[0] + wall[1] + wall[2] - 60;
  assert.ok(darker(s.px(im, 120, 100)), 'shadow down-right of a ball lit from the top-left');
  assert.ok(!darker(s.px(im, 55, 40)), 'no shadow on the lit side');
  const t = session('260x200', '#ffffff');
  t.script('layer new name=Wall\nrect 0,0 130 200 fill=#e8d8c8\nlayer new name=Ball\nellipse 90,70 30 30 fill=#cc3333\ncastshadow from=Ball onto=Wall dist=60 blur=2\n');
  const it = t.img();
  assert.deepStrictEqual(t.px(it, 160, 100).slice(0, 3), [255, 255, 255], 'shadow never leaves the target shape');
  assert.notStrictEqual(session().ap('castshadow', 'from=Background', 'onto=Background').code, 0);
});

test('dof: the sharp zone keeps its detail, the far zone is blurred', () => {
  const s = session('240x120', '#ffffff');
  s.script('layer new name=Checks\nfill 1,1 color=#000\n'.replace('fill 1,1 color=#000', 'rect 0,0 240 120 fill=#fff') + Array.from({ length: 30 }, (_, i) => `rect ${i * 8},0 4 120 fill=#000`).join('\n') +
    '\nlayer new name=Depth\ngradient type=linear from=0,0 to=240,0 stops="#000000 #000000:0.45 #ffffff:0.6 #ffffff"\nlayer hide Depth\ndof map=Depth max=6 range=0\n');
  const im = s.img(), spread = (x0, x1) => { let lo = 255, hi = 0; for (let x = x0; x < x1; x++) { const v = s.px(im, x, 60)[0]; lo = Math.min(lo, v); hi = Math.max(hi, v); } return hi - lo; };
  assert.ok(spread(2, 60) > 240, 'in-focus stripes keep full contrast');
  assert.ok(spread(180, 238) < 110, 'out-of-focus stripes are smeared');
  const bad = session(); bad.script('layer new name=D\n');
  assert.match(bad.ap('dof', 'map=D').err, /hide the depth map/);
});

test('form sss: light bleeds through the terminator - a lighter, warmer band than plain shading', () => {
  const mk = (sss) => { const s = session('200x200', '#ffffff'); s.script(`layer new name=Skin\nellipse 100,100 80 80 fill=#f1c5a8\nform round=80 dir=135 elev=45 sss=${sss}\n`); return s.img(); };
  const at = (im) => { const out = [0, 0, 0]; let n = 0; for (const [x, y] of [[150, 140], [160, 120], [140, 150], [165, 100]]) { const o = (y * 200 + x) * 4; out[0] += im.data[o]; out[1] += im.data[o + 1]; out[2] += im.data[o + 2]; n++; } return out.map((v) => v / n); };
  const a = at(mk(0)), b = at(mk(1));
  assert.ok(b[1] > a[1] + 8 && b[0] >= a[0], `sss band is lighter (${a} -> ${b})`);
  assert.ok(b[0] > b[1] && b[1] > b[2], 'and stays warm (r > g > b)');
});
