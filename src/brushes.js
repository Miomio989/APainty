'use strict';
// Brush parameter schema, presets and normalisation.
const { fail, suggest } = require('./util');
const N = 'n', B = 'b', E = 'e', S = 's';
// name: [type, default, min, max | enum list, description]
const SCHEMA = {
  size: [N, 12, 0.3, 4000, 'diameter px'],
  opacity: [N, 1, 0, 1, 'stroke opacity cap (builds not past this)'],
  flow: [N, 1, 0, 1, 'per-dab alpha (build-up)'],
  hardness: [N, 0.9, 0, 1, 'edge hardness 0 soft..1 hard'],
  spacing: [N, 0.1, 0.01, 3, 'dab spacing, fraction of size'],
  roundness: [N, 1, 0.05, 1, 'tip minor/major axis'],
  angle: [N, 0, -360, 360, 'tip angle deg (+stroke direction if follow=1)'],
  follow: [B, 0, 0, 1, 'tip rotates along stroke direction'],
  tip: [E, 'round', ['round', 'square', 'bristle', 'chalk', 'sponge', 'hair'], 'tip shape'],
  bristles: [N, 32, 3, 300, 'bristle count for bristle/hair tips'],
  scatter: [N, 0, 0, 30, 'random dab offset, x size'],
  count: [N, 1, 1, 64, 'dabs per step (splatter)'],
  jitter: [N, 0, 0, 1, 'random size variation'],
  jitterangle: [N, 0, 0, 1, 'random rotation (1 = full 360)'],
  jitteropacity: [N, 0, 0, 1, 'random alpha variation'],
  jittercolor: [N, 0, 0, 1, 'random lightness/hue variation'],
  psize: [N, 0, 0, 1, 'pressure -> size amount'],
  popacity: [N, 0, 0, 1, 'pressure -> alpha amount'],
  pflow: [N, 0, 0, 1, 'pressure -> flow amount'],
  pcurve: [N, 1, 0.2, 5, 'pressure gamma (>1 needs harder press)'],
  autop: [B, 0, 0, 1, 'natural pressure ramp when none supplied'],
  grain: [N, 0, 0, 1, 'paper-tooth strength'],
  grainscale: [N, 1.5, 0.3, 60, 'grain size px'],
  graintype: [E, 'paper', ['paper', 'canvas', 'noise', 'rough'], 'grain pattern'],
  mode: [E, 'paint', ['paint', 'erase', 'mix', 'smudge', 'blur', 'sharpen', 'dodge', 'burn', 'saturate', 'desaturate'], 'brush action'],
  blend: [E, 'normal', null, null, 'blend mode of the stroke onto the layer'],
  mix: [N, 0, 0, 1, 'wet mixing with canvas colour (mode=mix)'],
  load: [N, 0.9, 0, 1, 'paint load kept by brush (mode=mix)'],
  reload: [N, 0.02, 0, 1, 'brush re-dips towards its colour per dab'],
  smudge: [N, 0.6, 0, 1, 'smudge deposit strength'],
  length: [N, 0.85, 0, 1, 'smudge carry length'],
  sample: [E, 'layer', ['layer', 'all'], 'colour pickup source (mix/smudge)'],
  tone: [N, 0, 0, 1, 'bristle tonal streaking'],
  relief: [N, 0, 0, 1, 'impasto relief lighting'],
  wet: [N, 0, 0, 1, 'watercolour edge darkening'],
  bleed: [N, 0, 0, 20, 'watercolour edge softening px'],
  taper: [S, '', null, null, 'in,out taper fractions e.g. 0.2,0.3'],
  seed: [N, 1, 0, 1e9, 'random seed'],
};
const KEYS = Object.keys(SCHEMA);
for (const k of KEYS) { const e = SCHEMA[k]; if (e[0] === E && e.length === 4) SCHEMA[k] = [e[0], e[1], null, e[2], e[3]]; } // enum: [E, default, null, list, description]
const P = (o) => o;
const PRESETS = {
  round: [P({ size: 12, hardness: 1, spacing: 0.06 }), 'hard round, constant width'],
  soft: [P({ size: 40, hardness: 0, spacing: 0.08 }), 'soft round'],
  airbrush: [P({ size: 70, hardness: 0, flow: 0.1, spacing: 0.05, pflow: 0.6, grain: 0.15, grainscale: 0.8, graintype: 'noise' }), 'soft build-up spray'],
  pen: [P({ size: 3, hardness: 1, spacing: 0.04 }), 'technical pen, constant fine line'],
  ink: [P({ size: 6, hardness: 1, spacing: 0.04, psize: 0.85, pcurve: 1.1, autop: 1 }), 'G-pen: pressure-sensitive inking, tapered ends'],
  brushpen: [P({ size: 14, hardness: 0.95, spacing: 0.04, psize: 1, pcurve: 0.9, autop: 1 }), 'brush pen: strong taper'],
  pencil: [P({ size: 4, hardness: 0.85, spacing: 0.05, grain: 0.9, grainscale: 1.2, psize: 0.3, pflow: 0.7, popacity: 0.2, autop: 1, opacity: 0.95 }), 'HB graphite with paper tooth'],
  pencilsoft: [P({ size: 9, hardness: 0.4, spacing: 0.05, grain: 0.85, grainscale: 1.6, psize: 0.25, pflow: 0.8, autop: 1, flow: 0.8 }), '6B soft graphite'],
  marker: [P({ size: 18, hardness: 0.95, tip: 'square', roundness: 0.45, angle: 45, spacing: 0.05, blend: 'multiply', opacity: 0.85 }), 'chisel marker, multiplies'],
  chalk: [P({ size: 24, tip: 'chalk', spacing: 0.1, grain: 0.8, grainscale: 1.6, graintype: 'rough', jitterangle: 1, flow: 0.85, psize: 0.2, popacity: 0.3, autop: 1 }), 'dry chalk'],
  charcoal: [P({ size: 28, tip: 'chalk', spacing: 0.08, grain: 0.95, grainscale: 2.2, graintype: 'rough', jitterangle: 1, flow: 0.7, psize: 0.35, popacity: 0.5, autop: 1 }), 'charcoal stick'],
  pastel: [P({ size: 30, tip: 'chalk', spacing: 0.1, grain: 0.7, grainscale: 2, graintype: 'canvas', jitterangle: 1, flow: 0.9, mode: 'mix', mix: 0.3, load: 0.95, popacity: 0.3, autop: 1 }), 'soft pastel, smears into layers below'],
  oil: [P({ size: 26, tip: 'bristle', bristles: 42, hardness: 0.85, spacing: 0.06, mode: 'mix', mix: 0.5, load: 0.9, tone: 0.45, relief: 0.55, follow: 1, psize: 0.2, flow: 0.95, jitter: 0.05, autop: 1 }), 'digital oil: bristles, colour mixing, impasto'],
  oilflat: [P({ size: 34, tip: 'hair', bristles: 44, follow: 1, hardness: 0.9, spacing: 0.05, mode: 'mix', mix: 0.45, load: 0.92, tone: 0.4, relief: 0.6, flow: 1, autop: 1 }), 'flat oil brush, wide edge across stroke'],
  impasto: [P({ size: 30, tip: 'bristle', bristles: 24, hardness: 0.9, spacing: 0.05, mode: 'mix', mix: 0.25, load: 0.96, tone: 0.6, relief: 1, follow: 1, flow: 1, autop: 1 }), 'thick paint with strong relief'],
  acrylic: [P({ size: 24, tip: 'bristle', bristles: 30, hardness: 0.9, spacing: 0.06, mode: 'mix', mix: 0.2, load: 0.97, tone: 0.2, relief: 0.2, follow: 1, flow: 1, autop: 1 }), 'opaque acrylic, light mixing'],
  gouache: [P({ size: 22, hardness: 0.9, spacing: 0.06, mode: 'mix', mix: 0.1, load: 0.98, grain: 0.15, grainscale: 2, tone: 0.08, flow: 1 }), 'flat opaque gouache'],
  watercolor: [P({ size: 30, hardness: 0.35, spacing: 0.06, flow: 0.22, opacity: 0.6, blend: 'multiply', wet: 0.85, bleed: 2, grain: 0.5, grainscale: 2.5, psize: 0.15, popacity: 0.4, autop: 1 }), 'transparent glazing wash with darker wet edges'],
  wash: [P({ size: 90, hardness: 0.2, spacing: 0.08, flow: 0.18, opacity: 0.5, blend: 'multiply', wet: 0.7, bleed: 4, grain: 0.35, grainscale: 3 }), 'large watercolour wash'],
  sponge: [P({ size: 44, tip: 'sponge', spacing: 0.18, scatter: 0.15, jitterangle: 1, flow: 0.45, grain: 0.3, grainscale: 1.5 }), 'sponge dabbing texture'],
  splatter: [P({ size: 7, hardness: 1, spacing: 0.6, count: 14, scatter: 5, jitter: 0.8, flow: 1 }), 'paint splatter dots'],
  fur: [P({ size: 40, tip: 'hair', bristles: 70, spacing: 0.04, follow: 1, flow: 0.7, tone: 0.5, jitter: 0.04, mode: 'mix', mix: 0.1, load: 0.99, autop: 1 }), 'many fine hairs along the stroke'],
  eraser: [P({ size: 20, hardness: 1, mode: 'erase', spacing: 0.06 }), 'hard eraser'],
  erasersoft: [P({ size: 40, hardness: 0.1, mode: 'erase', spacing: 0.08 }), 'soft eraser'],
  smudge: [P({ size: 30, hardness: 0.5, mode: 'smudge', smudge: 0.7, length: 0.88, spacing: 0.06 }), 'finger smudge'],
  blur: [P({ size: 36, hardness: 0.3, mode: 'blur', flow: 0.5, spacing: 0.08 }), 'local blur'],
  sharpen: [P({ size: 30, hardness: 0.3, mode: 'sharpen', flow: 0.5, spacing: 0.08 }), 'local sharpen'],
  dodge: [P({ size: 50, hardness: 0.1, mode: 'dodge', flow: 0.25, spacing: 0.08 }), 'lighten'],
  burn: [P({ size: 50, hardness: 0.1, mode: 'burn', flow: 0.25, spacing: 0.08 }), 'darken'],
  saturate: [P({ size: 50, hardness: 0.1, mode: 'saturate', flow: 0.3, spacing: 0.08 }), 'boost saturation'],
  desaturate: [P({ size: 50, hardness: 0.1, mode: 'desaturate', flow: 0.3, spacing: 0.08 }), 'reduce saturation'],
};
const normKey = (k) => String(k).replace(/[-_]/g, '').toLowerCase();
const ALIASES = { diameter: 'size', alpha: 'opacity', op: 'opacity', hard: 'hardness', space: 'spacing', round: 'roundness', rotation: 'angle', rot: 'angle', jitterrot: 'jitterangle', jitters: 'jitter', pressuresize: 'psize', pressureopacity: 'popacity', pressureflow: 'pflow', pressurecurve: 'pcurve', brushmode: 'mode', blendmode: 'blend' };
function coerce(name, raw, blendModes) {
  const [type, , a, b] = SCHEMA[name];
  if (type === N || type === B) {
    let v = typeof raw === 'number' ? raw : raw === true ? 1 : raw === false ? 0 : /^(on|yes|true)$/i.test(raw) ? 1 : /^(off|no|false)$/i.test(raw) ? 0 : parseFloat(raw);
    if (!Number.isFinite(v)) fail(`brush param ${name}: '${raw}' is not a number`);
    if (type === B) return v ? 1 : 0;
    return Math.min(b, Math.max(a, v));
  }
  if (type === E) {
    const list = name === 'blend' ? blendModes : b;
    const v = String(raw).toLowerCase();
    if (list && !list.includes(v)) fail(`brush param ${name}: '${raw}' invalid; use ${list.join('|')}`);
    return v;
  }
  return String(raw);
}
/** Resolve a preset name (with fuzzy suggestions). */
function preset(name) {
  const k = String(name).toLowerCase().replace(/[-_\s]/g, '');
  if (PRESETS[k]) return PRESETS[k][0];
  const s = suggest(k, Object.keys(PRESETS));
  return fail(`unknown brush '${name}'${s ? ` (did you mean '${s}'?)` : ''}; list: apainty help brushes`);
}
const brushKey = (n) => String(n).toLowerCase().replace(/[-_\s]/g, '');
/** Build final brush: defaults <- preset <- (saved-brush params) <- overrides (object with raw values). `custom` = project's saved brushes {key:{base,params}}. */
function makeBrush(presetName, overrides, blendModes, custom) {
  const b = {};
  for (const k of KEYS) b[k] = SCHEMA[k][1];
  const nm = presetName || 'round', key = brushKey(nm), saved = custom && Object.prototype.hasOwnProperty.call(custom, key) ? custom[key] : null;
  if (!saved && !PRESETS[key]) { const s = suggest(key, [...Object.keys(PRESETS), ...Object.keys(custom || {})]); fail(`unknown brush '${nm}'${s ? ` (did you mean '${s}'?)` : ''}; list: apainty help brushes${custom && Object.keys(custom).length ? ' / brush list' : ''}`); }
  Object.assign(b, preset(saved ? saved.base : nm));
  for (const [k0, v] of Object.entries(Object.assign({}, saved ? saved.params : {}, overrides || {}))) {
    let k = normKey(k0);
    if (ALIASES[k]) k = ALIASES[k];
    if (!SCHEMA[k]) continue;
    b[k] = coerce(k, v, blendModes);
  }
  b.name = nm;
  return b;
}
function resolveKey(k0) { let k = normKey(k0); if (ALIASES[k]) k = ALIASES[k]; return SCHEMA[k] ? k : null; }
module.exports = { brushKey, SCHEMA, KEYS, PRESETS, makeBrush, preset, resolveKey, normKey, coerce };
