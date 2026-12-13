# APainty - architecture notes (for contributors)
Zero-dependency Node.js (>=18) CLI. Agents read `docs/AGENT.md`; this file is for people changing the code.

| module | role |
|---|---|
| `cli.js` | argv handling, script runner (`run`, `-c`), undo bookkeeping around every command, help assembly |
| `args.js` | script tokeniser (quotes, `;`, `//`), typed argument access, unknown-key detection with suggestions |
| `commands.js` | every user command (`COMMANDS` table); thin glue between args, document, engine and raster |
| `document.js` | project on disk (`doc.json`, `res/*.z` per-layer pixels, `hist/*.bin` patch-based undo), lazy loading |
| `brushes.js` / `engine.js` | brush schema + presets (+ per-project saved brushes); dab walker, buffer/direct stroke painters, wet mixing |
| `raster.js` | polygon rasteriser, fills, gradients, selections, filters, affine + perspective resampling |
| `render.js` / `blend.js` | compositing (28 blend modes, groups, masks, clipping), `view` rendering with rulers/grid |
| `png.js` `jpeg.js` `jpegdec.js` `psd.js` `image.js` | codecs (PNG r/w, JPEG encoder + baseline/progressive decoder, layered PSD writer), file I/O helpers |

Conventions
- Commands throw `ApError` (via `fail`) for user mistakes: message is shown, nothing is half-applied (`doc.abort`). Anything else is reported as `internal error`; treat that as a bug.
- A mutating command = one history entry; pixels are patched per touched rect, never whole-document snapshots.
- Validate early and be terse: error text should tell the agent how to fix the call.
- New brush params: add to `SCHEMA` (type, default, range, description) - help, validation and docs are generated from it.
- New filters: add a `case` in `runFilter` and the name in `FILTERS`; the manual lists them automatically.
- Tests: `npm test` (node:test). JPEG fixtures in `test/fixtures` were produced with libjpeg (Pillow) incl. reference RGB.

## 0.3 additions
- `src/expr.js` - safe expression compiler (tokenizer -> Pratt parser -> AST -> whitelisted JS via `new Function`; variables, functions and named signals are validated, so no arbitrary code can run). Used for brush controllers (`ctl.*`), `cmap`, `shade` and `signal`. Compiled functions are cached; per-pixel shaders take positional args for speed.
- `src/engine.js` - `prepare()` compiles a brush once per stroke batch; `walk()` evaluates controllers per dab (pressure, pen speed derived from input-point spacing, arclength, direction, curvature, noise ...) and yields dabs; `paintStrokes()` adds colour sources (gradient / autopick / image-based), geometric + generative tips, accumulation modes (`build`), and a coverage post-process (patterns, halftone threshold, bands, ordered dither, hard edges). Controller-driven strokes do a dry run to measure their true bounds so undo patches stay small.
- `src/fxbrush.js` - Procreate-style brush modes working on existing pixels: Liquify (displacement field + backward warp), Clone (offset stamping) and Pencil filters (any raster filter painted through a coverage mask).
- `src/filters2.js` - extra adjustments/effects (colour balance, recolor, bloom, glitch, halftone, chromatic aberration, zoom/spin blur, twirl, bulge, perlin); registered lazily through `raster.runFilter`.
- `src/tools.js` - QuickShape recogniser (DP simplification, circle/ellipse fits), drawing-guide snapping and overlay geometry, colour harmony, 5x7 pixel font.
- Commands added in `commands.js`: `signal guide harmony histogram text copy/cut canvas warp quickshape generate tile offset`, `select save|load`, layer `ref`, `fill gap=`.

## 0.4 additions
- `src/media.js` - ArtRage-style media. `paint()` is dispatched from `engine.paintStrokes` for `mode=bristle|knife`. Both work on a premultiplied float copy of the touched rect (`setup`/`commit`, selection + alpha lock honoured) plus a float copy of the layer's **height map**. Bristle brush = N agents (colour, load) laid out as disc or flat row, walked with `engine.walk`, deposited as small discs gated by canvas grain; knife = row of columns each carrying premultiplied paint + height. `commit` softens the height (also one pixel past the paint edge) so lighting has shoulders instead of razor edges.
- Height maps are 1-channel resources `H<layerId>` (the existing resource/patch machinery handles undo, save and crop/rotate via `remapAll`). `layer.thick=true` makes `render.srcOf` call `media.relight()` (normal from the height gradient + shared canvas grain bump, diffuse + specular) so lighting is applied at render time; `layer merge` and `light bake` burn it in. `doc.settings.light` / `doc.settings.canvas` (`light`, `texture` commands) hold the lighting and the shared canvas grain; `target()` passes `canvas` to every brush as `ctx.grain`.
- `waterFx()` (granulation + blooms) is a post-process of the buffered painter's coverage in `engine.js`.
- `src/anime.js` - Pixiv toolkit commands (`celshade`, `rimlight`, `lineart`, `eye`, `animesetup`). `offsetMask` implements the offset-silhouette shadow; `eye` is an analytic per-pixel renderer (capsule chains for lashes, smooth-step coverage for the iris/pupil/lids) composited with `commitRegion`. Both new command modules are registered at the bottom of `commands.js` with the helpers they need injected (`build({...})`) to avoid circular requires.
- Examples: see 0.5 below.


