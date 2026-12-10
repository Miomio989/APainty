'use strict';
// Command-line tokenising and typed argument access with strict unknown-key detection.
const { fail, suggest } = require('./util');
const { parseColor } = require('./color');
const nk = (k) => String(k).replace(/[-_.]/g, '').toLowerCase();

/** Split a script into commands (newline or standalone ';' separated) of token arrays. Supports "..." '...' quoting and // comments. */
function tokenizeScript(text) {
  const cmds = [];
  const lines = String(text).split(/\r?\n/);
  let li = 0;
  for (const line of lines) {
    li++;
    const t = line.trim();
    if (!t || t.startsWith('//') || t === '#' || t.startsWith('# ')) continue;
    let cur = [], tok = '', q = null, has = false;
    const flush = () => { if (has) cur.push(tok); tok = ''; has = false; };
    const endCmd = () => { flush(); if (cur.length) cmds.push({ tokens: cur, line: li }); cur = []; };
    for (let i = 0; i < t.length; i++) {
      const ch = t[i];
      if (q) { if (ch === q) q = null; else tok += ch; continue; }
      if (ch === '"' || ch === "'") { q = ch; has = true; continue; }
      if (/\s/.test(ch)) { flush(); continue; }
      if (ch === ';' && (i === t.length - 1 || /\s/.test(t[i + 1])) && (i === 0 || /\s/.test(t[i - 1]) || true)) { endCmd(); continue; }
      if (ch === '/' && t[i + 1] === '/' && !tok && !has) break;
      tok += ch; has = true;
    }
    if (q) fail(`line ${li}: unterminated quote`);
    endCmd();
  }
  return cmds;
}
class Args {
  constructor(tokens, swatches) {
    this.name = tokens[0];
    this.pos = []; this.kv = new Map(); this.used = new Set(); this.swatches = swatches || {};
    for (const t of tokens.slice(1)) {
      const m = /^--?([A-Za-z][\w.-]*)(?:=(.*))?$/s.exec(t) || /^([A-Za-z][\w.-]*)=(.*)$/s.exec(t);
      if (m && !/^-\d/.test(t)) this.kv.set(nk(m[1]), m[2] === undefined ? 'true' : m[2]);
      else this.pos.push(t);
    }
  }
  has(k) { return this.kv.has(nk(k)); }
  raw(k) { this.used.add(nk(k)); return this.kv.get(nk(k)); }
  str(k, d) { const v = this.raw(k); return v === undefined ? d : v; }
  req(k) { const v = this.raw(k); if (v === undefined) fail(`${this.name}: missing ${k}=`); return v; }
  num(k, d, min, max) {
    const v = this.raw(k);
    if (v === undefined) return d;
    let n = String(v).endsWith('%') ? parseFloat(v) / 100 : parseFloat(v);
    if (!Number.isFinite(n)) fail(`${this.name}: ${k}='${v}' is not a number`);
    if (min !== undefined && n < min) n = min;
    if (max !== undefined && n > max) n = max;
    return n;
  }
  bool(k, d) { const v = this.raw(k); if (v === undefined) return d; return !/^(0|false|off|no)$/i.test(v); }
  color(k, d) { const v = this.raw(k); const s = v === undefined ? d : v; return s === undefined ? undefined : parseColor(s, this.swatches); }
  /** list of numbers from key (comma/space separated) */
  list(k, n) {
    const v = this.raw(k);
    if (v === undefined) return undefined;
    const a = String(v).split(/[,\s]+/).filter(Boolean).map(Number);
    if (a.some(Number.isNaN) || (n && a.length !== n)) fail(`${this.name}: ${k}='${v}' expects ${n || 'a list of'} numbers like ${n === 2 ? '10,20' : '1,2,3,4'}`);
    return a;
  }
  /** numbers gathered from positional args (commas/spaces) */
  nums(n, label) {
    const a = this.pos.join(' ').split(/[,\s]+/).filter(Boolean).map(Number);
    if (a.some(Number.isNaN)) fail(`${this.name}: bad number in '${this.pos.join(' ')}'`);
    if (n && a.length < n) fail(`${this.name}: expected ${label || n + ' numbers'}`);
    return a;
  }
  finish() {
    const bad = [...this.kv.keys()].filter((k) => !this.used.has(k));
    if (bad.length) {
      const s = suggest(bad[0], [...this.used, ...(this.brushish ? require('./brushes').KEYS : [])]);
      fail(`${this.name}: unknown parameter '${bad[0]}'${s ? ` (did you mean '${s}'?)` : ''}`);
    }
  }
}
module.exports = { tokenizeScript, Args, nk };
