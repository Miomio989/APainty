#!/usr/bin/env node
'use strict';
// Renders every examples/*.apt script to a JPG preview next to it (examples/NAME.jpg), so the examples can be
// checked by eye without running anything. The canvas size / background come from the "apainty new WxH bg=.."
// line in the script header comment. Usage: node scripts/render-examples.js [name ...]   (npm run examples)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const bin = path.join(root, 'bin', 'apainty.js');
const dirEx = path.join(root, 'examples');
const want = process.argv.slice(2);
let failed = 0;
for (const f of fs.readdirSync(dirEx).filter((x) => x.endsWith('.apt')).sort()) {
  const name = f.replace(/\.apt$/, '');
  if (want.length && !want.includes(name)) continue;
  const src = fs.readFileSync(path.join(dirEx, f), 'utf8');
  const m = src.match(/apainty new (\d+x\d+)((?:[ \t]+[\w-]+=\S+)*)/);
  if (!m) { console.error(`${f}: no "apainty new WxH ..." line in the header`); failed++; continue; }
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'apt-ex-'));
  const run = (...args) => spawnSync(process.execPath, [bin, '-p', proj, ...args], { encoding: 'utf8', cwd: root });
  const t0 = Date.now();
  let r = run('new', m[1], ...m[2].trim().split(/\s+/).filter(Boolean));
  if (r.status === 0) r = run('run', path.join(dirEx, f));
  if (r.status === 0) r = run('export', path.join(dirEx, name + '.jpg'), 'quality=90');
  if (r.status !== 0) { console.error(`${f}: FAILED\n${r.stdout}${r.stderr}`); failed++; } else console.log(`${f} -> examples/${name}.jpg (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  fs.rmSync(proj, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
