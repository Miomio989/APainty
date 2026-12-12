# APainty - agent manual (compressed)
Raster painting CLI for AI agents. State persists in a project dir between calls. You paint with numeric commands, then LOOK with `view`. No GUI.

## Basics
- Coords: canvas px, origin top-left, x right, y down. Pressure 0..1. Colors: `#rgb #rrggbb #rrggbbaa name rgb() hsl() hsv() @swatch`.
- Project dir: `-p DIR` or env APAINTY_PROJECT (default `./.apainty`). Create: `apainty new 1024x768 [bg=#fff|none] [name=] [dpi=] [force=1 to overwrite an existing project]` -> layers `Background`(filled) + `Layer 1`(active, empty).
- Run one command: `apainty stroke pts="10,10 90,40"`. Batch (FAST, preferred): `apainty run script.txt` | `apainty run - <<'EOF' ... EOF` | `apainty -c "cmd1 ; cmd2"`.
- Script: one command per line or ` ; ` separated; `"quotes"` for values with spaces; `//` comments. Keys are case/-/_ insensitive: `jitter-angle`=`jitterangle`. Unknown keys/typos are errors with suggestions.
- Flags (before command): `-k` keep going after error, `--atomic` roll back whole batch on error. Failed command leaves no partial change. Exit code 1 on error.
- Every mutating command = 1 undo step. `undo [n]`, `redo [n]`, `history`. Undo is cheap and persistent: experiment freely.
- `apainty open img.png|jpg` starts from an image (PNG, baseline/progressive JPEG). `apainty help [topic]`.

## Workflow (recommended)
1. `new`, then `view` to confirm. 2. Block in big shapes on separate layers (sky/ground/subject): `layer new name=..`, `rect/ellipse/polygon/shape d=`/`fill`/`gradient`.
3. Refine with brushes (`brush oil ...` + `stroke`). Work big -> small; reduce `size` as detail grows.
4. After every few commands `view`. For detail: `view at=x,y zoom=4` or `view rect=x,y,w,h zoom=6`. Read coordinates off the ruler/grid, or `pick x,y` / `palette` to check colors.
5. Use layers for anything you may redo (line art, shadows `blend=multiply`, light `blend=screen|overlay|color-dodge`, clipped details `clip=1`). Group with `layer group`.
6. Mixing brushes (oil, pastel, smudge, mode=mix) pick up color only from the ACTIVE layer (`sample=all` to also read layers below). Do not paint oil directly on an opaque white Background if you want clean colors; use a transparent layer.
7. `export out.psd` keeps layers; `export out.png|jpg` flattens.

## Strokes
`stroke pts="x,y[,p] x,y[,p] ..."` - smooth Catmull-Rom curve THROUGH the points (>=3 pts; `curve=0` = polyline). Optional per-point pressure p.
`stroke d="M10 10 C 40 0 80 40 120 10 S ..."` - SVG path (M L H V C S Q T A Z, abs/rel); each subpath is one stroke.
`line "x,y x,y ..."` / `poly pts=... close=1` straight segments. `dot x,y` single dab.
Stroke options: `brush= color= layer= mask=1 sym=off close=1 curve=0|1` + any brush param (below, one-shot, not sticky).
Pressure when none given: constant 1 (or natural ramp for brushes with autop=1: ink, pencil, oil...). Override: `p=flat|bell|rise|fall|natural|pulse|nuki|swell` or list `p=0.2,1,0.3` (spread evenly along stroke). `taper=0.2,0.3` (fractions in,out) shrinks ends.
Strokes are rendered in one pass: `opacity` caps the whole stroke, `flow` builds up per dab.
Sticky state: `brush <preset> [params]` selects preset (clears overrides); `brush size=30 opacity=.5` changes only those; `brush color=#c33` or `color #c33`. `symmetry x|y|xy|radial n=6 [axis=x,y]|off` mirrors all strokes AND filled shapes/outlines/gradients (`sym=off` on a command bypasses it) (default axis = canvas centre).

