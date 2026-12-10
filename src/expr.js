'use strict';
// Safe expression compiler for brush controllers and shaders (the "Black Ink" idea: any brush parameter can be
// driven by a small program over stroke signals). Expressions are parsed to an AST, validated against a whitelist
// of variables / functions / named signals and only then emitted as JavaScript, so nothing arbitrary can run.
const { fail, clamp, smoothstep, hash2, vnoise, fbm } = require('./util');

const CONSTS = { pi: Math.PI, tau: Math.PI * 2, e: Math.E, phi: 1.618033988749895 };
const frac = (x) => x - Math.floor(x);
const sat = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const BAYER8 = (() => {
  const m = [[0, 2], [3, 1]];
  let cur = m, n = 2;
  while (n < 8) {
    const nn = n * 2, next = Array.from({ length: nn }, () => new Array(nn));
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) { const v = cur[y][x] * 4; next[y][x] = v; next[y][x + n] = v + 2; next[y + n][x] = v + 3; next[y + n][x + n] = v + 1; }
    cur = next; n = nn;
  }
  return cur;
})();
const bayer = (x, y) => (BAYER8[((Math.floor(y) % 8) + 8) % 8][((Math.floor(x) % 8) + 8) % 8] + 0.5) / 64;

/** Pattern fields: 0 = paint core, 1 = gap. scale in px per cell/period, ang in radians. */
function patternField(name, x, y, scale, ang, cx, cy) {
  const s = Math.max(0.5, scale), ca = Math.cos(ang), sa = Math.sin(ang);
  const u = (x * ca + y * sa) / s, v = (-x * sa + y * ca) / s;
  switch (name) {
    case 'stripes': case 'hatch': return Math.abs(2 * frac(u) - 1);
    case 'crosshatch': return Math.min(Math.abs(2 * frac(u) - 1), Math.abs(2 * frac(v) - 1));
    case 'dots': { const fx = frac(u) - 0.5, fy = frac(v) - 0.5; return Math.min(1, Math.sqrt(fx * fx + fy * fy) / 0.70710678); }
    case 'checker': return (Math.floor(u) + Math.floor(v)) & 1 ? 1 : 0;
    case 'grid': return Math.min(Math.min(frac(u), 1 - frac(u)) * 2, Math.min(frac(v), 1 - frac(v)) * 2);
    case 'waves': return Math.abs(2 * frac(v + 0.35 * Math.sin(u * Math.PI * 0.5)) - 1);
    case 'rings': return Math.abs(2 * frac(Math.hypot(x - (cx || 0), y - (cy || 0)) / s) - 1);
    case 'noise': return 1 - fbm(x / s, y / s, 5, 3);
    case 'bayer': return bayer(x / Math.max(1, s / 4), y / Math.max(1, s / 4));
    case 'cells': {
      const gx = Math.floor(u), gy = Math.floor(v);
      let best = 9;
      for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
        const px = gx + i + hash2(gx + i, gy + j, 21), py = gy + j + hash2(gx + i, gy + j, 22);
        best = Math.min(best, Math.hypot(px - u, py - v));
      }
      return Math.min(1, best / 0.85);
    }
    default: return 0;
  }
}
const PATTERNS = ['stripes', 'hatch', 'crosshatch', 'dots', 'checker', 'grid', 'waves', 'rings', 'noise', 'bayer', 'cells'];

