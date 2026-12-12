#!/usr/bin/env node
'use strict';
// Example lifecycle. The showcase paintings are REMADE from scratch with every major update iteration, and the old
// versions are deleted, so the repo always shows what the current iteration can do (git history = the progress track).
//
//   examples/manifest.json   permanent briefs (id, title, size, bg, brief) + the artefact state of each example
//   examples/<id>.apt        the painting script (one per example)
//   examples/<id>.jpg        its single JPG preview (overwritten on every render, never accumulates)
//
//   node scripts/examples.js render [id ..]   run script -> JPG (default: all), stamps iteration + script hash
//   node scripts/examples.js status           current | stale (older iteration) | modified (script edited) | unrendered | pending
//   node scripts/examples.js retire           delete script + JPG of every stale example -> pending; remake them
//   node scripts/examples.js check            integrity check (used by the tests / CI), exit 1 on problems
// Iteration = the "major update" = `0.MINOR` while the major version is 0, `MAJOR` from 1.0 on.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'apainty.js');
const DIR = path.join(ROOT, 'examples');
const iterationOf = (v) => { const [M, m] = String(v).split('.').map(Number); return M > 0 ? String(M) : `0.${m || 0}`; };
const currentVersion = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const load = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
const save = (dir, m) => fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m, null, 2) + '\n');
const scriptPath = (dir, ex) => path.join(dir, ex.id + '.apt');
const jpgPath = (dir, ex) => path.join(dir, ex.id + '.jpg');
const hashOf = (f) => crypto.createHash('sha1').update(fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n')).digest('hex').slice(0, 12);
const ID = /^[a-z][a-z0-9-]*$/, SIZE = /^\d+x\d+$/;

/** width/height of a JPEG from its SOF marker (null if it is not a JPEG). */
function jpegSize(file) {
  const b = fs.readFileSync(file);
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  for (let i = 2; i + 9 < b.length;) {
    if (b[i] !== 0xff) { i++; continue; }
    const m = b[i + 1];
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7) || m === 0xff) { i += m === 0xff ? 1 : 2; continue; }
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5) };
    i += 2 + b.readUInt16BE(i + 2);
  }
  return null;
}

function stateOf(dir, ex, iteration) {
  const hasS = fs.existsSync(scriptPath(dir, ex)), hasJ = fs.existsSync(jpgPath(dir, ex));
  if (!ex.iteration && !hasS && !hasJ) return 'pending'; // brief only: to be (re)made
  if (!ex.iteration && hasS && !hasJ) return 'unrendered'; // script written, not rendered yet
  if (!ex.iteration || !hasS || !hasJ) return 'broken';
  if (ex.iteration !== iteration) return 'stale';
  if (ex.script !== hashOf(scriptPath(dir, ex))) return 'modified';
  return 'current';
}

function status(dir = DIR, version = currentVersion()) {
  const it = iterationOf(version);
  return { iteration: it, items: load(dir).examples.map((ex) => ({ ex, state: stateOf(dir, ex, it) })) };
}

/** Structural problems of the examples folder (empty list = fine). */
function check(dir = DIR, version = currentVersion()) {
  const bad = [];
  let m;
  try { m = load(dir); } catch (e) { return ['manifest.json: ' + e.message]; }
  if (m.format !== 1 || !Array.isArray(m.examples)) return ['manifest.json: expected {format:1, examples:[..]}'];
  const known = new Set(['manifest.json']), ids = new Set();
  for (const ex of m.examples) {
    if (!ID.test(ex.id || '')) { bad.push(`bad id '${ex.id}'`); continue; }
    if (ids.has(ex.id)) bad.push(`duplicate id ${ex.id}`);
    ids.add(ex.id); known.add(ex.id + '.apt'); known.add(ex.id + '.jpg');
    if (!SIZE.test(ex.size || '')) bad.push(`${ex.id}: size must be WxH`);
    if (!ex.brief) bad.push(`${ex.id}: brief is missing`);
    const st = stateOf(dir, ex, iterationOf(version));
    if (st === 'unrendered') bad.push(`${ex.id}: script has no JPG yet - run: npm run examples -- ${ex.id}`);
    if (st === 'broken') bad.push(`${ex.id}: needs both ${ex.id}.apt and ${ex.id}.jpg (and a stamped iteration), or neither (pending)`);
    if (st === 'modified') bad.push(`${ex.id}: script changed since its JPG was rendered - run: npm run examples -- ${ex.id}`);
    if (st === 'current' || st === 'stale' || st === 'modified') {
      const sz = jpegSize(jpgPath(dir, ex));
      if (!sz) bad.push(`${ex.id}.jpg is not a valid JPEG`);
      else if (`${sz.w}x${sz.h}` !== ex.size) bad.push(`${ex.id}.jpg is ${sz.w}x${sz.h}, manifest says ${ex.size}`);
    }
  }
  for (const f of fs.readdirSync(dir)) if (!known.has(f)) bad.push(`unexpected file examples/${f} (only manifest.json plus one .apt + one .jpg per example)`);
  return bad;
}