## Brushes
Presets:
{{BRUSHES}}
Own brushes (per project, persistent): `brush save NAME [param=..]` stores the current brush + params (base preset kept) and selects it; `brush NAME`, `stroke brush=NAME`, `brush list`, `brush del NAME`.
Params (stroke or `brush`):
{{BRUSHPARAMS}}
Modes: paint (normal), erase, mix (wet oil: picks up + mixes colors on layer, RYB pigment mixing: blue+yellow=green), smudge, blur, sharpen, dodge, burn, saturate, desaturate. `blend=` applies stroke onto the layer with a blend mode (watercolor/marker use multiply).
Look recipes: oil = `oil`/`oilflat` (bristles, relief); thick impasto = `impasto`; clean flat color = `gouache`/`round`; glazes = `watercolor` (build passes); soft shading = `soft`/`airbrush` with low `flow` or `opacity`; line art = `ink`/`pen`; texture = `chalk charcoal pencil sponge splatter`.

## Digital brushes (computed, not simulated media)
Black Ink idea: a brush is a *program* - any parameter can be driven by stroke signals; colour can come from a gradient, the canvas or a reference layer; tips/patterns are generative. Presets: neon vector lineart pixel mosaic dither cel halftone scanline hatch crosshatch prism heat ribbon sine spikes bubbles confetti sparks droplets blobby dashed dotted glitchpen.
- **Controllers** `ctl.<param>=EXPR` (param: size flow angle roundness hardness spacing scatter offset hue sat light). EXPR sees `base` (value it replaces) + signals: `pressure speed length total t index time x y dir curv rand seed size` (`length` px travelled, `t` 0..1 along stroke, `speed` from input-point spacing: denser points = slower, 0.5 = uniform, `dir` deg, `curv` -1..1 bend, `rand` per-dab random). Operators `+ - * / % ^ < > == && || ?:`; funcs `sin cos abs min max clamp mix step smoothstep map ease easeinout saw tri sine sq noise noise2 fbm2 hash bayer stripes dots checker cells fract mod pow sqrt exp log floor round sign`; consts `pi tau e`. Result is clamped to the param range. `offset` = sideways px (waves/helices): `ctl.offset="sin(length*.06)*size*3"`. Examples: `ctl.size="base*(0.3+0.7*pressure)"`, `ctl.angle="length*3"`, `ctl.hue="t*120"`, `ctl.flow="noise(length*.05)"`.
- **Signals** (reusable named controllers): `signal wob="sin(length*.05)*.5+.5"` then `ctl.size="base*(.4+wob)"`; `signal list|del NAME`. Lowercase names; may reference each other.
- **Colour sources**: `cgrad="#f00 #ff0:0.5 #00f" cmap=EXPR` (EXPR 0..1 indexes the gradient; default `t`; try `speed`, `fract(length/300)`); `cpick=start` autopicks the visible canvas colour at stroke start; `cpick=dab csrc=all|layer|ID` image-based (colour of canvas/reference layer under each dab: mosaic, repaint from a photo layer).
- **Shader** `shade=EXPR` multiplies coverage per pixel; vars `u v` (-1..1 in tip), `r th` (polar), `x y` canvas, plus pressure speed length total t seed size rand. `shade="step(.4,fract(length/(size*3)))"` = dashes; `shade="1-r^3"` = custom falloff.
- **Patterns** `pattern=stripes|hatch|crosshatch|dots|checker|grid|waves|rings|noise|bayer|cells pscale= pangle= pduty= pamount= pmode=mask|threshold` (threshold = halftone/dither: coverage sets dot size). Canvas-anchored, so overlapping strokes align.
- **Digital finish**: `aa=0` hard pixel edges; `snap=N` dab centres on an N-px grid; `levels=N` flat bands; `dither=0..1` ordered dither; `build=over|max|add` (max = perfectly flat stroke alpha even with low flow); `smooth=0..1` stabilises the input path (vector-smooth lines); `taper=in,out`.
- **Tips** `tip=poly|star|diamond|triangle|ring|cross|pixel|blob|droplet|spark` (+ `sides= inner=`), `follow=1` to aim along the stroke, `count/scatter/jitter*` for generative scatter.
Recipes: glowing line = `neon` on a dark layer; pixel art = `pixel` (size = pixel size); cel shading = `cel` with `lock=alpha`; halftone shading = `halftone color=..`; rainbow/thermal lines = `prism`/`heat`; reference repaint = `import photo.jpg name=ref` then `brush mosaic csrc=ref size=12 snap=12`.

