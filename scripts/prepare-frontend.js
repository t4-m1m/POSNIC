const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
const required = [
  'frontend-v2/index.html',
  'frontend-v2/package.json',
  'frontend-v2/styles/tokens.css',
  'frontend-v2/styles/app.css',
  'frontend-v2/core/app.js',
  'frontend-v2/core/api.js',
  'frontend/mobile/index.html',
  'frontend/mobile/app.js',
  'frontend/mobile/mobile.css'
];
for (const relative of required) {
  const absolute = path.join(root, relative);
  if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
    throw new Error('[frontend] Required POSNIC Next / Samarina Companion asset is missing: ' + relative);
  }
}
const indexPath = path.join(root, 'frontend-v2/index.html');
const run = process.env.GITHUB_RUN_NUMBER || 'local';
const version = require(path.join(root, 'package.json')).version;
const assetStamp = `${version}-build-${run}-instant-admin-save`;
const buildStamp = `SamarinaPOS v${assetStamp}`;
let html = fs.readFileSync(indexPath, 'utf8');
const previousAssetStamp = html.match(/\.\/core\/app\.js\\?v=([^"' ]+)/)?.[1];
html = html.replace(/SamarinaPOS v[0-9.]+-build-[^"' ]+/g, buildStamp);
if (previousAssetStamp) html = html.split(previousAssetStamp).join(assetStamp);
fs.writeFileSync(indexPath, html, 'utf8');
console.log('[frontend] POSNIC Next renderer and Companion assets ready; stamped ' + buildStamp);
