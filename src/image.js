'use strict';
// Image/file I/O helpers: format sniffing (PNG / JPEG), friendly file errors, output directory creation.
const fs = require('fs');
const path = require('path');
const { fail, ApError } = require('./util');
const { decodePNG } = require('./png');
const { decodeJPEG } = require('./jpegdec');

const MAX_PIXELS = 100e6;
/** Read a whole file, turning fs errors into agent-readable ApErrors. */
function readInput(file, what = 'file') {
  try { return fs.readFileSync(file); } catch (e) {
    const why = { ENOENT: 'does not exist', EACCES: 'permission denied', EISDIR: 'is a directory' }[e.code] || e.message;
    return fail(`cannot read ${what} '${file}': ${why}`);
  }
}
/** Write a file (creating parent directories), turning fs errors into ApErrors. */
function writeOutput(file, data) {
  try { fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true }); fs.writeFileSync(file, data); } catch (e) {
    fail(`cannot write '${file}': ${e.code === 'EACCES' ? 'permission denied' : e.message}`);
  }
}
/** Detect format from magic bytes. */
function sniff(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return 'jpeg';
  return null;
}
/** Decode PNG or JPEG file contents -> {width,height,data(RGBA), format}. */
function decodeImage(buf, name = 'image') {
  const fmt = sniff(buf);
  if (!fmt) fail(`'${name}' is not a PNG or JPEG image (other formats: convert to PNG first)`);
  let img;
  try { img = fmt === 'png' ? decodePNG(buf) : decodeJPEG(buf); } catch (e) {
    if (e instanceof ApError) throw e;
    fail(`cannot decode ${fmt.toUpperCase()} '${name}': ${e.message}`);
  }
  if (!img.width || !img.height || img.width * img.height > MAX_PIXELS) fail(`'${name}': image size ${img.width}x${img.height} out of range (max 100 MP)`);
  img.format = fmt;
  return img;
}
/** Load an image file by path. */
function loadImage(file) { return decodeImage(readInput(file, 'image'), path.basename(file)); }

module.exports = { readInput, writeOutput, decodeImage, loadImage, sniff };