// name -> [fn, minArgs, maxArgs]
const FN = {
  sin: [Math.sin, 1, 1], cos: [Math.cos, 1, 1], tan: [Math.tan, 1, 1], asin: [Math.asin, 1, 1], acos: [Math.acos, 1, 1],
  atan: [Math.atan, 1, 1], atan2: [Math.atan2, 2, 2], abs: [Math.abs, 1, 1], floor: [Math.floor, 1, 1], ceil: [Math.ceil, 1, 1],
  round: [Math.round, 1, 1], sqrt: [(x) => Math.sqrt(Math.max(0, x)), 1, 1], exp: [Math.exp, 1, 1], log: [(x) => Math.log(Math.max(1e-12, x)), 1, 1],
  sign: [Math.sign, 1, 1], min: [Math.min, 2, 6], max: [Math.max, 2, 6], pow: [(a, b) => { const r = Math.pow(a, b); return Number.isNaN(r) ? 0 : r; }, 2, 2],
  fract: [frac, 1, 1], saw: [frac, 1, 1], mod: [(a, b) => (b ? a - b * Math.floor(a / b) : 0), 2, 2],
  clamp: [(x, a, b) => (x < a ? a : x > b ? b : x), 3, 3], sat: [sat, 1, 1],
  mix: [(a, b, t) => a + (b - a) * t, 3, 3], lerp: [(a, b, t) => a + (b - a) * t, 3, 3],
  step: [(e, x) => (x >= e ? 1 : 0), 2, 2], smoothstep: [smoothstep, 3, 3],
  map: [(x, a, b, c, d) => c + ((d - c) * (x - a)) / (b - a || 1), 5, 5],
  ease: [(x, p) => Math.pow(sat(x), p), 2, 2],
  easeinout: [(x, p) => { x = sat(x); return x < 0.5 ? 0.5 * Math.pow(2 * x, p) : 1 - 0.5 * Math.pow(2 * (1 - x), p); }, 2, 2],
  tri: [(x) => 1 - Math.abs(2 * frac(x) - 1), 1, 1],
  sine: [(x) => 0.5 + 0.5 * Math.sin(x * Math.PI * 2), 1, 1],
  sq: [(x, d) => (frac(x) < (d === undefined ? 0.5 : d) ? 1 : 0), 1, 2],
  noise: [(x) => vnoise(x, 0.37, 7), 1, 1], noise2: [(x, y) => vnoise(x, y, 3), 2, 2], fbm2: [(x, y, o) => fbm(x, y, 5, o === undefined ? 4 : o), 2, 3],
  hash: [(x) => hash2(Math.floor(x), 0, 11), 1, 1], hash2: [(x, y) => hash2(Math.floor(x), Math.floor(y), 13), 2, 2],
  bayer: [bayer, 2, 2],
  stripes: [(x, y, s, a) => patternField('stripes', x, y, s, ((a || 0) * Math.PI) / 180), 3, 4],
  dots: [(x, y, s, a) => patternField('dots', x, y, s, ((a || 0) * Math.PI) / 180), 3, 4],
  checker: [(x, y, s, a) => patternField('checker', x, y, s, ((a || 0) * Math.PI) / 180), 3, 4],
  cells: [(x, y, s) => patternField('cells', x, y, s, 0), 3, 3],
  fin: [(x) => (Number.isFinite(x) ? x : 0), 1, 1],
};
const FUNCS = Object.fromEntries(Object.entries(FN).map(([k, v]) => [k, v[0]]));

// ---------- tokenizer / parser ----------
function tokenize(src) {
  const out = [], re = /\s*(?:(\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)|([A-Za-z_][A-Za-z0-9_]*)|(\*\*|<=|>=|==|!=|&&|\|\||[-+*\/%^(),?:<>!]))/y;
  let pos = 0;
  while (pos < src.length) {
    if (/^\s*$/.test(src.slice(pos))) break;
    re.lastIndex = pos;
    const m = re.exec(src);
    if (!m) fail(`expression '${src}': unexpected character '${src.slice(pos).trim()[0]}' near '${src.slice(pos).trim().slice(0, 12)}'`);
    pos = re.lastIndex;
    if (m[1] !== undefined) out.push({ t: 'num', v: parseFloat(m[1]) });
    else if (m[2] !== undefined) out.push({ t: 'id', v: m[2] });
    else out.push({ t: 'op', v: m[3] === '**' ? '^' : m[3] });
  }
  return out;
}
const BIN = { '||': [2, 'L'], '&&': [3, 'L'], '==': [4, 'L'], '!=': [4, 'L'], '<': [5, 'L'], '>': [5, 'L'], '<=': [5, 'L'], '>=': [5, 'L'], '+': [6, 'L'], '-': [6, 'L'], '*': [7, 'L'], '/': [7, 'L'], '%': [7, 'L'], '^': [9, 'R'] };
function parse(src) {
  src = String(src);
  if (src.length > 2000) fail('expression too long (max 2000 chars)');
  const tk = tokenize(src);
  if (!tk.length) fail('empty expression');
  let i = 0;
  const peek = () => tk[i], isOp = (v) => tk[i] && tk[i].t === 'op' && tk[i].v === v;
  const expect = (v) => { if (!isOp(v)) fail(`expression '${src}': expected '${v}'`); i++; };
  function primary() {
    const t = tk[i++];
    if (!t) fail(`expression '${src}': unexpected end`);
    if (t.t === 'num') return { k: 'num', v: t.v };
    if (t.t === 'id') {
      if (isOp('(')) {
        i++; const args = [];
        if (!isOp(')')) { for (;;) { args.push(expr(0)); if (isOp(',')) { i++; continue; } break; } }
        expect(')');
        return { k: 'call', name: t.v, args };
      }
      return { k: 'id', name: t.v };
    }
    if (t.v === '(') { const e = expr(0); expect(')'); return e; }
    if (t.v === '-' || t.v === '+' || t.v === '!') return { k: 'un', op: t.v, a: expr(8) };
    return fail(`expression '${src}': unexpected '${t.v}'`);
  }
  function expr(minPrec) {
    let left = primary();
    for (;;) {
      const t = peek();
      if (!t || t.t !== 'op') break;
      if (t.v === '?' && minPrec <= 1) {
        i++; const a = expr(0); expect(':'); const b = expr(1);
        left = { k: 'cond', c: left, a, b }; continue;
      }
      const info = BIN[t.v];
      if (!info || info[0] < minPrec) break;
      i++;
      const right = expr(info[1] === 'R' ? info[0] : info[0] + 1);
      left = { k: 'bin', op: t.v, a: left, b: right };
    }
    return left;
  }
  const ast = expr(0);
  if (i < tk.length) fail(`expression '${src}': unexpected '${tk[i].v}'`);
  return ast;
}

