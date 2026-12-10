'use strict';
// Brush parameter schema, presets and normalisation.
const { fail, suggest } = require('./util');
const X = require('./expr');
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
  tip: [E, 'round', ['round', 'square', 'bristle', 'chalk', 'sponge', 'hair', 'poly', 'star', 'ring', 'cross', 'diamond', 'triangle', 'pixel', 'blob', 'droplet', 'spark'], 'tip shape (poly/star/ring/cross/diamond/triangle/pixel are geometric; blob/droplet/spark generative)'],
  sides: [N, 5, 3, 12, 'poly/star tip corner count'],
  inner: [N, 0.45, 0.05, 0.95, 'star inner radius / ring inner radius / cross arm width (ratio)'],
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
  mode: [E, 'paint', ['paint', 'erase', 'mix', 'smudge', 'blur', 'sharpen', 'dodge', 'burn', 'saturate', 'desaturate', 'liquify', 'clone', 'filter', 'bristle', 'knife'], 'brush action (bristle = ArtRage-style per-bristle paint simulation, knife = palette knife; liquify/clone/filter = Procreate-style retouch brushes)'],
  thick: [N, 0, 0, 1, 'bristle/knife: paint thickness deposited into the layer height map (impasto; lit by `light`, shows canvas grain through thin paint)'],
  dry: [N, 0.3, 0, 1, 'bristle: how fast the bristles run out of paint along the stroke (0 never, 1 within ~4 brush widths): dry-brush streaks'],
  pickup: [N, 0.3, 0, 1, 'bristle/knife: how much wet paint under the brush is picked up and carried (colour mixing in RYB)'],
  thin: [N, 0, 0, 1, 'bristle: thinners - dilutes paint (transparent, smoother, less thickness, wider bristles)'],
  flat: [N, 0.6, 0, 1, 'knife: how strongly the blade levels paint thickness'],
  granul: [N, 0, 0, 1, 'watercolour granulation: pigment pools in the valleys of the canvas/paper grain'],
  bloom: [N, 0, 0, 1, 'watercolour blooms / back-runs: cauliflower blotches with darker rims inside washes'],
  fx: [S, '', null, null, 'mode=filter: filter painted by the brush, e.g. "blur radius=6" | "hsl hue=30" | "halftone size=6" | "glitch type=wave"'],
  liq: [E, 'push', ['push', 'twirl', 'twirlccw', 'pinch', 'expand', 'crystals', 'edge', 'reconstruct'], 'mode=liquify behaviour'],
  distort: [N, 0.5, 0, 1, 'liquify strength'],
  clone: [S, '', null, null, 'mode=clone: source point "x,y" that maps to the first stroke point'],
  cloneoff: [S, '', null, null, 'mode=clone: source offset "dx,dy" (source = dab + offset)'],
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
  smooth: [N, 0, 0, 1, 'stroke stabilisation: smooths the input path (vector-like lines)'],
  aa: [B, 1, 0, 1, 'anti-aliasing; 0 = hard pixel edges'],
  snap: [N, 0, 0, 256, 'snap dab centres to an N px grid (pixel-art / mosaic look)'],
  build: [E, 'over', ['over', 'max', 'add'], 'how dabs accumulate in one stroke: over (default) | max (flat uniform glaze) | add (intense)'],
  levels: [N, 0, 0, 16, 'posterise stroke coverage into N flat bands (cel-shaded softness)'],
  dither: [N, 0, 0, 1, 'ordered-dither the stroke coverage (digital airbrush)'],
  pattern: [E, 'none', ['none', ...X.PATTERNS], 'procedural pattern applied to the stroke coverage'],
  pmode: [E, 'mask', ['mask', 'threshold'], 'pattern as mask (stripes/dots) or as halftone threshold (coverage -> dot size)'],
  pscale: [N, 8, 1, 400, 'pattern cell/period px'],
  pangle: [N, 0, -360, 360, 'pattern angle deg'],
  pduty: [N, 0.5, 0.02, 0.98, 'pattern mask fill ratio'],
  pamount: [N, 1, 0, 1, 'pattern strength'],
  cgrad: [S, '', null, null, 'colour gradient stops along the stroke e.g. "#f00 #ff0:0.5 #00f" (Black Ink gradient colour)'],
  cmap: [S, 't', null, null, 'expression 0..1 that indexes cgrad (default t = position along stroke; try speed, pressure, length/300)'],
  cpick: [E, 'off', ['off', 'start', 'dab'], 'colour from canvas: start = autopick at stroke start, dab = image-based, per dab'],
  csrc: [S, 'all', null, null, 'cpick source: all (visible composite) | layer | layer id/name (reference image)'],
  shade: [S, '', null, null, 'per-pixel coverage expression, vars u v r th x y pressure speed length total t seed size rand (brush shader)'],
  ctlsize: [S, '', null, null, 'controller: expression for size (var base = current value; also pressure speed length total t index time x y dir curv rand seed size)'],
  ctlflow: [S, '', null, null, 'controller for per-dab alpha 0..1'],
  ctlangle: [S, '', null, null, 'controller for tip angle (degrees)'],
  ctlroundness: [S, '', null, null, 'controller for roundness 0.05..1'],
  ctlhardness: [S, '', null, null, 'controller for hardness 0..1'],
  ctlspacing: [S, '', null, null, 'controller for dab spacing'],
  ctlscatter: [S, '', null, null, 'controller for scatter (x size)'],
  ctloffset: [S, '', null, null, 'controller for sideways offset px (perpendicular to the stroke): waves, helices'],
  ctlhue: [S, '', null, null, 'controller for hue shift (degrees)'],
  ctlsat: [S, '', null, null, 'controller for saturation shift -1..1'],
  ctllight: [S, '', null, null, 'controller for lightness shift -1..1'],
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
  // ---- digital / generative brushes (Black Ink-style: computed, not simulated media) ----
  neon: [P({ size: 14, hardness: 0.25, spacing: 0.05, blend: 'linear-dodge', flow: 0.55, smooth: 0.3 }), 'additive glow line; stack strokes to burn to white'],
  vector: [P({ size: 4, hardness: 1, spacing: 0.04, smooth: 0.9, taper: '0.08,0.08' }), 'perfectly smooth constant-width vector-like line'],
  lineart: [P({ size: 5, hardness: 1, spacing: 0.04, smooth: 0.7, psize: 0.7, pcurve: 1.1, autop: 1, taper: '0.15,0.25' }), 'stabilised pressure line art with tapered ends'],
  pixel: [P({ size: 4, tip: 'pixel', hardness: 1, aa: 0, snap: 4, spacing: 0.5 }), 'pixel-art block brush (snaps to a grid = size)'],
  mosaic: [P({ size: 16, tip: 'pixel', hardness: 1, aa: 0, snap: 16, spacing: 0.5, cpick: 'dab', csrc: 'all' }), 'blocks coloured from what is already on the canvas (pixelate by hand)'],
  dither: [P({ size: 60, hardness: 0, flow: 0.35, spacing: 0.06, dither: 1 }), 'ordered-dither airbrush (1-bit digital gradient)'],
  cel: [P({ size: 50, hardness: 0.1, flow: 0.9, spacing: 0.06, levels: 3 }), 'soft brush quantised into flat cel bands'],
  halftone: [P({ size: 70, hardness: 0, flow: 0.1, spacing: 0.06, pattern: 'dots', pmode: 'threshold', pscale: 7, pangle: 45 }), 'halftone dots whose size follows build-up'],
  scanline: [P({ size: 60, hardness: 0.2, flow: 0.6, spacing: 0.06, pattern: 'stripes', pscale: 4, pangle: 0 }), 'airbrush cut into scanlines'],
  hatch: [P({ size: 40, hardness: 0.3, flow: 0.85, spacing: 0.06, pattern: 'hatch', pscale: 5, pangle: 45, pduty: 0.35 }), 'hatching shading'],
  crosshatch: [P({ size: 44, hardness: 0.3, flow: 0.85, spacing: 0.06, pattern: 'crosshatch', pscale: 6, pangle: 45, pduty: 0.3 }), 'cross-hatching'],
  prism: [P({ size: 12, hardness: 1, spacing: 0.05, smooth: 0.4, cgrad: '#ff3b3b #ffd23b #3bff6e #3bd7ff #6b3bff #ff3bd7 #ff3b3b', cmap: 'fract(length/420)' }), 'rainbow that travels along the stroke'],
  heat: [P({ size: 16, hardness: 0.6, spacing: 0.05, cgrad: '#05010f #4b0a7a #d3342b #ff9a1f #fff3a0', cmap: 'speed*1.7+pressure*0.2', psize: 0.4, autop: 1 }), 'thermal colour driven by pen speed'],
  ribbon: [P({ size: 30, tip: 'square', roundness: 0.5, follow: 1, hardness: 1, spacing: 0.04, ctlroundness: 'abs(sin(length*0.03))*0.92+0.06' }), 'twisting ribbon (width driven by distance travelled)'],
  sine: [P({ size: 6, hardness: 1, spacing: 0.1, ctloffset: 'sin(length*0.06)*size*3' }), 'wave line oscillating around the path'],
  spikes: [P({ size: 24, tip: 'star', sides: 3, inner: 0.2, follow: 1, hardness: 1, spacing: 0.7, ctlsize: 'base*(0.35+0.65*noise(length*0.04))' }), 'thorn/crystal spikes with noise-driven size'],
  bubbles: [P({ size: 22, tip: 'ring', inner: 0.8, hardness: 0.9, spacing: 1.4, scatter: 0.3, jitter: 0.75, flow: 0.9, jittercolor: 0.2 }), 'scattered hollow bubbles'],
  confetti: [P({ size: 14, tip: 'star', sides: 5, hardness: 1, spacing: 1.1, count: 2, scatter: 2, jitterangle: 1, jitter: 0.5, jittercolor: 0.7 }), 'random colourful stars'],
  sparks: [P({ size: 30, tip: 'spark', spacing: 0.7, scatter: 0.4, jitterangle: 1, jitter: 0.6, flow: 0.9, blend: 'screen' }), 'radial sparks (screen blend)'],
  droplets: [P({ size: 26, tip: 'droplet', spacing: 0.9, jitterangle: 1, jitter: 0.35, hardness: 0.95 }), 'ink droplets with satellites'],
  blobby: [P({ size: 34, tip: 'blob', spacing: 0.3, jitterangle: 1, jitter: 0.15, hardness: 0.95 }), 'blobby noise shapes'],
  dashed: [P({ size: 6, hardness: 1, spacing: 0.05, shade: 'step(0.4, fract(length/(size*3)))' }), 'dashed line (shader-based)'],
  dotted: [P({ size: 7, hardness: 1, spacing: 2.2 }), 'dotted line'],
  glitchpen: [P({ size: 30, tip: 'square', roundness: 0.18, hardness: 1, aa: 0, spacing: 0.35, snap: 2, jitter: 0.5, jitteropacity: 0.5, jittercolor: 0.5, ctlscatter: 'rand*0.8' }), 'blocky digital glitch strokes'],
  // ---- Procreate-style retouch brushes ----
  liquify: [P({ size: 90, hardness: 0.2, spacing: 0.12, mode: 'liquify', liq: 'push', distort: 0.8 }), 'Liquify push: drag pixels along the stroke'],
  twirl: [P({ size: 90, hardness: 0.2, spacing: 0.1, mode: 'liquify', liq: 'twirl', distort: 0.6 }), 'Liquify twirl clockwise (use liq=twirlccw to reverse)'],
  pinch: [P({ size: 90, hardness: 0.2, spacing: 0.1, mode: 'liquify', liq: 'pinch', distort: 0.6 }), 'Liquify pinch (shrink towards brush centre)'],
  expand: [P({ size: 90, hardness: 0.2, spacing: 0.1, mode: 'liquify', liq: 'expand', distort: 0.6 }), 'Liquify expand (bloat away from centre)'],
  crystals: [P({ size: 70, hardness: 0.4, spacing: 0.1, mode: 'liquify', liq: 'crystals', distort: 0.7 }), 'Liquify crystals (spiky outward pushes)'],
  clone: [P({ size: 40, hardness: 0.5, spacing: 0.08, mode: 'clone' }), 'Clone stamp: needs clone="x,y" (source for first point) or cloneoff="dx,dy"'],
  fxbrush: [P({ size: 60, hardness: 0.3, spacing: 0.08, mode: 'filter', fx: 'blur radius=4' }), 'Pencil filter: paints any filter (set fx="...") onto the layer'],
  // ---- ArtRage-style simulated traditional media (see docs/AGENT.md "Traditional media") ----
  artoil: [P({ size: 30, mode: 'bristle', tip: 'bristle', bristles: 60, hardness: 0.9, spacing: 0.03, follow: 1, load: 0.95, dry: 0.28, pickup: 0.35, mix: 0.3, reload: 0, thick: 0.6, grain: 0.7, graintype: 'canvas', grainscale: 2, tone: 0.5, psize: 0.2, autop: 1 }), 'ArtRage oil: every bristle carries its own paint (runs dry, picks up + mixes wet colour, builds thickness)'],
  artflat: [P({ size: 40, mode: 'bristle', tip: 'hair', bristles: 80, hardness: 0.9, spacing: 0.03, follow: 1, load: 0.95, dry: 0.25, pickup: 0.3, mix: 0.25, reload: 0, thick: 0.55, grain: 0.6, graintype: 'canvas', grainscale: 2, tone: 0.45, autop: 1 }), 'ArtRage flat oil brush: wide chisel of bristles, parallel streaks'],
  artfilbert: [P({ size: 34, mode: 'bristle', tip: 'bristle', bristles: 56, roundness: 0.55, hardness: 0.9, spacing: 0.03, follow: 1, angle: 0, load: 0.95, dry: 0.25, pickup: 0.3, mix: 0.3, reload: 0, thick: 0.55, grain: 0.6, graintype: 'canvas', grainscale: 2, tone: 0.45, autop: 1 }), 'ArtRage filbert: oval bristle bundle'],
  artdry: [P({ size: 36, mode: 'bristle', tip: 'hair', bristles: 90, hardness: 0.9, spacing: 0.03, follow: 1, load: 0.78, dry: 0.9, pickup: 0.15, mix: 0.1, reload: 0, thick: 0.35, grain: 1, graintype: 'canvas', grainscale: 2.2, tone: 0.5, autop: 1 }), 'dry brush: paint only catches on the canvas tooth, broken streaks'],
  artknife: [P({ size: 64, mode: 'knife', tip: 'square', roundness: 0.14, angle: 90, follow: 1, hardness: 0.95, spacing: 0.15, smudge: 0.85, length: 0.92, pickup: 0.6, flat: 0.75, load: 0, thick: 0.3 }), 'ArtRage palette knife: drags and levels wet paint, crisp edges, flattens thickness'],
  artknifeload: [P({ size: 64, mode: 'knife', tip: 'square', roundness: 0.14, angle: 90, follow: 1, hardness: 0.95, spacing: 0.15, smudge: 0.9, length: 0.94, pickup: 0.35, flat: 0.7, load: 0.9, thick: 0.6 }), 'palette knife loaded with the current colour (lays slabs of paint)'],
  artthin: [P({ size: 44, mode: 'bristle', tip: 'bristle', bristles: 50, hardness: 0.85, spacing: 0.03, follow: 1, load: 0.25, dry: 0.05, pickup: 0.9, mix: 0.6, reload: 0, thin: 0.8, thick: 0.1, flow: 0.6, tone: 0.2, autop: 1 }), 'ArtRage thinners: dissolves wet paint and drags it out transparently'],
  artgloop: [P({ size: 20, mode: 'bristle', tip: 'round', bristles: 1, hardness: 0.7, spacing: 0.05, load: 1, dry: 0, pickup: 0.05, mix: 0.1, reload: 0.1, thick: 1, grain: 0, psize: 0.35, autop: 1 }), 'ArtRage gloop pen: fat glossy bead of thick paint (needs `light`)'],
  artroller: [P({ size: 120, mode: 'bristle', tip: 'hair', bristles: 240, roundness: 1, hardness: 0.95, spacing: 0.02, follow: 1, load: 0.9, dry: 0.12, pickup: 0.1, mix: 0.1, reload: 0, thick: 0.25, grain: 0.9, graintype: 'canvas', grainscale: 2, tone: 0.15 }), 'paint roller: broad even coat that skips over the canvas tooth'],
  artwater: [P({ size: 36, hardness: 0.4, spacing: 0.05, flow: 0.25, opacity: 0.7, blend: 'multiply', wet: 1, bleed: 3, granul: 0.7, bloom: 0.5, grain: 0.35, graintype: 'canvas', grainscale: 2.2, psize: 0.15, popacity: 0.4, autop: 1 }), 'ArtRage watercolour: granulation, wet edges, blooms (glaze by repeating)'],
  artwash: [P({ size: 110, hardness: 0.15, spacing: 0.08, flow: 0.16, opacity: 0.55, blend: 'multiply', wet: 0.8, bleed: 5, granul: 0.8, bloom: 0.7, grain: 0.3, graintype: 'canvas', grainscale: 2.5 }), 'big wet wash with back-runs'],
  artpencil: [P({ size: 3.5, hardness: 0.8, spacing: 0.04, grain: 1, graintype: 'canvas', grainscale: 1.5, psize: 0.25, pflow: 0.7, popacity: 0.35, autop: 1, opacity: 0.95, flow: 0.8 }), 'graphite that only takes on the canvas tooth; press harder to fill it'],
  artcrayon: [P({ size: 16, tip: 'chalk', hardness: 0.9, spacing: 0.06, grain: 1, graintype: 'canvas', grainscale: 1.8, jitterangle: 1, flow: 0.9, psize: 0.15, popacity: 0.6, pflow: 0.5, autop: 1 }), 'wax crayon: waxy layered strokes with tooth gaps'],
  artpastel: [P({ size: 30, tip: 'chalk', hardness: 0.8, spacing: 0.07, grain: 0.95, graintype: 'canvas', grainscale: 2.2, jitterangle: 1, flow: 0.85, mode: 'mix', mix: 0.35, load: 0.96, popacity: 0.5, pflow: 0.4, autop: 1 }), 'soft pastel: crumbly, smears into the colours below'],
  artfelt: [P({ size: 12, hardness: 0.95, spacing: 0.04, blend: 'multiply', opacity: 0.8, flow: 0.9, grain: 0.15, graintype: 'canvas', grainscale: 1.8, psize: 0.1, autop: 1 }), 'felt pen: smooth translucent ink that darkens where it overlaps'],
  // ---- anime / Pixiv illustration toolkit (see docs/AGENT.md "Anime") ----
  gpen: [P({ size: 5, hardness: 1, spacing: 0.03, psize: 0.9, pcurve: 0.95, autop: 1, smooth: 0.5, taper: '0.1,0.3' }), 'G-pen: the anime line-art pen (pressure width, tapered ends, stabilised); use p=nuki for iri-nuki'],
  maru: [P({ size: 2.6, hardness: 1, spacing: 0.03, psize: 0.6, pcurve: 1, autop: 1, smooth: 0.55, taper: '0.06,0.2' }), 'Maru pen: fine detail line (eyes, lashes, fingers)'],
  lash: [P({ size: 4.5, hardness: 1, spacing: 0.03, psize: 0.95, autop: 1, smooth: 0.45, taper: '0.02,0.65' }), 'eyelash flick: thick root, needle tip'],
  hairstrand: [P({ size: 26, tip: 'hair', bristles: 14, hardness: 1, spacing: 0.03, follow: 1, psize: 0.5, autop: 1, smooth: 0.6, taper: '0.05,0.5', flow: 1 }), 'bundle of fine hair strands that follow the stroke (hair rendering)'],
  hardair: [P({ size: 60, hardness: 0.78, spacing: 0.05, flow: 0.55, opacity: 0.95, build: 'max', smooth: 0.2 }), 'hard-edged airbrush for flat/cel colour with a crisp but anti-aliased edge'],
  blush: [P({ size: 70, hardness: 0, spacing: 0.06, flow: 0.12, grain: 0.18, graintype: 'noise', grainscale: 1, pflow: 0.4, autop: 1 }), 'cheek blush / soft skin shading airbrush with a hint of noise'],
  atsunuri: [P({ size: 38, hardness: 0.7, spacing: 0.05, mode: 'mix', mix: 0.38, load: 0.96, reload: 0.03, flow: 1, tone: 0.08, psize: 0.3, autop: 1 }), '"thick painting" (厚塗り) round brush: opaque, blends into wet neighbours'],
  pixblend: [P({ size: 44, hardness: 0.3, mode: 'smudge', smudge: 0.55, length: 0.72, spacing: 0.06 }), 'soft colour blender for atsunuri / gradient skin'],
  glint: [P({ size: 20, tip: 'star', sides: 4, inner: 0.14, hardness: 1, spacing: 1.6, blend: 'screen' }), 'four-point sparkle glint (screen); dot it on highlights'],
  waterpix: [P({ size: 40, hardness: 0.9, spacing: 0.05, flow: 0.7, opacity: 0.78, wet: 1, bleed: 1.2, granul: 0.3, grain: 0.2, graintype: 'paper', grainscale: 2, autop: 1 }), 'Pixiv "transparent watercolour": opaque-ish wash with a darker pooled rim'],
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
const normKey = (k) => String(k).replace(/[-_.]/g, '').toLowerCase();
const ALIASES = { stabilize: 'smooth', stabilise: 'smooth', stabilization: 'smooth', ctlopacity: 'ctlflow', ctlrotation: 'ctlangle', ctlrot: 'ctlangle', ctlwave: 'ctloffset', ctlcolor: 'ctlhue', gradient: 'cgrad', colorgradient: 'cgrad', colormap: 'cmap', colorpick: 'cpick', colorsource: 'csrc', shader: 'shade', diameter: 'size', alpha: 'opacity', op: 'opacity', hard: 'hardness', space: 'spacing', round: 'roundness', rotation: 'angle', rot: 'angle', jitterrot: 'jitterangle', jitters: 'jitter', pressuresize: 'psize', pressureopacity: 'popacity', pressureflow: 'pflow', pressurecurve: 'pcurve', brushmode: 'mode', blendmode: 'blend' };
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
  const sv = String(raw);
  if (sv && (name.startsWith('ctl') || name === 'shade' || name === 'cmap')) X.check(sv);
  return sv;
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
