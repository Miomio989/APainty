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