/** Render scripts to their single JPG (replacing the previous one) and stamp the manifest. Returns the number of failures. */
function render(dir = DIR, ids = [], version = currentVersion(), log = console.log) {
  const m = load(dir);
  for (const id of ids) if (!m.examples.some((e) => e.id === id)) throw new Error(`unknown example '${id}'`);
  let failed = 0;
  for (const ex of m.examples) {
    if (ids.length && !ids.includes(ex.id)) continue;
    if (!fs.existsSync(scriptPath(dir, ex))) { log(`${ex.id}: no script yet - write examples/${ex.id}.apt`); failed++; continue; }
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'apt-ex-'));
    const run = (...args) => spawnSync(process.execPath, [BIN, '-p', proj, ...args], { encoding: 'utf8', cwd: ROOT });
    const out = jpgPath(dir, ex), tmp = out.replace(/\.jpg$/, '.tmp.jpg');
    const t0 = Date.now();
    let r = run('new', ex.size, ...(ex.bg ? ['bg=' + ex.bg] : []));
    let cmds = null;
    if (r.status === 0) { r = run('run', scriptPath(dir, ex)); cmds = /(\d+)\/\d+ commands ok/.exec(r.stdout || ''); }
    if (r.status === 0) r = run('export', tmp, 'quality=92');
    fs.rmSync(proj, { recursive: true, force: true });
    if (r.status !== 0) { log(`${ex.id}: FAILED\n${r.stdout}${r.stderr}`); fs.rmSync(tmp, { force: true }); failed++; continue; }
    fs.renameSync(tmp, out); // the old preview is replaced, never kept next to the new one
    ex.iteration = iterationOf(version); ex.madeWith = version; ex.script = hashOf(scriptPath(dir, ex));
    log(`${ex.id} -> examples/${ex.id}.jpg (${((Date.now() - t0) / 1000).toFixed(1)}s${cmds ? ', ' + cmds[1] + ' commands' : ''})`);
  }
  save(dir, m);
  return failed;
}

/** Delete the script + JPG of every example made for an older iteration (they become pending and must be remade). */
function retire(dir = DIR, version = currentVersion()) {
  const m = load(dir), it = iterationOf(version), gone = [];
  for (const ex of m.examples) {
    if (!ex.iteration || ex.iteration === it) continue;
    fs.rmSync(scriptPath(dir, ex), { force: true }); fs.rmSync(jpgPath(dir, ex), { force: true });
    delete ex.iteration; delete ex.madeWith; delete ex.script;
    gone.push(ex.id);
  }
  save(dir, m);
  return gone;
}

module.exports = { iterationOf, status, check, render, retire, jpegSize };

if (require.main === module) {
  const [cmd = 'render', ...rest] = process.argv.slice(2);
  let code = 0;
  try {
    if (cmd === 'render') code = render(DIR, rest) ? 1 : 0;
    else if (cmd === 'status') {
      const s = status();
      console.log(`current iteration ${s.iteration} (v${currentVersion()})`);
      for (const { ex, state } of s.items) console.log(`  ${ex.id.padEnd(8)} ${state.padEnd(9)} ${ex.iteration ? 'made for ' + ex.iteration : ''}  ${ex.title}`);
    } else if (cmd === 'retire') { const g = retire(); console.log(g.length ? `retired (deleted): ${g.join(', ')} - write new examples/<id>.apt and render them` : 'nothing to retire'); }
    else if (cmd === 'check') { const p = check(); p.forEach((x) => console.error('examples: ' + x)); console.log(p.length ? `${p.length} problem(s)` : 'examples ok'); code = p.length ? 1 : 0; }
    else { console.error('usage: examples.js render [id..] | status | retire | check'); code = 2; }
  } catch (e) { console.error(e.message); code = 1; }
  process.exit(code);
}