## Procreate-style tools
- **Adjustments** (`filter NAME ..` on layer/selection): `colorbalance shadows=cr,mg,yb midtones=.. highlights=.. [preserve=1]` (or `tone=mid cr= mg= yb=`; -100..100) | `recolor from=#c to=#c [tol=30 soft=20 light=0]` | `bloom threshold=.6 radius=24 amount=.8 transition=.3` | `glitch type=signal|artifact|wave|diverge amount=.5 seed= [period= dir=h|v angle=]` | `halftone type=newspaper|screen|fullcolor size=8 angle=45` | `chroma type=perspective|displacement amount=4 [center= angle=]` | `zoomblur amount=.2 center=x,y` / `spinblur angle=12 center=x,y` (Perspective blur: positional) ; `filter motion` = directional | `twirl radius= angle= center=` | `bulge amount=-1..1 radius= center=` | `perlin amount= scale= octaves= mono=` . Existing: hsl (Hue/Sat/Bright), curves, gradmap, blur, sharpen, noise.
- **Pencil filters** (paint an adjustment with a brush): `stroke pts=.. brush=fxbrush fx="blur radius=6" size=60` (any `filter` as fx; limited by selection/alpha lock).
- **Liquify**: `stroke pts=.. brush=liquify|twirl|pinch|expand|crystals` or `mode=liquify liq=push|twirl|twirlccw|pinch|expand|crystals|edge|reconstruct distort=0..1 size=`. Push drags pixels along the stroke; others act per dab (spacing/flow scale strength).
- **Clone**: `stroke pts="x,y .." brush=clone clone="sx,sy"` (source point of the first stroke point; offset kept) or `cloneoff="dx,dy"`; `sample=all` clones the visible composite.
- **QuickShape**: `quickshape pts="rough points" [kind=auto|line|arc|ellipse|circle|rect|polygon|triangle] [close=1]` recognises the rough path and draws the clean shape with the current brush (prints what it found). Give corner points for polygons/rectangles.
- **Drawing guides + Assisted Drawing**: `guide grid [size=64 angle=0] | iso [size=64] | persp vp="x,y [x,y x,y]" [rays=24]`, `assist=1` (or `guide assist on|off`) straightens roughly straight strokes onto the guide (grid: H/V; iso: vertical, +-30deg; persp: lines to the vanishing points); `stroke .. assist=0` bypasses. `view guide=1` overlays it. `guide off`. (Symmetry guide = `symmetry`.)
- **Selections**: `select save NAME|load NAME [mode=add|sub|intersect]|delsaved NAME|saved`; `copy` / `cut` = Copy&Paste / Cut&Paste of the selection (or whole layer) to a new layer above.
- **Reference layer** `layer set ID ref=1`: `fill`, `colordrop` and `select color` then sample that layer (line art) by default - colour on another layer. **ColorDrop**: `colordrop x,y color=.. [tol=10 gap=4]` (= `fill`); `gap=N` closes outline gaps up to ~2N px so paint cannot leak.
- **Canvas**: `canvas flip=h|v rotate=90|180|270` (all layers/masks/selection); `warp pins="x,y>x2,y2 .." [radius=150 falloff=2]` mesh-style drag warp (radius should exceed the drag distance); transform options as before (`transform quad=` = Distort, `skew=` = Freeform).
- **Colour**: `harmony base=#c33 scheme=complementary|split|analogous|triadic|tetradic|square|monochrome [n=5 save=pal]` (saves @pal1..); `histogram [sample=all|layer rect=..]` exposure check; `palette`/`pick` as before. **Text**: `text "Hello" x y [size=32 color= align=left|center|right rot= tracking=]` (built-in 5x7 pixel font, upper-case; multi-line with \n).
- **Generative** (Black Ink style, any brush incl. controllers/gradients): `generate flow|hatch|stipple|spiral|rings [rect=x,y,w,h] [n=] ...` - flow: `n len scale turns dir`; hatch: `dir gap cross=1 wobble`; stipple: `n from=ID|all gamma` (dots weighted by darkness of the source = digital stippling/tone); spiral: `at= r= turns=`; rings: `at= n= r=`. One undo step. `tile [from=x,y,w,h] [to=x,y,w,h] [mirror=1 brick=.5]` repeats a cell (seamless patterns / tiling operator), `offset dx dy` wraps the layer to check seams.


