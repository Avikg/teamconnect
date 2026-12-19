'use strict';
// Writes build/icon.png (512px) and build/icon.ico (16-256px, PNG-compressed
// entries) from the same drawing code the app uses at runtime.
const fs = require('fs');
const path = require('path');
const { makeIconPng } = require('../app/icon');

const out = path.join(__dirname, '..', 'build');
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'icon.png'), makeIconPng(512));

const sizes = [16, 24, 32, 48, 64, 128, 256];
const images = sizes.map((s) => makeIconPng(s));
const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0); // reserved
header.writeUInt16LE(1, 2); // type: icon
header.writeUInt16LE(sizes.length, 4);
const dir = Buffer.alloc(16 * sizes.length);
let offset = 6 + dir.length;
sizes.forEach((s, i) => {
  const e = i * 16;
  dir[e] = s >= 256 ? 0 : s; // 0 means 256
  dir[e + 1] = s >= 256 ? 0 : s;
  dir[e + 2] = 0; // palette
  dir[e + 3] = 0;
  dir.writeUInt16LE(1, e + 4); // planes
  dir.writeUInt16LE(32, e + 6); // bpp
  dir.writeUInt32LE(images[i].length, e + 8);
  dir.writeUInt32LE(offset, e + 12);
  offset += images[i].length;
});
fs.writeFileSync(path.join(out, 'icon.ico'), Buffer.concat([header, dir, ...images]));
console.log('wrote build/icon.png and build/icon.ico');
