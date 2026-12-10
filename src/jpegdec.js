'use strict';
// JPEG decoder (baseline + progressive Huffman, 8-bit, 1/3/4 components, restart intervals, chroma subsampling).
// decodeJPEG(buf) -> { width, height, data: Uint8Array RGBA }.  No arithmetic coding / 12-bit / lossless.
const { fail } = require('./util');

const ZZ = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
  // padding so corrupt run lengths cannot index past the block
  63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63,
]);

/** Canonical Huffman table -> { maxcode, valptr, mincode, vals, fast }. */
function buildHuffman(counts, vals) {
  const maxcode = new Int32Array(18).fill(-1), valptr = new Int32Array(17), mincode = new Int32Array(17);
  let code = 0, k = 0;
  for (let l = 1; l <= 16; l++) {
    valptr[l] = k; mincode[l] = code;
    code += counts[l - 1]; k += counts[l - 1];
    maxcode[l] = counts[l - 1] ? code - 1 : -1;
    code <<= 1;
  }
  // 9-bit fast lookup: (len<<8 | value) or 0
  const fast = new Uint16Array(512);
  code = 0; k = 0;
  for (let l = 1; l <= 9; l++) {
    for (let i = 0; i < counts[l - 1]; i++, k++, code++) {
      const lo = code << (9 - l), hi = lo + (1 << (9 - l));
      for (let c = lo; c < hi && c < 512; c++) fast[c] = (l << 8) | vals[k];
    }
    code <<= 1;
  }
  return { maxcode, valptr, mincode, vals, fast };
}

// IDCT basis: B[x][u] = c(u)/2 * cos((2x+1)u*pi/16)
const BASIS = new Float32Array(64);
for (let x = 0; x < 8; x++) for (let u = 0; u < 8; u++) BASIS[x * 8 + u] = ((u === 0 ? Math.SQRT1_2 : 1) / 2) * Math.cos(((2 * x + 1) * u * Math.PI) / 16);

function idctBlock(coef, off, q, out, ooff, stride, tmp) {
  for (let y = 0; y < 8; y++) {
    const r = off + y * 8, qy = y * 8;
    const c0 = coef[r] * q[qy], c1 = coef[r + 1] * q[qy + 1], c2 = coef[r + 2] * q[qy + 2], c3 = coef[r + 3] * q[qy + 3];
    const c4 = coef[r + 4] * q[qy + 4], c5 = coef[r + 5] * q[qy + 5], c6 = coef[r + 6] * q[qy + 6], c7 = coef[r + 7] * q[qy + 7];
    if (!(c1 || c2 || c3 || c4 || c5 || c6 || c7)) { const v = c0 * BASIS[0]; for (let x = 0; x < 8; x++) tmp[qy + x] = v; continue; }
    for (let x = 0; x < 8; x++) {
      const b = x * 8;
      tmp[qy + x] = c0 * BASIS[b] + c1 * BASIS[b + 1] + c2 * BASIS[b + 2] + c3 * BASIS[b + 3] + c4 * BASIS[b + 4] + c5 * BASIS[b + 5] + c6 * BASIS[b + 6] + c7 * BASIS[b + 7];
    }
  }
  for (let x = 0; x < 8; x++) {
    const t0 = tmp[x], t1 = tmp[8 + x], t2 = tmp[16 + x], t3 = tmp[24 + x], t4 = tmp[32 + x], t5 = tmp[40 + x], t6 = tmp[48 + x], t7 = tmp[56 + x];
    for (let y = 0; y < 8; y++) {
      const b = y * 8;
      const v = t0 * BASIS[b] + t1 * BASIS[b + 1] + t2 * BASIS[b + 2] + t3 * BASIS[b + 3] + t4 * BASIS[b + 4] + t5 * BASIS[b + 5] + t6 * BASIS[b + 6] + t7 * BASIS[b + 7] + 128;
      out[ooff + y * stride + x] = v; // Uint8ClampedArray rounds + clamps
    }
  }
}