## Layers & masks
`layer new [name=] [blend=] [opacity=] [clip=1] [into=G] [above=ID] [below=ID] [fill=color] [group=1]` (new layer becomes active; default above active)
`layer select|del|dup|rename|show|hide|clear|merge|ungroup ID` ; `layer set ID opacity= blend= visible= clip= lock=none|alpha|all name=` ; `layer move ID up|down|top|bottom|into=G|above=ID|below=ID` ; `layer group 3,4 name=G` ; `layer merge [ID]` merges down (group -> rasterised) ; `layer flatten [bg=]` ; `layer list`. ID = `3`, `L3` or name.
Target any command at a non-active layer with `layer=ID`. `lock=alpha` paints only where pixels exist (keeps silhouette).
Blend modes: {{BLENDS}}
Clip (`clip=1`): layer is clipped to the alpha of the layer below it (clipping mask). Layer masks: `mask add [white|black|sel|alpha]`, `mask edit on|off` (strokes/fills then paint the mask: white shows, black hides, eraser=black), `mask apply|del|invert|enable|disable`.

## Shapes, fills
`rect x y w h [r=radius rot=deg]` `ellipse cx cy rx [ry] [rot=]` `polygon pts="..."` `star cx cy r [n=5 inner=.5 rot=]` `shape d="svg path" [rule=evenodd]`.
Shape options: `fill=color stroke=color sw=width opacity= blend= erase=1`; gradient fill: `gradient="#f00 #00f" gtype=linear|radial|.. gfrom=x,y gto=x,y`. No fill/stroke given -> filled with current color. Anti-aliased.
`fill x,y [color= tol=10 contig=1 grow=1 feather=0 aa=1 sample=layer|all|ID]` bucket fill; `sample=ID` reads another layer (e.g. line art) so you can color on a separate layer. tol = 0..100 %. `grow` expands to cover anti-aliased line halos.
`fill [color=]` (no point) fills the selection/whole layer. `clear` erases selection/layer.
`gradient type=linear|radial|angle|reflected|diamond from=x,y to=x,y stops="#fff #888:0.4 #000" [repeat=1 dither=1 space=linear smooth=1 opacity= blend=]` fills selection/whole layer (stops pos 0..1, default even).

## Selection (limits fill, stroke, filter, transform)
`select rect x y w h` | `ellipse cx cy rx [ry]` | `poly "x,y x,y .."` | `path d=..` | `color x,y [tol contig sample]` | `alpha [layer]` | `all|none|invert` | `grow n|shrink n|feather n`. Options `mode=replace|add|sub|intersect feather=px`. Selection is soft (antialiased/feathered). No selection = everything.

## Filters / transforms
`filter <name> [args]` on active layer (or `layer=`), limited by selection. Names: {{FILTERS}}
 blur radius=4 | motion dist=20 angle=0 | sharpen amount=1 radius=2 | glow amount=.6 radius=12 | noise amount=12 mono=1 seed= | levels in-black= in-white= gamma= out-black= out-white= channels=rgb | curves points="0,0 128,150 255,255" channels= | brightness brightness=-100..100 contrast= | hsl hue=-360..360 sat=-100..100 light=-100..100 | colorize hue= sat= | invert | desaturate amount= | threshold level= | posterize levels= | gradmap stops="#000 #fff" | pixelate size= | kuwahara radius=3 (painterly) | edges strength= | distort amount=8 scale=40 | clouds scale=120 octaves=5 stops="#000 #fff" amount=1 contrast=2.2 seed= (fractal clouds/fog/texture over layer; use blend=screen/overlay layers) | vignette amount=.6 radius=.6 softness=.6 color=#000 center=x,y | scales size=18 aspect=.9 angle=0 amount=.8 vary=.12 dir=135 edge=1 wobble=0 seed= (overlapping lit scales as a neutral-grey relief for a blend=overlay|soft-light layer: dragon hide, fish scales, shingles)
