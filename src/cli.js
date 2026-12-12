'use strict';
const fs = require('fs');
const path = require('path');
const { Doc } = require('./document');
const { Args, tokenizeScript } = require('./args');
const { COMMANDS, ALIASES, infoText } = require('./commands');
const { ApError, fail, suggest } = require('./util');
const { loadImage, readInput } = require('./image');
const { PRESETS, SCHEMA } = require('./brushes');
const { MODES } = require('./blend');
const R = require('./raster');
const VERSION = require('../package.json').version;

function resolveName(tokens) {
  let name = String(tokens[0]).toLowerCase();
  const al = ALIASES[name];
  if (Array.isArray(al)) return [al[0], ...al.slice(1), ...tokens.slice(1)];
  if (typeof al === 'string') name = al;
  if (!COMMANDS[name]) {
    if (name === 'eraser') return ['stroke', 'brush=eraser', ...tokens.slice(1)];
    const s = suggest(name, [...Object.keys(COMMANDS), ...Object.keys(ALIASES)]);
    fail(`unknown command '${tokens[0]}'${s ? ` (did you mean '${s}'?)` : ''}; run: apainty help`);
  }
  return [name, ...tokens.slice(1)];
}
/** Execute one command (token array) against doc with undo bookkeeping. Returns message. */
function execute(doc, tokens, dir) {
  const t = resolveName(tokens);
  const def = COMMANDS[t[0]];
  const a = new Args(t, doc.swatches);
  const label = t.map((x) => (/\s/.test(x) ? JSON.stringify(x) : x)).join(' ').slice(0, 90);
  if (def.raw) return def.fn({ doc, a, dir });
  doc.begin(label);
  let msg;
  try { msg = def.fn({ doc, a, dir }); } catch (e) { doc.abort(); throw e; }
  doc.end();
  return msg;
}
function runScript(doc, cmds, o) {
  const start = doc.hist.cursor, t0 = Date.now();
  let errs = 0, done = 0;
  const out = [];
  for (const c of cmds) {
    try { out.push(execute(doc, c.tokens, o.dir)); done++; }
    catch (e) {
      if (!(e instanceof ApError)) { if (process.env.APAINTY_DEBUG) console.error(e.stack); }
      errs++;
      process.stderr.write(`ERROR${c.line ? ' line ' + c.line : ''}: ${c.tokens.join(' ').slice(0, 100)}\n  ${e instanceof ApError ? e.message : 'internal error: ' + e.message}\n`);
      if (!o.keepGoing) break;
    }
  }
  if (errs && o.atomic) { const n = doc.hist.cursor - start; if (n > 0) doc.undo(n); process.stderr.write(`atomic: rolled back ${n} command(s)\n`); }
  return { out, errs, done, ms: Date.now() - t0 };
}
function helpText(topic) {
  const f = path.join(__dirname, '..', 'docs', 'AGENT.md');
  let txt = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : 'docs/AGENT.md missing';
  const brushList = () => Object.entries(PRESETS).map(([k, v]) => `  ${k.padEnd(12)} ${v[1]}`).join('\n');
  const params = () => Object.entries(SCHEMA).map(([k, v]) => `  ${k.padEnd(12)} ${v[0] === 'e' ? (v[3] ? v[3].join('|') : 'blend mode') : v[0] === 'n' ? v[2] + '..' + v[3] : v[0] === 'b' ? '0|1' : 'text'}  def=${v[1]}  ${v[4]}`).join('\n');
  txt = txt.replace('{{BRUSHES}}', brushList()).replace('{{BRUSHPARAMS}}', params()).replace('{{BLENDS}}', MODES.join(' ')).replace('{{FILTERS}}', R.FILTERS.join(' '));
  if (!topic) return txt;
  const secs = txt.split(/\n(?=## )/);
  const tl = topic.toLowerCase(), title = (s) => s.split('\n')[0].toLowerCase();
  // a section whose title has a word starting with the topic wins (`help form` -> form shading, not 'trans-form-s'); else any substring
  const byWord = secs.filter((s) => title(s).replace(/^##\s*/, '').split(/[^a-z0-9]+/).some((w) => w.startsWith(tl)));
  const hit = byWord.length ? byWord : secs.filter((s) => title(s).includes(tl));
  return hit.length ? hit.join('\n') : `no help topic '${topic}'. topics: ${secs.slice(1).map((s) => s.split('\n')[0].replace('## ', '').split(' ')[0].toLowerCase()).join(', ')}`;
}
function guardOverwrite(dir, force) {
  if (!force && fs.existsSync(path.join(dir, 'doc.json'))) fail(`a project already exists at ${dir}; refusing to overwrite (add force=1 to replace it, or use -p <other dir>)`);
}
function newDoc(dir, a) {
  const sz = a.pos[0] || '';
  let w, h; const m = /^(\d+)\s*[x,*]\s*(\d+)$/i.exec(sz);
  if (m) { w = +m[1]; h = +m[2]; } else { w = a.num('w'); h = a.num('h'); }
  if (!w || !h) fail('usage: apainty new 1024x768 [bg=#ffffff|none] [name=..] [dpi=72]');
  const bg = a.str('bg', '#ffffff'), name = a.str('name', 'Untitled'), dpi = a.num('dpi', 72, 1, 2400), force = a.bool('force', false);
  a.finish();
  guardOverwrite(dir, force);
  const d = Doc.create(dir, w, h, { name, dpi });
  if (bg !== 'none') {
    const { parseColor } = require('./color');
    const c = parseColor(bg), L = d.addLayer({ name: 'Background' }), px = d.pixels(L.id);
    for (let i = 0; i < w * h; i++) { px[i * 4] = c.r; px[i * 4 + 1] = c.g; px[i * 4 + 2] = c.b; px[i * 4 + 3] = c.a * 255; }
  }
  d.addLayer({ name: 'Layer 1' });
  d.save();
  return d;
}
function main(argv) {
  const args = argv.slice(2);
  let proj = process.env.APAINTY_PROJECT || '.apainty', i = 0, keepGoing = false, atomic = false, inline = null;
  while (i < args.length && args[i].startsWith('-') && !/^-\d/.test(args[i])) {
    const f = args[i++];
    if (f === '-p' || f === '--project') proj = args[i++];
    else if (f === '-k' || f === '--keep-going') keepGoing = true;
    else if (f === '--atomic') atomic = true;
    else if (f === '-c') inline = args[i++];
    else if (f === '-h' || f === '--help') { console.log(helpText()); return 0; }
    else if (f === '-v' || f === '--version') { console.log(VERSION); return 0; }
    else { console.error(`unknown option ${f}`); return 2; }
  }
  const dir = path.resolve(proj), cmd = args[i], rest = args.slice(i + 1);
  try {
    if (!cmd && inline === null) { console.log(helpText()); return 0; }
    if (cmd === 'help') { console.log(helpText(rest.join(' '))); return 0; }
    if (cmd === 'version') { console.log(VERSION); return 0; }
    if (cmd === 'new') {
      const d = newDoc(dir, new Args(['new', ...rest], {}));
      console.log(`created ${d.width}x${d.height} project at ${dir}\n` + infoText(d) + '\nnext: apainty help   (docs for agents)');
      return 0;
    }
    if (cmd === 'open') {
      const f = rest[0]; if (!f) fail('usage: apainty open image.png|jpg [force=1]');
      guardOverwrite(dir, rest.includes('force=1'));
      const img = loadImage(f);
      const d = Doc.create(dir, img.width, img.height, { name: path.basename(f) });
      const L = d.addLayer({ name: path.basename(f) }); d.pixels(L.id).set(img.data); d.addLayer({ name: 'Layer 1' }); d.save();
      console.log(`opened ${f} as ${img.width}x${img.height} project at ${dir}\n` + infoText(d));
      return 0;
    }
    let cmds;
    if (inline !== null) cmds = tokenizeScript(inline);
    else if (cmd === 'run' || cmd === 'do' || cmd === 'script') {
      const src = rest[0] && rest[0] !== '-' ? readInput(rest[0], 'script').toString('utf8') : fs.readFileSync(0, 'utf8');
      cmds = tokenizeScript(src);
    } else cmds = [{ tokens: [cmd, ...rest], line: 0 }];
    const doc = Doc.open(dir);
    let res;
    try { res = runScript(doc, cmds, { dir, keepGoing, atomic }); } finally { doc.save(); }
    if (res.out.length) console.log(res.out.join('\n'));
    if (cmds.length > 1) console.log(`-- ${res.done}/${cmds.length} commands ok${res.errs ? `, ${res.errs} failed` : ''} (${res.ms}ms)`);
    return res.errs ? 1 : 0;
  } catch (e) {
    console.error('ERROR: ' + (e instanceof ApError ? e.message : e.stack));
    return 1;
  }
}
module.exports = { main, execute, runScript, helpText };