function gen(ast, vars, signals, stack, src) {
  const g = (n) => gen(n, vars, signals, stack, src);
  switch (ast.k) {
    case 'num': if (!Number.isFinite(ast.v)) fail(`expression '${src}': bad number`); return String(ast.v);
    case 'id': {
      const n = ast.name, low = n.toLowerCase();
      if (vars.includes(n)) return n;
      if (Object.prototype.hasOwnProperty.call(CONSTS, low)) return String(CONSTS[low]);
      if (signals && Object.prototype.hasOwnProperty.call(signals, n)) {
        if (stack.includes(n)) fail(`signal '${n}' refers to itself (${stack.concat(n).join(' -> ')})`);
        return '(' + gen(parse(signals[n]), vars, signals, stack.concat(n), signals[n]) + ')';
      }
      return fail(`expression '${src}': unknown name '${n}'. variables: ${vars.join(' ')}; constants: pi tau e phi${signals && Object.keys(signals).length ? '; signals: ' + Object.keys(signals).join(' ') : ''}`);
    }
    case 'call': {
      const f = FN[ast.name];
      if (!f || !Object.prototype.hasOwnProperty.call(FN, ast.name)) fail(`expression '${src}': unknown function '${ast.name}'. functions: ${Object.keys(FN).filter((k) => k !== 'fin').join(' ')}`);
      if (ast.args.length < f[1] || ast.args.length > f[2]) fail(`expression '${src}': ${ast.name}() takes ${f[1] === f[2] ? f[1] : f[1] + '-' + f[2]} argument(s)`);
      return `F[${JSON.stringify(ast.name)}](${ast.args.map(g).join(',')})`;
    }
    case 'un': return ast.op === '-' ? `(-${g(ast.a)})` : ast.op === '+' ? `(+${g(ast.a)})` : `((${g(ast.a)})===0?1:0)`;
    case 'cond': return `((${g(ast.c)})!==0?(${g(ast.a)}):(${g(ast.b)}))`;
    case 'bin': {
      const a = g(ast.a), b = g(ast.b);
      switch (ast.op) {
        case '+': case '-': case '*': case '/': return `(${a}${ast.op}${b})`;
        case '%': return `F.mod(${a},${b})`;
        case '^': return `F.pow(${a},${b})`;
        case '&&': return `(((${a})!==0&&(${b})!==0)?1:0)`;
        case '||': return `(((${a})!==0||(${b})!==0)?1:0)`;
        default: return `((${a})${ast.op}(${b})?1:0)`;
      }
    }
    default: return fail('bad expression');
  }
}
const cache = new Map();
/** Compile `src` into fn(...vars). Named `signals` ({name: expr}) are inlined. */
function compile(src, vars, signals) {
  src = String(src).trim();
  const key = vars.join(',') + '|' + src + '|' + (signals && Object.keys(signals).length ? JSON.stringify(signals) : '');
  let fn = cache.get(key);
  if (fn) return fn;
  const js = gen(parse(src), vars, signals || {}, [], src);
  fn = new Function('F', `"use strict";return function(${vars.join(',')}){return F.fin(${js});}`)(FUNCS);
  if (cache.size > 500) cache.clear();
  cache.set(key, fn);
  return fn;
}
/** Syntax-only check (identifiers are resolved at paint time, where signals are known). */
function check(src) { parse(src); return true; }
const VARS_DAB = ['base', 'pressure', 'speed', 'length', 'total', 't', 'index', 'time', 'x', 'y', 'dir', 'curv', 'rand', 'seed', 'size'];
const VARS_SHADE = ['u', 'v', 'r', 'th', 'x', 'y', 'pressure', 'speed', 'length', 'total', 't', 'seed', 'size', 'rand'];
module.exports = { compile, check, parse, patternField, PATTERNS, VARS_DAB, VARS_SHADE, FUNCS, FN, CONSTS, bayer };