`transform [move=dx,dy] [rotate=deg] [scale=s|sx,sy] [skew=ax[,ay]] [flip=h|v] [pivot=x,y]`; perspective/corner-pin: `transform quad="TLx,TLy TRx,TRy BRx,BRy BLx,BLy" [from=x,y,w,h]` maps the source rect (default: selection or whole layer) onto the quad (content outside `from` is dropped); shortcuts `move dx dy`, `rotate deg`, `scale s`, `flip h|v`. Transforms the layer (or only the selected pixels). Pivot default = canvas/selection centre.
Canvas: `crop x y w h`, `canvassize w h [anchor=center|topleft..]`, `resize w h | scale=0.5 [kernel=linear|nearest]`, `bg color|none` (document background for view/jpg/psd composite).

## View / inspect
`view [out=path] [rect=x,y,w,h | at=x,y zoom=4 size=640x480] [zoom=] [max=900] [grid=auto|N|0] [rulers=0|1] [layers=ids] [hide=ids] [selection=1] [bg=checker|#fff] [mask=1 layer=ID]`
 Writes a PNG (default `<proj>/out/view.png`) and prints the mapping `canvas_x = rx + (px - ox)/zoom`. Grid numbers on the rulers are CANVAS coordinates. zoom>=3 shows crisp pixels. Selection shows as dashed outline + dim outside. Open the PNG with your image viewer tool.
`pick x,y [sample=all|layer|ID r=radius]` -> hex/rgba/hsl. `palette [n=6 sample= rect=x,y,w,h]` dominant colors with %. `info` layers/selection/brush state. `history`.
`export file.png|jpg|psd [scale= quality=92 bg=#fff rect= layers=]` (psd: all layers, groups, masks, blend modes, clipping, opacity preserved). `import file.png|jpg [x= y= scale= fit=1 name=]` as new layer (reference photos, textures).

## Tips / pitfalls
- Command output is terse: `ok` info + bbox of change. Errors print `ERROR line N: ...` + reason; fix and re-run only the failed lines.
- Soft brush on big areas: lower `flow`/`opacity`, not `size`. Many short strokes with varied pressure look more natural than one long stroke.
- Text/scale check: `view` with default grid every 5th line darker; use `grid=0` for a clean look.
- Hidden layers still receive paint (a WARN is printed). Locked layers refuse paint.
- Max canvas 16384 px/side, 100 MP. Typical: 1024-2048 px. Large `size` + low spacing is slow; use spacing>=0.08.

## Examples (remade every major iteration)
`examples/manifest.json` holds the permanent briefs; each example is one script `examples/<id>.apt` + ONE preview `examples/<id>.jpg` (the JPG is overwritten on every render, git history is the progress track). Current set (iteration 0.6): `alice` (anime, 800x1000), `elf` (cartoon semi-realism, 900x1200), `demon` (stylised WoW look, 1000x1100). Render: `npm run examples [-- id]` (new project from the manifest size/bg -> run script -> JPG, stamps the iteration + script hash). `npm run examples:status` lists current | stale | modified | unrendered | pending. With a new major iteration (0.MINOR before 1.0, MAJOR after) run `npm run examples:retire`: the old scripts + JPGs of stale examples are deleted and must be painted again from scratch with the new toolset (`npm run examples:check`, also a test, verifies one script + one JPG per example, matching hash and size, no stray files).
Painting notes from these examples: one layer per material with `fill=`/`gradient=` + `stroke=` outline; shading as clipped layers right above their base (`clip=1` clips to the nearest non-clipped layer below, so never put a normal layer inside a clip chain - commands that create layers next to their source, e.g. `rimlight`/`celshade`, must be lifted with `layer move NAME above=ID`); symmetric subjects: `symmetry x` once (shapes, outlines, gradients and strokes are mirrored; shapes crossing the axis are drawn whole with `symmetry off`); skin/hide: `filter scales` on a `blend=overlay clip=1` layer; glossy gems: radial `gradient=` + `blend=screen` highlights.

