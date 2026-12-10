'use strict';
// Baseline JPEG encoder (4:4:4, standard Huffman tables). Alpha is flattened onto a background colour.
const ZZ = [0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63];
const QL = [16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99];
const QC = [17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99];
const DC_L_N = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
const DC_C_N = [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0];
const DC_V = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const AC_L_N = [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d];
const AC_L_V = [0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa];
const AC_C_N = [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77];
const AC_C_V = [0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71, 0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0, 0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa];

function buildHuff(counts, vals) {
  const codes = new Array(256).fill(null);
  let code = 0, k = 0;
  for (let len = 1; len <= 16; len++) {
    for (let i = 0; i < counts[len - 1]; i++) codes[vals[k++]] = [code++, len];
    code <<= 1;
  }
  return codes;
}
const COS = (() => { // T[u][x] = c(u)/2 * cos((2x+1)u*pi/16)
  const t = new Float64Array(64);
  for (let u = 0; u < 8; u++) for (let x = 0; x < 8; x++) t[u * 8 + x] = (u === 0 ? Math.SQRT1_2 : 1) * 0.5 * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
  return t;
})();

function encodeJPEG(rgba, w, h, quality, bg) {
  quality = Math.max(1, Math.min(100, Math.round(quality == null ? 90 : quality)));
  bg = bg || [255, 255, 255];
  const sc = quality < 50 ? 5000 / quality : 200 - quality * 2;
  const mkQ = (base) => base.map((v) => Math.max(1, Math.min(255, Math.floor((v * sc + 50) / 100))));
  const ql = mkQ(QL), qc = mkQ(QC);
  const tabs = [buildHuff(DC_L_N, DC_V), buildHuff(AC_L_N, AC_L_V), buildHuff(DC_C_N, DC_V), buildHuff(AC_C_N, AC_C_V)];
  let out = Buffer.alloc(Math.max(65536, w * h), 0), n = 0;
  const ensure = (k) => { if (n + k > out.length) { const nb = Buffer.alloc(Math.max(out.length * 2, n + k)); out.copy(nb, 0, 0, n); out = nb; } };
  const b = (v) => { ensure(1); out[n++] = v; };
  const w16 = (v) => { b(v >> 8); b(v & 255); };
  const seg = (m, bytes) => { b(0xff); b(m); w16(bytes.length + 2); for (const v of bytes) b(v); };
  b(0xff); b(0xd8);
  seg(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  seg(0xdb, [0, ...ZZ.map((i) => ql[i])]);
  seg(0xdb, [1, ...ZZ.map((i) => qc[i])]);
  seg(0xc0, [8, h >> 8, h & 255, w >> 8, w & 255, 3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1]);
  seg(0xc4, [0x00, ...DC_L_N, ...DC_V]);
  seg(0xc4, [0x10, ...AC_L_N, ...AC_L_V]);
  seg(0xc4, [0x01, ...DC_C_N, ...DC_V]);
  seg(0xc4, [0x11, ...AC_C_N, ...AC_C_V]);
  seg(0xda, [3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 63, 0]);
  let bits = 0, nb = 0;
  const put = (code, len) => {
    bits = (bits << len) | (code & ((1 << len) - 1)); nb += len;
    while (nb >= 8) { const v = (bits >> (nb - 8)) & 255; b(v); if (v === 255) b(0); nb -= 8; }
    bits &= (1 << nb) - 1;
  };
  const planes = [new Float32Array(64), new Float32Array(64), new Float32Array(64)];
  const tmp = new Float64Array(64), coef = new Float64Array(64);
  const prevDC = [0, 0, 0];
  const encBlock = (px, ci) => {
    const q = ci === 0 ? ql : qc, dcT = tabs[ci === 0 ? 0 : 2], acT = tabs[ci === 0 ? 1 : 3];
    for (let u = 0; u < 8; u++) for (let x = 0; x < 8; x++) { let s = 0; for (let k = 0; k < 8; k++) s += COS[u * 8 + k] * px[x * 0 + k * 8 + x]; tmp[u * 8 + x] = s; }
    for (let u = 0; u < 8; u++) for (let v = 0; v < 8; v++) { let s = 0; for (let k = 0; k < 8; k++) s += tmp[u * 8 + k] * COS[v * 8 + k]; coef[u * 8 + v] = s; }
    const z = new Int32Array(64);
    for (let i = 0; i < 64; i++) z[i] = Math.round(coef[ZZ[i]] / q[ZZ[i]]);
    let diff = z[0] - prevDC[ci]; prevDC[ci] = z[0];
    let a = Math.abs(diff), cat = 0; while (a) { cat++; a >>= 1; }
    put(dcT[cat][0], dcT[cat][1]);
    if (cat) put(diff < 0 ? diff - 1 : diff, cat);
    let run = 0;
    for (let i = 1; i < 64; i++) {
      const v = z[i];
      if (v === 0) { run++; continue; }
      while (run > 15) { put(acT[0xf0][0], acT[0xf0][1]); run -= 16; }
      let aa = Math.abs(v), c = 0; while (aa) { c++; aa >>= 1; }
      const sym = (run << 4) | c;
      put(acT[sym][0], acT[sym][1]);
      put(v < 0 ? v - 1 : v, c);
      run = 0;
    }
    if (run > 0) put(acT[0][0], acT[0][1]);
  };
  for (let by = 0; by < h; by += 8) {
    for (let bx = 0; bx < w; bx += 8) {
      for (let j = 0; j < 8; j++) {
        const y = Math.min(h - 1, by + j);
        for (let i = 0; i < 8; i++) {
          const x = Math.min(w - 1, bx + i), o = (y * w + x) * 4, al = rgba[o + 3] / 255;
          const r = rgba[o] * al + bg[0] * (1 - al), g = rgba[o + 1] * al + bg[1] * (1 - al), bl = rgba[o + 2] * al + bg[2] * (1 - al);
          const k = j * 8 + i;
          planes[0][k] = 0.299 * r + 0.587 * g + 0.114 * bl - 128;
          planes[1][k] = -0.168736 * r - 0.331264 * g + 0.5 * bl;
          planes[2][k] = 0.5 * r - 0.418688 * g - 0.081312 * bl;
        }
      }
      for (let c = 0; c < 3; c++) encBlock(planes[c], c);
    }
  }
  if (nb > 0) put(0x7f, 8 - nb);
  b(0xff); b(0xd9);
  return out.subarray(0, n);
}
module.exports = { encodeJPEG };
