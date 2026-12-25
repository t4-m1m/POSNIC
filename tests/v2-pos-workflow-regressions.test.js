'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('F7 parcel forms expose a searchable wilaya filter wired to the existing territory select', () => {
  const app = read('frontend-v2/core/app.js');
  assert.equal((app.match(/data-zr-wilaya-search/g) || []).length, 3);
  assert.match(app, /form\?\.elements\?\.cityTerritoryId/);
  assert.match(app, /catalog\?\.wilayas/);
  assert.match(app, /bridge\.communes\(credentials,wilayaId\)/);
});

test('fast label copies start empty and receive focus after the print drawer renders', () => {
  const app = read('frontend-v2/core/app.js');
  const start = app.indexOf('async function openFastLabelPrint');
  const end = app.indexOf('async function hydrateLabelPrintItem', start);
  const block = app.slice(start, end);
  assert.match(block, /name="copies" type="number" min="1" max="999" step="1" value="" required autofocus/);
  assert.match(block, /copiesInput\.focus\(\{preventScroll:true\}\)/);
  assert.doesNotMatch(block, /saved\.copies|Number\(defaultCopies\)/);
});

test('the existing client-directory search filters the full loaded directory without adding a second field', () => {
  const app = read('frontend-v2/core/app.js');
  assert.match(app, /get\('customers',\{limit:1000,page:1\}\)/);
  assert.match(app, /id==='clients'&&tab===0\?'Rechercher client, téléphone, e-mail, wilaya/);
  assert.match(app, /state\.customerDirectorySearch=e\.target\.value/);
  assert.match(app, /directoryTerms\.every\(term=>searchable\.includes\(term\)\)/);
});

test('adding a cashier catalogue result clears the query and restores the default catalogue', () => {
  const app = read('frontend-v2/core/app.js');
  assert.match(app, /state\.barcodeSearch='';const searchInput=document\.querySelector\('#barcode-search'\);if\(searchInput\)searchInput\.value='';addItem\(item\)/);
  assert.match(app, /addItem\(item,1,\{render:false\}\);if\(!ok\)return;state\.barcodeSearch='';const searchInput=document\.querySelector\('#barcode-search'\)/);
});

test('thermal HTML receipts resolve a real configured thermal printer, never a virtual Windows default', () => {
  const hardware = read('src/hardware-manager.js');
  assert.match(hardware, /require\('\.\/device-preferences'\)\.receiptPrinterName\(\)/);
  assert.match(hardware, /tysoo\|tysso/i);
  assert.match(hardware, /isVirtualPrinter/);
  assert.match(hardware, /Aucune imprimante thermique configurée ou détectée/);
  assert.match(hardware, /const deviceName = await this\._resolvePrinterName\(requestedPrinterName\)/);
});