## Volumetric form shading (`form`)
Flat colour blocks -> lit 3D-ish volumes in ONE command; the look the examples need (readable form, not vector-flat). The silhouette (alpha) of a pixel layer is inflated into a height field (distance transform; LOCAL thickness, so thin strands become round tubes, torsos big cushions), normals are lit by one directional light, and clipped layers are written above the shape: `Form shade` (darker, cooler, richer version of the pixel's own colour + reflected light on the shadow side + edge turn-away), `Form light` (warmer, paler), optional `Form spec` (glossy highlight). One undo step; respects the selection.
`form [layer=ID] [src=IDs] [dir=135 elev=50] [round=px] [depth=1] [shade=1 light=.6 spec=0] [steps=0..6 soft=.12] ...`
- `dir` = where the light comes from (math degrees, 135 = top-left, like `celshade`), `elev` = light height above the canvas (low = long, dramatic shading).
- `round` = max inflate radius in px (default 10% of the long side). Big = domes/spheres, small = flat tops with rounded edges (cloth, plates); thin shapes always round to their own width. `depth` squashes (<1) or exaggerates (>1) the relief; `smooth` smooths the height field; `bump=.3 bscale=24` adds organic noise (skin, rock).
- `src=L1,L2` takes the silhouette from other layers (their union) while colours come from `layer=`: shade arm + shoulder as ONE volume, or give `Hair` the outline of hair + head.
- Tone: `thresh` where shadow starts (lower = less shadow), `lthresh` where light starts (0..1, relative), `gamma`, `bounce` (reflected light), `edge` (turn-away darkening at the rim), `dark/shift/toward/sat` (shadow colour, as `celshade mode=color`), `lhue/lshift/lift` or `lcolor=` (light colour), `color=#..` (fixed multiply tint for the shadow).
- Finish: `inset=px` keeps shade/light away from the silhouette edge (layers with a baked-in outline: `inset=` ~ stroke width); `steps=2|3` turns the smooth ramp into hard cel/anime bands (`soft` = edge softness); `spec=.8 gloss=60 speccolor=` adds a glossy highlight layer (horns, jewels, hair, leather); `parts=shade,light,spec` picks layers; `name=` prefix; `clip=0` for unclipped output.
- Recipe: flat colour layer -> `form` (smooth for painterly, `steps=2` for anime) -> hand-painted details on top. Re-run with different `round`/`dir` after `undo`; compare with `view`. Several parts that touch (hair locks) look best as separate layers each with its own `form`.

## Traditional media (ArtRage-style simulation)
Computed *and* simulated: paint has colour, quantity and **thickness**. Setup once: `texture canvas [scale=2.2 depth=0.4 seed=1]` (shared canvas grain: every dry medium - pencil, crayon, pastel, dry brush, watercolour - bites into the same weave) and `light [angle=135 elev=45 depth=1 gloss=.28]` (light direction; `light on|off|clear|bake [layers=all|L1,L2]`). Thickness lives in a hidden height map per layer and is lit at render time (non-destructive; the layer is switched on automatically when a thick tool paints; `light bake` burns the lit look into the pixels - do this before `export psd`, PSD stores unlit layers).
- `mode=bristle` (**artoil artflat artfilbert artdry artroller artthin artgloop**): every bristle is an agent with its own colour + paint load. Params: `bristles` count, `load` (initial paint), `dry` (how fast bristles run out: 0 never .. 1 within ~4 brush widths), `reload` (re-dip per px), `pickup` (wet canvas paint picked up and mixed in RYB), `mix` (wet blending into the deposit), `thin` (thinners: dilute, glaze, smear), `thick` (thickness deposited 0..1), `grain` (how much the canvas tooth gates dry paint), `tone` (per-bristle value streaks). Dry brush = low `load`/high `dry`/`grain=1`. Use `tip=hair` for a flat chisel row (set `angle=` to turn it), `tip=bristle` for round/filbert (`roundness`). `bristles=1` is a single bead (gloop pen).
- `mode=knife` (**artknife** drags what is on the layer, **artknifeload** brings its own colour): rigid blade = a row of columns, each carrying its own paint, so colours drag out in parallel streaks; `smudge` deposit strength, `length` how far paint is carried (0.9 short .. 0.98 long), `pickup`, `flat` levelling of thickness, squeezes paint out at the blade sides. Blade is `tip=square roundness~.14 angle=90 follow=1`; `size` = blade width.
- Watercolour **artwater artwash waterpix**: multiply glazes with wet edges (`wet`), plus `granul` (pigment settles in the grain valleys) and `bloom` (back-run blotches with dark rims). Build by repeating strokes; use a separate `blend=multiply` layer.
- Dry media **artpencil artcrayon artpastel artfelt**: pressure builds coverage, tooth gaps show.
Recipes: oil sky = `artroller` bands, then `artthin` across the bands to blend wet-on-wet; form = `artflat` strokes following the form; highlights = loaded `artknifeload`/`artoil` with `thick=.8` on top (catches the light); dry-brush clouds/grass = `artdry`; glazes last with `artwash` on a multiply layer. Work on a transparent layer, not on an opaque background, so mixing only sees paint. `view`/`export` show the lighting; `pick` reads the lit colour on the flattened view.

## Anime / Pixiv illustration workflow
Pixiv artists work in layers: sketch -> clean line art -> flat colours -> clipped shade/light layers -> eyes/hair detail -> glow + colour grade. APainty has the shortcuts:
- `animesetup [sketch=#4f6bd6]`: builds Flats, clipped Shade/Shade 2 (multiply), Light (screen), Lineart, Glow (linear-dodge), Grade (overlay), Sketch (active, 45%) and selects `maru`.
- Line art: brushes **gpen** (the standard pen), **maru** (fine), **lash** (eyelash flick), **hairstrand** (bundle of fine strands). Pressure profile `p=nuki` = iri-nuki (sharp entry, full body, long fading exit), `p=swell` for hair strands. Draw long confident curves in few points, `smooth` already stabilises.
- Flats: one layer per material (skin, hair, uniform...), flat colour via `shape`/`polygon`/`ellipse` or `fill` with a reference layer (`layer set ID ref=1`, `gap=4`). Separate layers make shading possible.
- `celshade [layer=ID] [dir=135] [dist=px] [steps=1..4] [mode=tint|color] [color=#7a70b0] [soft=0] [wobble=0] [toward=255 shift=.22 dark=.26 sat=.15]`: cel shadows by the offset-silhouette trick (shape minus the same shape moved towards the light; `dir` = where the light comes from, math degrees: 135 = top-left, 45 = top-right). Creates a new **clipped** layer above the source. `mode=tint` multiplies a flat tint (`steps` darken progressively); `mode=color` paints per-pixel colours shifted from the fill (darker, hue pulled `shift` of the way towards `toward` degrees = cool shadows; for skin use `toward=8 shift=.15 dark=.1 sat=0`). `wobble=6 wscale=30` makes hand-drawn edges, `soft=12` a gradient edge.
- `rimlight [layer=] [dir=45] [dist=6] [mode=tint|color]`: the same trick from behind = thin backlight edge (blend=screen).
- Cast shadows (bangs on the forehead): draw the shape on a `blend=multiply clip=1` layer above the skin shade, then `move 0 30`.
- `eye x,y w=px [color=#3d8fd6 side=l|r tilt=8 open=1 look=0,0 lash=#2a1a2c lw=1 hi=1 pupil=1 iris=1]`: procedural anime eye (sclera with lid shadow, iris gradient + limbal ring + fibres + bottom glow, pupil, 3 highlights, lash flick, lower lash, eyelid crease, tear duct). `side=r` mirrors exactly. Put it on its own layer. `look=` moves the gaze (-1..1), `open` squints.
- `lineart colorize [from=ids] [radius=3 dark=.5 sat=.3 hue=0 mix=1]`: coloured line art - each line pixel takes the colour of the fills beneath (opaque background layers are ignored), darker; `lineart tint color=#.. [mix=]`; `lineart weight amount=+-8` thickens/thins the line without redrawing.
- Soft finishing: **blush** (cheek airbrush on a multiply layer), **hardair** (hard-edged airbrush), **atsunuri** + **pixblend** (thick-painting "厚塗り" mixing), **glint** (4-point sparkle on a linear-dodge layer), **waterpix** (transparent watercolour). Finish with a `Glow` layer, a `Grade` overlay gradient, optional `filter chroma`/`bloom` on effect layers.
Example: `examples/alice.apt` (preview `examples/alice.jpg`).
