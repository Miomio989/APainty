'use strict';
// Document model: layers, resources (pixel/mask/selection buffers), persistence and patch-based undo/redo history.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { fail, clipRect } = require('./util');
const VERSION = 1;
const HIST_LIMIT = 200;
const chOf = (key) => (key[0] === 'L' ? 4 : 1);

class Doc {
  constructor(dir) {
    this.dir = dir;
    this.width = 0; this.height = 0;
    this.layers = []; this.activeId = null; this.nextId = 1;
    this.background = null;
    this.name = 'Untitled'; this.dpi = 72;
    this.tool = {}; this.swatches = {}; this.settings = {};
    this.res = new Map();
    this.hist = { entries: [], cursor: 0, nextN: 1 };
    this.cur = null; // active history entry being recorded
    this.dirtyMeta = false;
  }
  static create(dir, W, H, opts) {
    opts = opts || {};
    if (!(W >= 1 && H >= 1 && W <= 16384 && H <= 16384 && W * H <= 100e6)) fail(`bad canvas size ${W}x${H} (max 16384 per side, 100 megapixels)`);
    fs.rmSync(dir, { recursive: true, force: true });
    for (const s of ['res', 'hist', 'out']) fs.mkdirSync(path.join(dir, s), { recursive: true });
    const d = new Doc(dir);
    d.width = Math.round(W); d.height = Math.round(H);
    d.name = opts.name || 'Untitled'; d.dpi = opts.dpi || 72;
    d.dirtyMeta = true;
    return d;
  }
  static open(dir) {
    const mf = path.join(dir, 'doc.json');
    if (!fs.existsSync(mf)) fail(`no APainty project at '${dir}' (create one: apainty new 1024x768 [bg=#fff])`);
    const j = JSON.parse(fs.readFileSync(mf, 'utf8'));
    const d = new Doc(dir);
    Object.assign(d, { width: j.width, height: j.height, layers: j.layers, activeId: j.activeId, nextId: j.nextId, background: j.background, name: j.name, dpi: j.dpi, tool: j.tool || {}, swatches: j.swatches || {}, settings: j.settings || {} });
    const hf = path.join(dir, 'hist', 'index.json');
    if (fs.existsSync(hf)) d.hist = JSON.parse(fs.readFileSync(hf, 'utf8'));
    return d;
  }
  // ---------- resources ----------
  rpath(key) { return path.join(this.dir, 'res', key + '.z'); }
  getRes(key) {
    let r = this.res.get(key);
    if (r) return r.data ? r : null;
    const f = this.rpath(key);
    if (!fs.existsSync(f)) return null;
    const b = fs.readFileSync(f);
    const w = b.readUInt32LE(0), h = b.readUInt32LE(4);
    const data = new Uint8Array(zlib.inflateSync(b.subarray(8)));
    r = { key, w, h, ch: chOf(key), data, dirty: false };
    this.res.set(key, r);
    return r;
  }
  hasRes(key) { return !!this.getRes(key); }
  putRes(key, data, w, h) { // replace resource buffer (no history)
    const r = { key, w: w || this.width, h: h || this.height, ch: chOf(key), data, dirty: true };
    this.res.set(key, r);
    return r;
  }
  dropRes(key) { this.res.set(key, { key, w: 0, h: 0, ch: chOf(key), data: null, dirty: true }); }
  /** Replace a whole resource, recording the old state for undo. data=null deletes. */
  setRes(key, data, w, h) {
    this.touchAll(key);
    if (data) this.putRes(key, data, w, h); else this.dropRes(key);
  }
  pixels(id) {
    const key = 'L' + id;
    let r = this.getRes(key);
    if (!r) r = this.putRes(key, new Uint8Array(this.width * this.height * 4));
    return r.data;
  }
  maskRes(id) { return this.getRes('M' + id); }
  selection() { const r = this.getRes('S'); return r ? r.data : null; }
  markDirty(key) { const r = this.res.get(key); if (r) r.dirty = true; }
  // ---------- history ----------
  begin(label) {
    this.cur = { label, time: Date.now(), manifest: this.structure(), patches: [] };
  }
  /** Record "before" state of rect [x,y,w,h] of resource key (call before modifying). */
  touch(key, rect) {
    if (!this.cur) return;
    const r = this.getRes(key);
    if (!r) { this.cur.patches.push({ key, full: true, w: 0, h: 0, data: null }); return; }
    const cr = clipRect(rect, r.w, r.h);
    if (!cr) return;
    const [x, y, w, h] = cr, ch = r.ch;
    const data = new Uint8Array(w * h * ch);
    for (let j = 0; j < h; j++) data.set(r.data.subarray(((y + j) * r.w + x) * ch, ((y + j) * r.w + x + w) * ch), j * w * ch);
    this.cur.patches.push({ key, rect: cr, w: r.w, h: r.h, data });
    r.dirty = true;
  }
  touchAll(key) {
    if (!this.cur) return;
    const r = this.getRes(key);
    if (!r) { this.cur.patches.push({ key, full: true, w: 0, h: 0, data: null }); return; }
    this.cur.patches.push({ key, full: true, w: r.w, h: r.h, data: r.data.slice() });
    r.dirty = true;
  }
  swapPatch(p) {
    const r = this.getRes(p.key);
    if (p.full) {
      const prev = r ? { w: r.w, h: r.h, data: r.data } : { w: 0, h: 0, data: null };
      if (p.data) this.putRes(p.key, p.data, p.w, p.h); else this.dropRes(p.key);
      p.w = prev.w; p.h = prev.h; p.data = prev.data;
      return;
    }
    if (!r) return;
    const [x, y, w, h] = p.rect, ch = r.ch, cur = new Uint8Array(w * h * ch);
    for (let j = 0; j < h; j++) {
      const o = ((y + j) * r.w + x) * ch;
      cur.set(r.data.subarray(o, o + w * ch), j * w * ch);
      r.data.set(p.data.subarray(j * w * ch, (j + 1) * w * ch), o);
    }
    p.data = cur; r.dirty = true;
  }
  end() {
    const e = this.cur; this.cur = null;
    if (!e) return null;
    const meta = JSON.stringify(this.structure());
    if (!e.patches.length && meta === JSON.stringify(JSON.parse(e.manifest))) return null; // no-op
    const H = this.hist;
    for (const old of H.entries.splice(H.cursor)) this.rmHist(old.n);
    e.n = H.nextN++;
    H.entries.push({ n: e.n, label: e.label, time: e.time });
    H.cursor = H.entries.length;
    while (H.entries.length > HIST_LIMIT) { this.rmHist(H.entries.shift().n); H.cursor--; }
    this.pending = this.pending || new Map();
    this.pending.set(e.n, e);
    return e;
  }
  abort() { // roll back the in-progress entry
    const e = this.cur; this.cur = null;
    if (!e) return;
    for (let i = e.patches.length - 1; i >= 0; i--) this.swapPatch(e.patches[i]);
    this.loadStructure(e.manifest);
  }
  rmHist(n) { try { fs.unlinkSync(path.join(this.dir, 'hist', n + '.bin')); } catch (_) { /* ignore */ } if (this.pending) this.pending.delete(n); }
  loadEntry(n) {
    this.pending = this.pending || new Map();
    if (this.pending.has(n)) return this.pending.get(n);
    const b = fs.readFileSync(path.join(this.dir, 'hist', n + '.bin'));
    const jl = b.readUInt32LE(0), meta = JSON.parse(b.toString('utf8', 4, 4 + jl));
    const blob = zlib.inflateSync(b.subarray(4 + jl));
    let o = 0;
    for (const p of meta.patches) { p.data = p.len < 0 ? null : new Uint8Array(blob.buffer, blob.byteOffset + o, p.len).slice(); if (p.len > 0) o += p.len; }
    const e = { n, label: meta.label, time: meta.time, manifest: meta.manifest, patches: meta.patches };
    this.pending.set(n, e);
    return e;
  }
  flushEntry(e) {
    const meta = { label: e.label, time: e.time, manifest: e.manifest, patches: e.patches.map((p) => ({ key: p.key, rect: p.rect, full: p.full, w: p.w, h: p.h, len: p.data ? p.data.length : -1 })) };
    const json = Buffer.from(JSON.stringify(meta));
    const blob = Buffer.concat(e.patches.filter((p) => p.data).map((p) => Buffer.from(p.data.buffer, p.data.byteOffset, p.data.length)));
    const head = Buffer.alloc(4); head.writeUInt32LE(json.length);
    fs.writeFileSync(path.join(this.dir, 'hist', e.n + '.bin'), Buffer.concat([head, json, zlib.deflateSync(blob, { level: 1 })]));
  }
  undo(count) {
    const done = [];
    for (let i = 0; i < (count || 1) && this.hist.cursor > 0; i++) {
      const ent = this.hist.entries[this.hist.cursor - 1], e = this.loadEntry(ent.n);
      const now = this.structure();
      for (let k = e.patches.length - 1; k >= 0; k--) this.swapPatch(e.patches[k]);
      this.loadStructure(e.manifest); e.manifest = now;
      this.hist.cursor--; this.touchedHist = (this.touchedHist || new Set()).add(e.n);
      done.push(ent.label);
    }
    return done;
  }
  redo(count) {
    const done = [];
    for (let i = 0; i < (count || 1) && this.hist.cursor < this.hist.entries.length; i++) {
      const ent = this.hist.entries[this.hist.cursor], e = this.loadEntry(ent.n);
      const now = this.structure();
      for (let k = 0; k < e.patches.length; k++) this.swapPatch(e.patches[k]);
      this.loadStructure(e.manifest); e.manifest = now;
      this.hist.cursor++; this.touchedHist = (this.touchedHist || new Set()).add(e.n);
      done.push(ent.label);
    }
    return done;
  }
  // ---------- structure ----------
  structure() {
    return JSON.stringify({ width: this.width, height: this.height, layers: this.layers, activeId: this.activeId, background: this.background });
  }
  loadStructure(s) {
    const j = typeof s === 'string' ? JSON.parse(s) : s;
    this.width = j.width; this.height = j.height; this.layers = j.layers; this.activeId = j.activeId; this.background = j.background;
  }
  // ---------- layers ----------
  layer(ref) {
    if (ref == null || ref === '') { const l = this.layers.find((x) => x.id === this.activeId); if (!l) fail('no active layer'); return l; }
    const s = String(ref);
    let l = this.layers.find((x) => 'L' + x.id === s || String(x.id) === s);
    if (!l) l = this.layers.find((x) => x.name === s) || this.layers.find((x) => x.name.toLowerCase() === s.toLowerCase());
    if (!l) fail(`no layer '${ref}' (layers: ${this.layers.map((x) => 'L' + x.id + ':' + x.name).join(', ') || 'none'})`);
    return l;
  }
  addLayer(o) {
    o = o || {};
    const id = this.nextId++;
    const parent = o.parent == null ? null : o.parent;
    const layer = {
      id, name: o.name || (o.type === 'group' ? 'Group ' + id : 'Layer ' + id), type: o.type || 'pixel', parent,
      visible: o.visible !== false, opacity: o.opacity == null ? 1 : o.opacity, blend: o.blend || (o.type === 'group' ? 'pass' : 'normal'),
      clip: !!o.clip, lock: !!o.lock, hasMask: false, maskOn: true,
    };
    // insert above reference layer (default: above active, in same parent) else on top of parent's children
    let idx = this.layers.length;
    const ref = o.above != null ? this.layers.find((x) => x.id === o.above) : o.below != null ? null : this.layers.find((x) => x.id === this.activeId);
    if (o.below != null) { const b = this.layers.findIndex((x) => x.id === o.below); if (b >= 0) { idx = b; layer.parent = this.layers[b].parent; } }
    else if (ref && o.parent == null) { idx = this.layers.indexOf(this.subtreeEnd(ref)) + 1; layer.parent = ref.parent; }
    else if (o.parent != null) { const last = this.lastDescendantIndex(o.parent); idx = last + 1; }
    this.layers.splice(idx, 0, layer);
    if (layer.type === 'pixel') this.putRes('L' + id, new Uint8Array(this.width * this.height * 4));
    this.activeId = id;
    return layer;
  }
  children(id) { return this.layers.filter((x) => x.parent === id); }
  descendants(id) { const out = []; for (const c of this.children(id)) { out.push(c); if (c.type === 'group') out.push(...this.descendants(c.id)); } return out; }
  subtreeEnd(l) { if (l.type !== 'group') return l; const d = this.descendants(l.id); return d.length ? d.reduce((a, b) => (this.layers.indexOf(b) > this.layers.indexOf(a) ? b : a)) : l; }
  lastDescendantIndex(gid) { const g = this.layers.find((x) => x.id === gid); const d = this.descendants(gid); return d.length ? Math.max(...d.map((x) => this.layers.indexOf(x))) : this.layers.indexOf(g); }
  removeLayer(l) {
    const ids = new Set([l.id, ...(l.type === 'group' ? this.descendants(l.id).map((x) => x.id) : [])]);
    this.layers = this.layers.filter((x) => !ids.has(x.id));
    if (ids.has(this.activeId)) { const sib = this.layers[Math.min(this.layers.length - 1, Math.max(0, this.layers.findIndex((x) => x.parent === l.parent)))]; this.activeId = sib ? sib.id : null; }
  }
  // ---------- save ----------
  save() {
    const dir = this.dir;
    for (const r of this.res.values()) {
      if (!r.dirty) continue;
      const f = this.rpath(r.key);
      if (!r.data) { try { fs.unlinkSync(f); } catch (_) { /* ignore */ } r.dirty = false; continue; }
      const head = Buffer.alloc(8); head.writeUInt32LE(r.w, 0); head.writeUInt32LE(r.h, 4);
      fs.writeFileSync(f, Buffer.concat([head, zlib.deflateSync(r.data, { level: 1 })]));
      r.dirty = false;
    }
    if (this.pending) for (const e of this.pending.values()) if (e.patches && (!fs.existsSync(path.join(dir, 'hist', e.n + '.bin')) || (this.touchedHist && this.touchedHist.has(e.n)))) this.flushEntry(e);
    this.touchedHist = null; this.pending = null;
    fs.writeFileSync(path.join(dir, 'hist', 'index.json'), JSON.stringify(this.hist));
    const j = { version: VERSION, width: this.width, height: this.height, layers: this.layers, activeId: this.activeId, nextId: this.nextId, background: this.background, name: this.name, dpi: this.dpi, tool: this.tool, swatches: this.swatches, settings: this.settings };
    const tmp = path.join(dir, 'doc.json.tmp');
    fs.writeFileSync(tmp, JSON.stringify(j));
    fs.renameSync(tmp, path.join(dir, 'doc.json'));
  }
}
module.exports = { Doc };
