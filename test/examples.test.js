'use strict';
// 0.5: the example system (scripts/examples.js) - briefs in a manifest, one script + one JPG per example, remade each iteration
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ex = require('../scripts/examples');

const mk = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apt-exs-'));
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ format: 1, examples: [{ id: 'dot', title: 'Dot', size: '40x30', bg: '#fff', brief: 'a dot' }] }));
  fs.writeFileSync(path.join(dir, 'dot.apt'), '// tiny\ncolor #f00\nellipse 20,15 8\n');
  return dir;
};

test('iteration = 0.MINOR before 1.0, MAJOR afterwards', () => {
  assert.strictEqual(ex.iterationOf('0.5.3'), '0.5');
  assert.strictEqual(ex.iterationOf('0.12.0'), '0.12');
  assert.strictEqual(ex.iterationOf('1.4.2'), '1');
  assert.strictEqual(ex.iterationOf('2.0.0'), '2');
});

test('render replaces the single JPG, stamps the manifest; edits are detected; a new iteration makes it stale', () => {
  const dir = mk(), quiet = () => {};
  assert.strictEqual(ex.status(dir, '0.5.0').items[0].state, 'unrendered');
  assert.strictEqual(ex.render(dir, [], '0.5.0', quiet), 0);
  assert.deepStrictEqual(ex.check(dir, '0.5.0'), []);
  assert.strictEqual(ex.status(dir, '0.5.0').items[0].state, 'current');
  assert.deepStrictEqual(ex.jpegSize(path.join(dir, 'dot.jpg')), { w: 40, h: 30 });
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['dot.apt', 'dot.jpg', 'manifest.json'], 'no leftovers, one JPG per example');
  fs.appendFileSync(path.join(dir, 'dot.apt'), 'ellipse 10,10 3\n');
  assert.strictEqual(ex.status(dir, '0.5.0').items[0].state, 'modified');
  assert.match(ex.check(dir, '0.5.0').join('\n'), /script changed/);
  assert.strictEqual(ex.render(dir, ['dot'], '0.5.1', quiet), 0);
  assert.strictEqual(ex.status(dir, '0.5.1').items[0].state, 'current', 'a patch release keeps the example current');
  assert.strictEqual(ex.status(dir, '0.6.0').items[0].state, 'stale');
});

test('retire deletes the old version (script + JPG) of stale examples only', () => {
  const dir = mk();
  ex.render(dir, [], '0.5.0', () => {});
  assert.deepStrictEqual(ex.retire(dir, '0.5.2'), [], 'same iteration: nothing retired');
  assert.ok(fs.existsSync(path.join(dir, 'dot.jpg')));
  assert.deepStrictEqual(ex.retire(dir, '0.6.0'), ['dot']);
  assert.deepStrictEqual(fs.readdirSync(dir), ['manifest.json']);
  assert.strictEqual(ex.status(dir, '0.6.0').items[0].state, 'pending');
  assert.deepStrictEqual(ex.check(dir, '0.6.0'), [], 'a pending example is valid');
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).examples[0].brief, 'a dot', 'the brief survives');
});

test('check flags orphans, missing halves and wrong sizes', () => {
  const dir = mk();
  ex.render(dir, [], '0.5.0', () => {});
  fs.writeFileSync(path.join(dir, 'old-dot.jpg'), 'x');
  assert.match(ex.check(dir, '0.5.0').join('\n'), /unexpected file examples\/old-dot\.jpg/);
  fs.rmSync(path.join(dir, 'old-dot.jpg'));
  fs.rmSync(path.join(dir, 'dot.jpg'));
  assert.match(ex.check(dir, '0.5.0').join('\n'), /needs both/);
});

test('the repository examples are consistent (script hash, JPG size, no stray files)', () => {
  assert.deepStrictEqual(ex.check(), []);
  const s = ex.status();
  for (const { ex: e, state } of s.items) assert.ok(['current', 'pending'].includes(state), `${e.id} is ${state}: remake it with npm run examples`);
});
