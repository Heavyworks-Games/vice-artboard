'use strict';

// Tiny pure-Node PNG encoder/decoder (zlib + crc32). Used to make fixture images without Python
// (tests, the fake codex) and to read image sizes cheaply. Only 8-bit, non-interlaced images are
// decoded; that covers everything Pillow and the image model write.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 as used by PNG chunks. */
function crc32(buf, crc = 0xffffffff) {
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return crc;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE((crc32(data, crc32(typeBuf)) ^ 0xffffffff) >>> 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function checkSize(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`bad PNG size ${width}x${height}`);
  }
}

/** Encodes an RGBA buffer (width * height * 4 bytes) as an 8-bit RGBA PNG. Returns a Buffer. */
function encodePng(width, height, rgba) {
  checkSize(width, height);
  const stride = width * 4;
  if (!rgba || rgba.length !== stride * height) {
    throw new Error(`RGBA buffer must be ${stride * height} bytes, got ${rgba ? rgba.length : 0}`);
  }
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Writes an RGBA buffer to `file` as PNG (creating the folder). Returns `file`. */
function writePng(file, width, height, rgba) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, encodePng(width, height, rgba));
  return file;
}

/** Parses a colour: [r,g,b], [r,g,b,a], '#rgb', '#rrggbb' or '#rrggbbaa'. Returns [r,g,b,a]. */
function toRgba(color) {
  if (Array.isArray(color)) {
    const [r, g, b, a = 255] = color;
    return [r, g, b, a].map((v) => Math.max(0, Math.min(255, Math.round(v))));
  }
  let hex = String(color || '').replace(/^#/, '');
  if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
  if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(hex)) throw new Error(`bad colour ${color}`);
  const v = (i) => parseInt(hex.slice(i, i + 2), 16);
  return [v(0), v(2), v(4), hex.length === 8 ? v(6) : 255];
}

/** Makes a width x height RGBA buffer filled with `color`. */
function solidRgba(width, height, color) {
  checkSize(width, height);
  const c = toRgba(color);
  const buf = Buffer.alloc(width * height * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = c[0];
    buf[i + 1] = c[1];
    buf[i + 2] = c[2];
    buf[i + 3] = c[3];
  }
  return buf;
}

/** Fills the rectangle (x, y, w, h) of an RGBA buffer with `color`, clipped to the image. */
function drawRect(rgba, width, x, y, w, h, color) {
  const height = rgba.length / (width * 4);
  const c = toRgba(color);
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(width, Math.floor(x + w));
  const y1 = Math.min(height, Math.floor(y + h));
  for (let yy = y0; yy < y1; yy++) {
    for (let xx = x0; xx < x1; xx++) {
      const i = (yy * width + xx) * 4;
      rgba[i] = c[0];
      rgba[i + 1] = c[1];
      rgba[i + 2] = c[2];
      rgba[i + 3] = c[3];
    }
  }
  return rgba;
}

/**
 * Writes a solid-colour PNG, optionally with filled rectangles on top:
 * solidPng(file, 64, 48, '#00ff00', [{ x, y, w, h, color }]). Returns `file`.
 */
function solidPng(file, width, height, color, rects = []) {
  const rgba = solidRgba(width, height, color);
  for (const r of rects) drawRect(rgba, width, r.x, r.y, r.w, r.h, r.color);
  return writePng(file, width, height, rgba);
}

/** Reads the IHDR of a PNG buffer: { width, height, bitDepth, colorType, interlace }. */
function readPngHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(SIGNATURE)) {
    throw new Error('not a PNG');
  }
  if (buf.toString('ascii', 12, 16) !== 'IHDR') throw new Error('PNG without IHDR');
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    bitDepth: buf[24],
    colorType: buf[25],
    interlace: buf[28],
  };
}

/** Width and height of a PNG file, read from its header only. */
function pngSize(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(33);
    fs.readSync(fd, buf, 0, 33, 0);
    const { width, height } = readPngHeader(buf);
    return { width, height };
  } finally {
    fs.closeSync(fd);
  }
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/**
 * Decodes an 8-bit, non-interlaced PNG (grey, grey+alpha, RGB, RGBA or palette) into
 * { width, height, data } where data is RGBA. Throws on anything else.
 */
function decodePng(buf) {
  const hdr = readPngHeader(buf);
  const { width, height, bitDepth, colorType, interlace } = hdr;
  const channels = CHANNELS[colorType];
  if (bitDepth !== 8 || !channels || interlace !== 0) {
    throw new Error(`unsupported PNG (bit depth ${bitDepth}, colour type ${colorType}, interlace ${interlace})`);
  }
  const idat = [];
  let palette = null;
  let trns = null;
  for (let off = 8; off + 8 <= buf.length; ) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IDAT') idat.push(data);
    else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[src + i];
      const a = i >= channels ? px[dst + i - channels] : 0;
      const b = y > 0 ? px[dst - stride + i] : 0;
      const c = y > 0 && i >= channels ? px[dst - stride + i - channels] : 0;
      let v;
      if (filter === 0) v = x;
      else if (filter === 1) v = x + a;
      else if (filter === 2) v = x + b;
      else if (filter === 3) v = x + ((a + b) >> 1);
      else if (filter === 4) v = x + paeth(a, b, c);
      else throw new Error(`bad PNG filter ${filter}`);
      px[dst + i] = v & 0xff;
    }
  }
  const out = Buffer.alloc(width * height * 4);
  for (let p = 0, q = 0; p < width * height; p++, q += channels) {
    const o = p * 4;
    if (colorType === 6) {
      px.copy(out, o, q, q + 4);
    } else if (colorType === 2) {
      out[o] = px[q];
      out[o + 1] = px[q + 1];
      out[o + 2] = px[q + 2];
      out[o + 3] = 255;
    } else if (colorType === 0 || colorType === 4) {
      out[o] = out[o + 1] = out[o + 2] = px[q];
      out[o + 3] = colorType === 4 ? px[q + 1] : 255;
    } else {
      const idx = px[q];
      if (!palette || idx * 3 + 2 >= palette.length) throw new Error('bad PNG palette');
      out[o] = palette[idx * 3];
      out[o + 1] = palette[idx * 3 + 1];
      out[o + 2] = palette[idx * 3 + 2];
      out[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { width, height, data: out };
}

/** Reads and decodes a PNG file. See decodePng. */
function readPng(file) {
  return decodePng(fs.readFileSync(file));
}

/** RGBA of pixel (x, y) in a decoded image. */
function pixelAt(img, x, y) {
  const i = (y * img.width + x) * 4;
  return [img.data[i], img.data[i + 1], img.data[i + 2], img.data[i + 3]];
}

module.exports = {
  crc32,
  encodePng,
  writePng,
  toRgba,
  solidRgba,
  drawRect,
  solidPng,
  readPngHeader,
  pngSize,
  decodePng,
  readPng,
  pixelAt,
};