function decodeJPEG(buf) {
  const d = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const n = d.length;
  let pos = 0;
  const u16 = () => { const v = (d[pos] << 8) | d[pos + 1]; pos += 2; return v; };
  if (n < 4 || d[0] !== 0xff || d[1] !== 0xd8) fail('not a JPEG file (missing SOI)');
  pos = 2;
  const qts = [], dcs = [], acs = [];
  let frame = null, ri = 0, adobe = null, sawScan = false;

  const readFrame = (len, progressive) => {
    const end = pos + len - 2;
    const prec = d[pos++];
    if (prec !== 8) fail(`unsupported JPEG precision ${prec} bit (only 8)`);
    const height = u16(), width = u16(), nc = d[pos++];
    if (!width || !height) fail('JPEG has zero size (DNL not supported)');
    if (width * height > 2.5e8) fail('JPEG too large');
    if (![1, 3, 4].includes(nc)) fail(`unsupported JPEG component count ${nc}`);
    const comps = [];
    let hmax = 1, vmax = 1;
    for (let i = 0; i < nc; i++) {
      const id = d[pos++], hv = d[pos++], tq = d[pos++];
      const h = hv >> 4, v = hv & 15;
      if (!h || !v || h > 4 || v > 4) fail('bad JPEG sampling factors');
      comps.push({ id, h, v, tq, pred: 0 });
      hmax = Math.max(hmax, h); vmax = Math.max(vmax, v);
    }
    pos = end;
    const mcusX = Math.ceil(width / (8 * hmax)), mcusY = Math.ceil(height / (8 * vmax));
    for (const c of comps) {
      c.bw = Math.ceil(Math.ceil((width * c.h) / hmax) / 8); c.bh = Math.ceil(Math.ceil((height * c.v) / vmax) / 8);
      c.bwm = mcusX * c.h; c.bhm = mcusY * c.v;
      c.coef = new Int16Array(c.bwm * c.bhm * 64);
    }
    return { width, height, comps, hmax, vmax, mcusX, mcusY, progressive };
  };

  /** Decode one scan starting at the SOS length field. */
  const readScan = () => {
    const len = u16(), end = pos + len - 2, ns = d[pos++];
    const sc = [];
    for (let i = 0; i < ns; i++) {
      const id = d[pos++], t = d[pos++];
      const c = frame.comps.find((x) => x.id === id) || frame.comps[i];
      sc.push({ c, dc: dcs[t >> 4], ac: acs[t & 15] });
    }
    const ss = d[pos++], se = Math.min(63, d[pos++]), a = d[pos++];
    const ah = a >> 4, al = a & 15;
    pos = end;
    let bitBuf = 0, bitCnt = 0, eobrun = 0, hitMarker = false;
    const fillBits = () => {
      while (bitCnt <= 24) {
        let b = 0;
        if (!hitMarker && pos < n) {
          b = d[pos];
          if (b === 0xff) {
            const b2 = d[pos + 1];
            if (b2 === 0) pos += 2;
            else if (b2 === 0xff) { pos++; continue; }
            else { hitMarker = true; b = 0; }
          } else pos++;
        }
        bitBuf |= b << (24 - bitCnt); bitCnt += 8;
      }
    };
    const readBit = () => { if (bitCnt < 1) fillBits(); const v = (bitBuf >>> 31) & 1; bitBuf <<= 1; bitCnt--; return v; };
    const receive = (k) => {
      if (!k) return 0;
      if (bitCnt < k) fillBits();
      const v = bitBuf >>> (32 - k); bitBuf <<= k; bitCnt -= k; return v;
    };
    const extend = (v, k) => (v < 1 << (k - 1) ? v - (1 << k) + 1 : v);
    const rxExt = (k) => (k ? extend(receive(k), k) : 0);
    const huff = (t) => {
      if (!t) fail('JPEG: missing Huffman table');
      if (bitCnt < 16) fillBits();
      const f = t.fast[bitBuf >>> 23];
      if (f) { const l = f >> 8; bitBuf <<= l; bitCnt -= l; return f & 255; }
      let code = bitBuf >>> 23, l = 9;
      bitBuf <<= 9; bitCnt -= 9;
      for (;;) {
        l++;
        if (l > 16) fail('JPEG: corrupt Huffman data');
        code = (code << 1) | readBit();
        if (t.maxcode[l] >= 0 && code <= t.maxcode[l] && code >= t.mincode[l]) return t.vals[t.valptr[l] + code - t.mincode[l]];
      }
    };
    let decodeBlock;
    if (!frame.progressive) {
      decodeBlock = (s, off) => {
        const co = s.c.coef, t = huff(s.dc);
        s.c.pred += rxExt(t); co[off] = s.c.pred;
        for (let k = 1; k < 64;) {
          const rs = huff(s.ac), r = rs >> 4, sz = rs & 15;
          if (!sz) { if (r < 15) break; k += 16; continue; }
          k += r;
          if (k > 63) break;
          co[off + ZZ[k]] = rxExt(sz); k++;
        }
      };
    } else if (ss === 0) {
      decodeBlock = ah === 0
        ? (s, off) => { const t = huff(s.dc); s.c.pred += rxExt(t) * (1 << al); s.c.coef[off] = s.c.pred; }
        : (s, off) => { if (readBit()) s.c.coef[off] |= 1 << al; };
    } else if (ah === 0) {
      decodeBlock = (s, off) => {
        if (eobrun > 0) { eobrun--; return; }
        const co = s.c.coef;
        for (let k = ss; k <= se;) {
          const rs = huff(s.ac), r = rs >> 4, sz = rs & 15;
          if (!sz) { if (r < 15) { eobrun = receive(r) + (1 << r) - 1; break; } k += 16; continue; }
          k += r;
          if (k > 63) break;
          co[off + ZZ[k]] = rxExt(sz) * (1 << al); k++;
        }
      };
    } else {
      const p1 = 1 << al, m1 = -1 << al;
      decodeBlock = (s, off) => {
        const co = s.c.coef;
        let k = ss;
        if (eobrun === 0) {
          for (; k <= se; k++) {
            const rs = huff(s.ac);
            let r = rs >> 4, sz = rs & 15;
            if (sz) sz = readBit() ? p1 : m1;
            else if (r !== 15) { eobrun = 1 << r; if (r) eobrun += receive(r); break; }
            do {
              const z = off + ZZ[k], cv = co[z];
              if (cv !== 0) { if (readBit() && (cv & p1) === 0) co[z] = cv >= 0 ? cv + p1 : cv + m1; }
              else if (--r < 0) break;
              k++;
            } while (k <= se);
            if (sz && k <= se) co[off + ZZ[k]] = sz;
          }
        }
        if (eobrun > 0) {
          for (; k <= se; k++) { const z = off + ZZ[k], cv = co[z]; if (cv !== 0 && readBit() && (cv & p1) === 0) co[z] = cv >= 0 ? cv + p1 : cv + m1; }
          eobrun--;
        }
      };
    }
    const single = sc.length === 1;
    const total = single ? sc[0].c.bw * sc[0].c.bh : frame.mcusX * frame.mcusY;
    let mcu = 0;
    while (mcu < total) {
      const upto = ri ? Math.min(total, mcu + ri) : total;
      for (const s of sc) s.c.pred = 0;
      eobrun = 0;
      for (; mcu < upto; mcu++) {
        if (single) {
          const s = sc[0], bx = mcu % s.c.bw, by = (mcu / s.c.bw) | 0;
          decodeBlock(s, (by * s.c.bwm + bx) * 64);
        } else {
          const mx = mcu % frame.mcusX, my = (mcu / frame.mcusX) | 0;
          for (const s of sc) for (let v = 0; v < s.c.v; v++) for (let h = 0; h < s.c.h; h++) decodeBlock(s, ((my * s.c.v + v) * s.c.bwm + mx * s.c.h + h) * 64);
        }
      }
      if (mcu >= total) break;
      // restart interval: drop leftover bits and consume RSTn
      bitBuf = 0; bitCnt = 0; hitMarker = false;
      while (pos < n - 1 && !(d[pos] === 0xff && d[pos + 1] >= 0xd0 && d[pos + 1] <= 0xd7)) {
        if (d[pos] === 0xff && d[pos + 1] !== 0 && d[pos + 1] !== 0xff) return; // some other marker: truncated scan
        pos++;
      }
      pos += 2;
    }
    // position at the next real marker (skip stuffing / RST markers / padding)
    while (pos < n - 1 && !(d[pos] === 0xff && d[pos + 1] !== 0 && d[pos + 1] !== 0xff && !(d[pos + 1] >= 0xd0 && d[pos + 1] <= 0xd7))) pos++;
  };

  while (pos < n) {
    if (d[pos] !== 0xff) { pos++; continue; }
    while (d[pos] === 0xff) pos++;
    const m = d[pos++];
    if (m === 0xd9) break;
    if (m === 0x00 || m === 0x01 || (m >= 0xd0 && m <= 0xd8)) continue;
    if (m === 0xda) {
      if (!frame) fail('JPEG: scan before frame');
      readScan(); sawScan = true;
      continue;
    }
    const len = u16(), end = pos + len - 2;
    if (m === 0xdb) {
      while (pos < end) {
        const pq = d[pos] >> 4, tq = d[pos++] & 15, t = new Float32Array(64);
        for (let i = 0; i < 64; i++) t[ZZ[i]] = pq ? u16() : d[pos++];
        qts[tq] = t;
      }
    } else if (m === 0xc4) {
      while (pos < end) {
        const tc = d[pos] >> 4, th = d[pos++] & 15, counts = d.subarray(pos, pos + 16);
        pos += 16;
        let total = 0; for (let i = 0; i < 16; i++) total += counts[i];
        const vals = d.subarray(pos, pos + total); pos += total;
        (tc ? acs : dcs)[th] = buildHuffman(counts, vals);
      }
    } else if (m === 0xc0 || m === 0xc1 || m === 0xc2) {
      if (frame) fail('JPEG: multiple frames');
      frame = readFrame(len, m === 0xc2);
    } else if (m >= 0xc3 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      fail('unsupported JPEG variant (arithmetic/lossless/hierarchical); re-save it as baseline or progressive JPEG, or PNG');
    } else if (m === 0xdd) {
      ri = u16();
    } else if (m === 0xee) {
      if (d[pos] === 0x41 && d[pos + 1] === 0x64 && d[pos + 2] === 0x6f && d[pos + 3] === 0x62 && d[pos + 4] === 0x65) adobe = { transform: d[pos + 11] };
    }
    pos = end;
  }
  if (!frame || !sawScan) fail('JPEG: no image data');

  // ---- reconstruct component planes ----
  const { width: W, height: H, comps, hmax, vmax } = frame;
  const planes = [], tmp = new Float32Array(64);
  for (const c of comps) {
    const q = qts[c.tq]; if (!q) fail('JPEG: missing quantisation table');
    const pw = c.bwm * 8, ph = c.bhm * 8, pl = new Uint8ClampedArray(pw * ph);
    for (let by = 0; by < c.bhm; by++) for (let bx = 0; bx < c.bwm; bx++) idctBlock(c.coef, (by * c.bwm + bx) * 64, q, pl, by * 8 * pw + bx * 8, pw, tmp);
    c.coef = null;
    planes.push({ pl, pw, c });
  }
  const sampler = ({ pl, pw, c }) => {
    const fx = c.h / hmax, fy = c.v / vmax, cw = Math.ceil(W * fx), ch = Math.ceil(H * fy);
    if (fx === 1 && fy === 1) return (x, y) => pl[y * pw + x];
    return (x, y) => {
      const sx = Math.min(cw - 1, Math.max(0, (x + 0.5) * fx - 0.5)), sy = Math.min(ch - 1, Math.max(0, (y + 0.5) * fy - 0.5));
      const x0 = sx | 0, y0 = sy | 0, x1 = Math.min(cw - 1, x0 + 1), y1 = Math.min(ch - 1, y0 + 1), tx = sx - x0, ty = sy - y0;
      const a = pl[y0 * pw + x0] * (1 - tx) + pl[y0 * pw + x1] * tx, b = pl[y1 * pw + x0] * (1 - tx) + pl[y1 * pw + x1] * tx;
      return a * (1 - ty) + b * ty;
    };
  };
  const S = planes.map(sampler), nc = comps.length;
  const out = new Uint8Array(W * H * 4);
  const cl = (v) => (v < 0 ? 0 : v > 255 ? 255 : v + 0.5);
  const ycc = nc === 3
    ? !(adobe && adobe.transform === 0) && !(comps[0].id === 0x52 && comps[1].id === 0x47 && comps[2].id === 0x42)
    : nc === 4 && !!adobe && adobe.transform === 2;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      if (nc === 1) { const g = cl(S[0](x, y)); out[o] = out[o + 1] = out[o + 2] = g; }
      else if (nc === 3) {
        const Y = S[0](x, y), cb = S[1](x, y) - 128, cr = S[2](x, y) - 128;
        if (ycc) { out[o] = cl(Y + 1.402 * cr); out[o + 1] = cl(Y - 0.344136 * cb - 0.714136 * cr); out[o + 2] = cl(Y + 1.772 * cb); }
        else { out[o] = cl(Y); out[o + 1] = cl(cb + 128); out[o + 2] = cl(cr + 128); }
      } else {
        let c = S[0](x, y), m = S[1](x, y), yy = S[2](x, y); const k = S[3](x, y);
        if (ycc) { const Y = c, cb = m - 128, cr = yy - 128; c = cl(Y + 1.402 * cr); m = cl(Y - 0.344136 * cb - 0.714136 * cr); yy = cl(Y + 1.772 * cb); }
        const inv = adobe ? 1 : 0, kf = (inv ? k : 255 - k) / 255; // Adobe CMYK JPEGs store inverted values
        out[o] = cl((inv ? c : 255 - c) * kf); out[o + 1] = cl((inv ? m : 255 - m) * kf); out[o + 2] = cl((inv ? yy : 255 - yy) * kf);
      }
      out[o + 3] = 255;
    }
  }
  return { width: W, height: H, data: out };
}

module.exports = { decodeJPEG };
