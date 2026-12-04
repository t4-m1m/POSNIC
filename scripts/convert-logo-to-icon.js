const sharp = require('sharp');
const pngToIcoModule = require('png-to-ico');
const pngToIco = typeof pngToIcoModule === 'function' ? pngToIcoModule : pngToIcoModule.default;
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const BUILDS = path.join(ROOT, 'builds');
const LOGO = path.join(ROOT, 'frontend-v2', 'assets', 'samarinapos-logo.svg');

async function convertSvgToIcons() {
  if (!fs.existsSync(LOGO)) throw new Error(`SamarinaPOS SVG logo not found: ${LOGO}`);
  fs.mkdirSync(BUILDS, { recursive: true });
  const source = fs.readFileSync(LOGO, 'utf8');
  // Crop the supplied logo's emblem for square Windows application icons.
  const mark = source.replace('viewBox="40 280 1320 730"', 'viewBox="520 285 360 410"');
  if (mark === source) throw new Error('Unexpected SamarinaPOS SVG viewBox; refusing to build an incorrect icon.');
  const sizes = [16, 24, 32, 48, 64, 128, 256], pngBuffers = [];
  for (const size of sizes) {
    const buffer = await sharp(Buffer.from(mark)).resize(size, size, { fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 0 } }).png().toBuffer();
    pngBuffers.push(buffer);
    fs.writeFileSync(path.join(BUILDS, `icon-${size}.png`), buffer);
  }
  const largest = pngBuffers[pngBuffers.length - 1];
  fs.writeFileSync(path.join(BUILDS, 'icon-256.png'), largest);
  fs.writeFileSync(path.join(BUILDS, 'favicon.png'), largest);
  const ico = await pngToIco(pngBuffers);
  fs.writeFileSync(path.join(BUILDS, 'app.ico'), ico);
  fs.writeFileSync(path.join(BUILDS, 'icon.ico'), ico);
  console.log('SamarinaPOS SVG logo emblem converted to builds/app.ico and PNG icon sizes.');
}

convertSvgToIcons().catch(error => { console.error('SamarinaPOS icon generation failed:', error); process.exit(1); });
