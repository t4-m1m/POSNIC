'use strict';
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const zlib = require('zlib');
const pngToIcoModule = require('png-to-ico');
const pngToIco = typeof pngToIcoModule === 'function' ? pngToIcoModule : pngToIcoModule.default;
const root = path.join(__dirname, '..');
const svg = path.join(root, 'frontend-v2', 'assets', 'samarinapos-logo.svg');
const builds = path.join(root, 'builds');
(async () => {
  const compressed = path.join(root, 'assets', 'samarinapos-logo.svg.gz');
  if (!fs.existsSync(compressed)) throw new Error('Approved SamarinaPOS SVG archive is missing: ' + compressed);
  fs.mkdirSync(path.dirname(svg), { recursive: true });
  fs.writeFileSync(svg, zlib.gunzipSync(fs.readFileSync(compressed)));
  fs.mkdirSync(builds, { recursive: true });
  if (typeof pngToIco !== 'function') throw new Error('png-to-ico module export is not callable');
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const buffers = [];
  for (const size of sizes) {
    const png = await sharp(svg).resize(size, size, { fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 0 } }).png().toBuffer();
    buffers.push(png);
    if (size === 256) fs.writeFileSync(path.join(builds, 'icon-256.png'), png);
  }
  fs.writeFileSync(path.join(builds, 'app.ico'), await pngToIco(buffers));
  console.log('SamarinaPOS app.ico and icon-256.png generated from approved SVG.');
})().catch(error => { console.error(error); process.exit(1); });
