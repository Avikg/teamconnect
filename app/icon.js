'use strict';
// Generates the RelayDesk icon (a monitor with a link arrow) as a PNG buffer,
// so the app ships without binary assets.
const zlib = require('zlib');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function makeIconPng(size = 64) {
  const px = Buffer.alloc(size * size * 4);
  const s = size / 64;
  const set = (x, y, r, g, b, a = 255) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const i = (y * size + x) * 4;
    px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = a;
  };
  const inRounded = (x, y, x0, y0, x1, y1, rad) => {
    if (x < x0 || x > x1 || y < y0 || y > y1) return false;
    const cx = Math.min(Math.max(x, x0 + rad), x1 - rad);
    const cy = Math.min(Math.max(y, y0 + rad), y1 - rad);
    return (x - cx) ** 2 + (y - cy) ** 2 <= rad * rad;
  };
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / s; const v = (y + 0.5) / s; // 64-unit design space
      if (!inRounded(u, v, 2, 2, 62, 62, 14)) continue;
      // background gradient teal -> blue
      const t = (u + v) / 128;
      let r = Math.round(20 + 10 * t); let g = Math.round(184 - 80 * t); let b = Math.round(166 + 60 * t);
      // monitor frame
      const inScreenOuter = inRounded(u, v, 12, 15, 52, 42, 4);
      const inScreenInner = inRounded(u, v, 16, 19, 48, 38, 2);
      const stand = (u >= 29 && u <= 35 && v >= 42 && v <= 48) || (u >= 22 && u <= 42 && v >= 47 && v <= 51);
      if ((inScreenOuter && !inScreenInner) || stand) { r = 255; g = 255; b = 255; }
      // arrow inside the screen
      const ax = u - 32; const ay = v - 28.5;
      const shaft = ay >= -1.6 && ay <= 1.6 && ax >= -10 && ax <= 4;
      const head = ax >= 2 && ax <= 10 && Math.abs(ay) <= (10 - ax) * 0.75;
      if (shaft || head) { r = 255; g = 255; b = 255; }
      set(x, y, r, g, b);
    }
  }
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    px.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

module.exports = { makeIconPng };
