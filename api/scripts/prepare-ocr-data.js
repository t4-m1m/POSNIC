'use strict';

// Copy only the language packs selected for SamarinaPOS into the Tesseract
// language directory. This runs automatically during the normal API install,
// so packaged tills never need to download OCR models or be configured.
const fs = require('fs');
const path = require('path');

const languages = ['eng', 'fra', 'ara', 'chi_sim', 'chi_tra'];
const apiRoot = path.resolve(__dirname, '..');
const tesseractEntry = require.resolve('tesseract.js');
let packageRoot = path.dirname(tesseractEntry);
while (packageRoot !== path.dirname(packageRoot) && !fs.existsSync(path.join(packageRoot, 'package.json'))) {
  packageRoot = path.dirname(packageRoot);
}
const destination = path.join(packageRoot, 'lang-data');
fs.mkdirSync(destination, { recursive: true });

for (const language of languages) {
  const pack = require('@tesseract.js-data/' + language);
  const source = pack.langPath;
  const file = path.join(source, language + '.traineddata.gz');
  if (!fs.existsSync(file)) {
    throw new Error('Missing bundled OCR language data: ' + language);
  }
  fs.copyFileSync(file, path.join(destination, language + '.traineddata.gz'));
}

const bundled = fs.readdirSync(destination).filter(name => name.endsWith('.traineddata.gz'));
if (languages.some(language => !bundled.includes(language + '.traineddata.gz'))) {
  throw new Error('OCR language bundle is incomplete.');
}
process.stdout.write('SamarinaPOS local OCR language data ready: ' + languages.join(', ') + '\n');