## 0.5 additions
- Symmetry now covers filled shapes: `commands.symTransforms()` returns the point transforms (with a `flip` flag); `shapeFinish` paints one copy per transform (mirrored copies reverse their points so the winding - and therefore the non-zero fill - is preserved; gradient anchors go through the same transform) and mirrors outlines via `symItems`. `sym=off` bypasses it.
- `filters2.js` `scales`: per-pixel painter's-algorithm scale layout in a rotated lattice (row r above wins), dome lighting + rim + cast shadow of the row above, per-scale tone variation from an integer hash (deterministic).
- Example lifecycle - `scripts/examples.js` (library + CLI). `examples/manifest.json` = permanent briefs (id, title, size, bg, brief) + per-example artefact state (`iteration`, `madeWith`, `script` hash). States: pending (brief only) -> unrendered (script written) -> current; `stale` when the iteration (`0.MINOR` / `MAJOR`) moved on, `modified` when the script hash differs from the last render. `render` writes via a temp file and renames it over `<id>.jpg` (exactly one JPG per example); `retire` deletes script + JPG of stale examples; `check` is enforced by `test/examples.test.js`.

## 0.6 additions
- `src/form.js` - volumetric form shading (`form`). Pipeline per call: silhouette alpha (optionally the union of `src=` layers via `render.flatten({only})`) -> exact Euclidean distance transform (Felzenszwalb-Huttenlocher, O(n); the canvas border is *not* an edge, so shapes cut off by the frame do not round off there) -> **local thickness** `M` = separable sliding maximum of that distance (monotonic deque, O(n) for any `round`) -> circular inflate profile `h = depth*m*sqrt(1-(1-d/m)^2)` with `m = clamp(M, 1.5, round)` (thin strands become round tubes whatever `round` is; big shapes become domes) -> optional fbm bump -> box-blur smoothing -> central-difference normals. Lighting is Lambert (shadow from an absolute threshold, light from a threshold *relative* to the flat-facing value so oblique lights still light tubes) + Blinn specular + a reflected-light term (normals facing away from the light, close to the rim) + rim turn-away darkening; `steps` quantises the amounts into smooth-edged bands (`band()`), `inset` keeps shading off the baked-in outline. Output = up to three clipped normal-blend layers (shade / light / spec) whose colours are derived per pixel from the base layer's own colour (hue pulled gently towards cool for shade, towards warm for light, or a fixed multiply tint via `color=`).
- `cli.js` `helpText`: topics match a title *word* first (`help form`), substring only as a fallback.
- Tests: `test/form.test.js` checks the distance transform against brute force, the sliding maximum, light direction, clipping/undo, local thickness and bands.
- `src/strands.js` - `strands` (0.7): guide curves -> `densify` (Catmull-Rom + arc length + normals) -> per-strand offset / wave / taper / tone -> distance-coverage stamps into a per-strand scratch coverage buffer, composited ONCE per strand (so overlapping stamps of one strand never accumulate alpha). Colours are read from `flatten({only: base + clip chain})`. Also exports `clipChain` / `stackTop` / `withKids`, the helpers other layer-producing commands use to find where a new clipped layer belongs.
- `src/depth.js` - `castshadow` (union alpha of `from` layers -> shifted by the light direction -> box-blurred, plus an optional un-shifted contact blur; masked by the `onto` stack alpha; per-pixel colour from the receiving surface) and `dof` (premultiplied Gaussian pyramid of the flattened image, per-pixel interpolation between levels by a grey depth map).

## 0.8 additions
- `src/sweep.js` - `tube` / `coil` / `braid`. Generators emit sphere centres (x, y, depth z, radius, colour parameter) along an arc-length sampler of the guide (`strands.densify`); step sizes adapt to the local radius and helix speed so tubes stay smooth. One renderer: supersampled depth buffer (the frontmost sphere per sample wins, winner index stored), then **deferred shading** of the winners only (wrapped Lambert with cool shadow / warm light colours as in `form`, cel bands, subsurface band, reflected light, Blinn or anisotropic Kajiya-Kay specular from the 3D tangent, hair-line striation from the lateral offset to the tube axis), horizon-based AO from the depth buffer (neighbour height compared with the tangent plane of the pixel, so convex flanks are not darkened), box downsampling and an optional outline coloured from the neighbouring body. Output channels are clamped (a hair-line multiplier on a white highlight used to wrap around 255 and produce cyan speckles - covered by a test).
- Braid depth: a plait is not a rope. Lateral swing is `A sin(psi)` for three strands 120 degrees apart, depth is `-A sin(2 psi)` (the strand moving inward passes in front, the one moving outward behind - the over/under rule of a 3-plait, group word (s1 s2^-1)^n); depth `cos(psi)` would give the helix (s1 s2)^n, i.e. a twisted rope.
- `src/face.js` - `layout()` is a pure function (head box + style -> landmarks, closed Catmull-Rom outline converted to cubic Beziers); the command prints it and can rasterise a construction overlay with capsule-distance lines. Style tables hold the outline control points (right half, mirrored) and landmark fractions.
- Examples: all four remade with the new tools (K-pop idol face from `face style=kpop` + `coil` drill + `tube` fingers; `braid` plaits; anime outline from `face style=anime` + tube arms; tube sleeves and fingers). Several example scripts were generated by small throw-away scripts that reuse the unchanged scene sections of the old scripts.

