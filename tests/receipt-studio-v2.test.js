'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { render: renderThermalReceipt } = require('../src/tysoo-prp300-receipt');
const { parse: parseThermalReceipt, asLines: thermalReceiptLines } = require('../src/escpos-preview');
const {
  receiptSaleNumber,
  receiptSaleDate,
  normalizeReceiptElements,
  moveReceiptElement,
  receiptAmountDue,
  buildVariantCombinations,
} = require('../frontend-v2/core/receipt-designer.mjs');

test('receipt always prefers the human sale number over Mongo identifiers', () => {
  assert.equal(receiptSaleNumber({
    sales_id: '507f1f77bcf86cd799439011',
    _id: '507f1f77bcf86cd799439012',
    sale_number: '0000128',
  }), '0000128');
  assert.equal(receiptSaleNumber({ sales_id: 'S-128' }), 'S-128');
  assert.equal(receiptSaleNumber({ sales_id: '507f1f77bcf86cd799439011', _id: '507f1f77bcf86cd799439012' }), '');
});

test('receipt date uses a timestamp when the first sale date field contains only a date', () => {
  const value = receiptSaleDate({
    date: '2026-11-25',
    created_at: '2026-11-25T11:42:00.000Z',
  });
  assert.match(value, /11:42/);
});

test('receipt date skips midnight date placeholders when an actual creation timestamp exists', () => {
  const value = receiptSaleDate({
    date: '2026-11-25T00:00:00.000Z',
    createdAt: '2026-11-25T11:42:00.000Z',
  });
  assert.match(value, /11:42/);
  const dateObjectValue = receiptSaleDate({
    date: new Date(Date.UTC(2026, 10, 25)),
    created_at: '2026-11-25T11:42:00.000Z',
  });
  assert.match(dateObjectValue, /11:42/);
});

test('receipt date parses Mongo Extended JSON millisecond timestamps', () => {
  const value = receiptSaleDate({
    date: { $date: { $numberLong: String(Date.UTC(2026, 10, 20, 10, 15)) } },
  });
  assert.match(value, /20\/11\/2026/);
});

test('F6 receipt uses the original sale timestamp instead of the later settlement date', () => {
  const value = receiptSaleDate({
    versement_checkout: { initial_amount: 1000 },
    created_date: '2026-11-20T10:15:00.000Z',
    date: '2026-11-24T18:30:00.000Z',
  });
  assert.match(value, /20\/11\/2026/);
});

test('receipt date uses the original sale date and preserves local date/time strings', () => {
  assert.equal(receiptSaleDate({
    date: '25/11/2026 10:42 AM',
    created_date: '25/11/2026 11:00 AM',
  }), '25/11/2026 10:42 AM');
  assert.notEqual(receiptSaleDate({ created_date: '2026-11-25T10:42:00.000Z' }), 'Date non renseignée');
  assert.equal(receiptSaleDate({ updated_date: '2026-11-26T08:00:00.000Z' }), 'Date non renseignée');
});


test('receipt date falls back to the immutable Mongo creation timestamp when legacy date fields are absent', () => {
  const seconds = Math.floor(Date.UTC(2026, 10, 25, 11, 42, 0) / 1000);
  const objectId = seconds.toString(16).padStart(8, '0') + '0'.repeat(16);
  assert.match(receiptSaleDate({ _id: objectId }), /25\/11\/2026/);
});

test('receipt artwork keeps negative top/left offsets and larger printer fonts after normalization', () => {
  const [logo] = normalizeReceiptElements([{ id: 'logo', type: 'logo', x: -12, y: -18, w: 120, h: 20, fontSize: 64 }]);
  assert.equal(logo.x, -12);
  assert.equal(logo.y, -18);
  assert.equal(logo.w, 120);
  assert.equal(logo.fontSize, 64);
});

test('dragging an image can move its top edge beyond the paper edge', () => {
  const logo = { x: 5, y: 2 };
  moveReceiptElement(logo, { x: 5, y: 2 }, { x: 0, y: -20 });
  assert.equal(logo.y, -18);
});

test('thermal sale receipts wrap long baskets, retain every line and emphasize the total', () => {
  const longName = 'MANTEAU SAMARINA COLLECTION HIVER MODELE 2026 TAILLE XL COULEUR NOIR';
  const bytes = renderThermalReceipt({
    billNo: '0000456',
    date: '26/11/2026 14:35',
    storeName: 'SAMARINA',
    cashier: 'AMINE',
    customer: ['Client: HADDAD NAJIMA'],
    items: Array.from({ length: 28 }, (_, index) => ({
      name: index === 0 ? longName : 'ARTICLE TEST ' + (index + 1),
      qty: 1,
      rate: 1000,
      amount: 1000,
    })),
    subTotal: 28000,
    total: 28000,
    payments: [{ label: 'Cash', amount: 26000 }, { label: 'Credit', amount: 2000 }],
    design: { showBarcode: true, totalSize: 'large', totalBold: true, boldItemNames: true, boldItemAmounts: true },
  }, { paperWidth: '80', cut: true });
  const lines = thermalReceiptLines(parseThermalReceipt(bytes, 48)).join('\n');
  assert.match(lines, /MANTEAU SAMARINA/);
  assert.match(lines, /ARTICLE TEST 28/);
  assert.match(lines, /TOTAL/);
  assert.match(lines, /Cash/);
  assert.match(lines, /Credit/);
  assert.ok(parseThermalReceipt(bytes, 48).rows.length > 70, 'long baskets must extend the roll instead of being clipped');
});

test('V2 receipt and label screens wire the corrected values into preview and print', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'frontend-v2/core/app.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'frontend-v2/styles/app.css'), 'utf8');
  assert.match(app, /receiptSaleNumber\(sale\)/);
  assert.match(app, /function normalizeReceiptStackLayout\(layout=\{\}\)/, 'printer settings and print renderer must share the vertical block normalizer');
  assert.ok((app.match(/normalizeReceiptStackLayout\(/g) || []).length >= 3, 'preview, save and print paths must share the vertical block normalizer');
  assert.match(app, /function renderReceiptStackBlocks\(sale,layout\)/);
  assert.match(app, /receipt-stack-meta/);
  assert.match(app, /async function resolveLabelPrinterName\(/);
  assert.match(app, /async function hydrateLabelPrintItem\(/, 'label routes must fetch the full priced item before rendering');
  assert.match(app, /async function sendLabelPrintJob\(/, 'V2 labels must use the shared V1 HTML printer bridge');
  assert.match(app, /pageSize:'custom',customPageSize:\{width:Number\(width\),height:Number\(height\)\}/, 'label jobs must use the V1 custom-paper print contract');
  assert.ok(app.includes('find(name=>/tsc.*tdp.?225|tdp.?225.*tsc/i.test(name))'), 'label printing must restore the V1 TSC TDP-225 auto-selection');
  assert.match(app, /sendLabelPrintJob\(html,state\.labelLayout\.paper===\x27a4\x27\?210:width/, 'label studio must use the shared V1 label print route and dedicated printer');
  assert.match(app, /date,\s*storeName:/, 'the real ticket payload must use the resolved transaction date and shop header');
  assert.match(app, /stock_deferred:true/, 'F6 must persist the deferred-stock flag consumed by the settlement controller');
  assert.match(app, /async function printSaleReceiptDocument[\s\S]*?bridge\.print\(html,printOptions\)/, 'new and reprinted V2 sales must use the saved Receipt Studio HTML through the fast Windows printer driver');
  assert.match(app, /sale-payment-chip/, 'split payment methods must be visible as chips in the sales status');
  assert.doesNotMatch(app, /receipt-thermal-preview|Aperçu réel de l’imprimante|ESC\/POS/, 'Receipt Studio must not expose the unwanted ESC/POS preview');
  assert.match(app, /boldItemNames:true/);
  assert.match(app, /boldItemAmounts:true/);
  assert.match(app, /date:savedSale\.date\|\|savedSale\.created_date/);
  assert.doesNotMatch(app, /sales_description:payload\.sales_description,date:new Date\(\)\.toLocaleString/);
  assert.doesNotMatch(app, /font-size:inherit!important;font-weight:inherit!important/, 'basket and total child typography must not be flattened to the parent font');
  assert.match(app, /data-receipt-height=/, 'receipt height must grow with basket and totals content');
  const receiptPrintStart = app.indexOf('async function printSaleReceiptDocument');
  const receiptPrintEnd = app.indexOf('async function printStudio', receiptPrintStart);
  assert.ok(receiptPrintStart >= 0 && receiptPrintEnd > receiptPrintStart);
  const receiptPrintBody = app.slice(receiptPrintStart, receiptPrintEnd);
  assert.ok(receiptPrintBody.includes('bridge.print(html,printOptions)') && receiptPrintBody.includes('forceHtml:true') && !receiptPrintBody.includes('printReceipt('), 'the real sale receipt must use the fast Windows HTML printer route, never raw ESC/POS');
  assert.ok(app.includes("printSaleReceiptDocument(receiptSale,{copies:2,source:'F6 Versement'"), 'F6 must print through the same dynamic ticket payload');
  assert.match(app, /salePaymentMethods\(x\)/, 'split tender methods must be visible under the sales status');
  assert.match(app, /Payé · Versement/, 'settled F6 sales must be marked as Versement in history');
  assert.match(app, /art\.style\.width=state\.labelLayout\.width\+'mm'/);
  assert.match(app, /art\.style\.height=state\.labelLayout\.height\+'mm'/);
  assert.ok(app.includes('legacyPortraitDefault?45'));
  assert.ok(app.includes('legacyPortraitDefault?35'));
  assert.ok(app.includes("date:savedSale.date||savedSale.created_date||savedSale.createdAt||savedSale.created_at||savedSale.sale_date||savedSale.transaction_date||payload.date||payload.created_date||payload.created_at||payload.sale_date||''"));
  assert.match(css, /#receipt-artboard\{overflow:visible!important\}/);
  assert.match(css, /#receipt-artboard \.receipt-items-block/);
});


test('V2 visible UI fixes are loaded by cache-busted assets and viewport-pinned sidebar', () => {
 const app=fs.readFileSync(path.join(__dirname,'..','frontend-v2/core/app.js'),'utf8');
 const html=fs.readFileSync(path.join(__dirname,'..','frontend-v2/index.html'),'utf8');
 const css=fs.readFileSync(path.join(__dirname,'..','frontend-v2/styles/app.css'),'utf8');
 const scroll=fs.readFileSync(path.join(__dirname,'..','frontend-v2/styles/scroll-recovery.css'),'utf8');
 const start=app.indexOf('function renderReceiptStudioDocument(sale,layout)');
 const end=app.indexOf('function refreshReceiptDesignerPreview()',start);
 const renderer=app.slice(start,end);
 assert.ok(renderer.includes("const css='@page"),'vertical thermal renderer must own the print stylesheet');
 assert.ok(renderer.includes('width:\'+printable+\'mm'),'80mm and 58mm rolls must reserve their actual printable widths');
 const assetBuild=html.match(/<meta name="samarinapos-build" content="SamarinaPOS v2[.]0[.]0-rebrand[.]([0-9]+)-/);
 assert.ok(assetBuild,'frontend must declare its build version');
 const assetVersion='2.0.0-rebrand.'+assetBuild[1];
 assert.ok(html.includes('styles/app.css?v='+assetVersion),'main stylesheet must use the declared cache-busting version');
 assert.ok(html.includes('styles/scroll-recovery.css?v='+assetVersion),'scroll recovery stylesheet must use the declared cache-busting version');
 assert.ok(html.includes('core/app.js?v='+assetVersion),'application module must use the declared cache-busting version');
 assert.ok(scroll.includes('.shell:not(.caisse-lock)>.rail{position:fixed!important'));
 assert.ok(scroll.includes('.shell:not(.caisse-lock)>.rail>.rail-bottom{position:absolute!important'));
 assert.ok(app.includes('topbar-quick-actions'),'Acompte and Dépenses stay in the top bar');
 assert.ok(app.includes('async function dashboardView(response)'));
 assert.ok(app.includes('sam-dash-kpis')&&app.includes('sam-quick-orders')&&app.includes('sam-growth-gauge'));
 assert.ok(app.includes('cat-brand-gauge"><svg'));
 assert.ok(app.includes('product-image-fallback')&&app.includes('onerror="this.hidden=true;this.nextElementSibling.hidden=false"'));
 assert.ok(app.includes('const identity=photoMatchKey([item?.name,item?.items_name,item?.item_name,item?.product_name,item?.model_reference'));
 assert.ok(css.includes('.sam-dashboard')&&css.includes('.sam-dash-kpis')&&css.includes('.sam-dash-grid'));

 assert.ok(css.includes('.receipt-stack-total{display:flex;justify-content:space-between'));
 assert.ok(css.includes('.receipt-stack-items{width:100%;max-width:100%'));
 assert.ok(!renderer.includes('border:1px solid #2563eb'));
 assert.ok(!renderer.includes('border:2px solid #2563eb'));
});


test('V2 sale printing loads saved Studio layout, verifies sale items, and uses computed paper height', () => {
 const app=fs.readFileSync(path.join(__dirname,'..','frontend-v2/core/app.js'),'utf8');
 const start=app.indexOf('async function printSaleReceiptDocument(sale,options={})');
 const end=app.indexOf('async function printStudio(kind)',start);
 const fn=app.slice(start,end);
 assert.match(fn,/await loadSavedReceiptLayoutForPrinting\(\)/);
 assert.ok(fn.includes('data-receipt-studio'));
 assert.match(fn,/const saleItems=rowsOf\(sale\?\.items\|\|sale\?\.itemsale\)/);
 assert.match(fn,/html\.includes\(esc\(name\)\)/);
 assert.match(fn,/fitReceipt:layout\.format!==\x27a4\x27/);
 assert.doesNotMatch(fn,/customPageSize:/);
 assert.match(fn,/fitReceipt:layout\.format!==\x27a4\x27/,'thermal receipts must use the print engine content-fit measurement');
 assert.match(app,/await loadSavedReceiptLayoutForPrinting\(\);\s*const sample=state\.receiptSample/);
});

test('Windows print-window reuse reloads the complete HTML document and waits for its assets', () => {
 const hardware=fs.readFileSync(path.join(__dirname,'..','src/hardware-manager.js'),'utf8');
 assert.match(hardware,/document\.open\(\); document\.write\([\s\S]*?document\.close\(\)/);
 assert.match(hardware,/await prepare\(true\)/);
 assert.doesNotMatch(hardware,/document\.body\.innerHTML = \\?\$\{/);
 const layout=fs.readFileSync(path.join(__dirname,'..','src/receipt-page-layout.js'),'utf8');
 assert.match(layout,/\.receipt-artboard\[data-receipt-studio="true"\]/);
 const app=fs.readFileSync(path.join(__dirname,'..','frontend-v2/core/app.js'),'utf8');
 assert.ok(app.includes('data-receipt-studio'));
 const pageLayout=fs.readFileSync(path.join(__dirname,'..','src/receipt-page-layout.js'),'utf8');
 assert.ok(pageLayout.includes('.receipt-stack-paper[data-receipt-studio="true"]'));
 assert.ok(pageLayout.includes('.rd-document,.receipt-stack-paper,.receipt-artboard{width:'));
 assert.ok(hardware.includes('data-receipt-studio\\s*='));
});

test('V2 sidebar hover expands the fixed rail and reveals navigation labels', () => {
 const scroll=fs.readFileSync(path.join(__dirname,'..','frontend-v2/styles/scroll-recovery.css'),'utf8');
 assert.match(scroll,/\.shell:not\(\.caisse-lock\):has\(>\.rail:hover\)>\.rail,.shell:not\(\.caisse-lock\)\.expanded>\.rail\{width:228px!important/);
 assert.match(scroll,/\.shell:not\(\.caisse-lock\):has\(>\.rail:hover\)>\.rail \.nav-label/);
});


test('receipt due amount uses stored credit and F6 remaining balance fields', () => {
  assert.equal(receiptAmountDue({ sales_total: 6000, payment_pending: 5000, paid_amount: 1000 }), 5000);
  assert.equal(receiptAmountDue({ sales_total: 6000, paid_amount: 4500, payment_status: 'partial' }), 1500);
  assert.equal(receiptAmountDue({ sales_total: 6000, versement_checkout: { initial_amount: 1000 }, versement_initial_amount: 1000, versement_remaining: 5000 }), 5000);
  assert.equal(receiptAmountDue({ sales_total: 6000, versement_checkout: { initial_amount: 1000 }, versement_settled: true, versement_remaining: 5000 }), 0);
  assert.equal(receiptAmountDue({ sales_total: 6000, paid_amount: 6000 }), 0);
});

test('variant builder creates a true cartesian product and keeps axis attributes', () => {
  const rows = buildVariantCombinations({ axis1: 'Taille', values1: 'S, M, L, M', axis2: 'Couleur', values2: 'Noir; Blanc' });
  assert.deepEqual(rows.map(row => row.label), ['S / Noir', 'S / Blanc', 'M / Noir', 'M / Blanc', 'L / Noir', 'L / Blanc']);
  assert.deepEqual(rows[0].attributes, { Taille: 'S', Couleur: 'Noir' });
  assert.equal(buildVariantCombinations({ axis1: 'Pointure', values1: '38,39' }).length, 2);
  assert.deepEqual(buildVariantCombinations({ axis1: 'Taille', values1: 'S\nM' }).map(row => row.value1), ['S', 'M']);
  assert.throws(() => buildVariantCombinations({ axis1: 'Taille', values1: 'S', axis2: 'Couleur' }), /valeurs de l’axe 2/);
  assert.throws(() => buildVariantCombinations({ axis1: 'Taille', values1: Array.from({ length: 8 }, (_, i) => String(i)), axis2: 'Couleur', values2: Array.from({ length: 7 }, (_, i) => String(i)) }), /50 combinaisons/);
});


test('2026 Receipt Studio renders French vertical blocks with independent typography and dynamic payment rules', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'frontend-v2/core/app.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'frontend-v2/styles/app.css'), 'utf8');
  assert.match(app, /function defaultReceiptStackBlocks\(\)/);
  assert.match(app, /function renderReceiptStackBlocks\(sale,layout\)/);
  assert.match(app, /receipt-stack-items/);
  assert.match(app, /receipt-stack-total/);
  assert.match(app, /receiptAmountDue\(sale\)/);
  assert.match(app, /hideZeroDiscount/);
  assert.match(app, /hideZeroCredit/);
  assert.match(app, /showSavings/);
  assert.match(app, /giftMode/);
  assert.match(app, /logoWidth:340/);
  assert.match(app, /logoMaxHeight:140/);
  assert.match(app, /barcodeWidth:180/);
  assert.match(app, /barcodeHeight:28/);
  assert.match(app, /barcodeModuleWidth/);
  assert.match(app, /estimateReceiptStackHeight\(sale,layout\)/);
  assert.ok(app.includes("@page{size:'+width+'mm auto;margin:0}"));
  assert.ok(app.includes('data-receipt-stack-prop="barcodeWidth"'));
  assert.ok(app.includes('data-receipt-stack-prop="barcodeHeight"'));
  assert.match(app, /logoMaxHeight/);
  assert.match(app, /threshold/);
  assert.match(css, /\.receipt-stack-paper/);
  assert.match(css, /\.receipt-stack-items/);
  assert.match(css, /\.receipt-stack-total b\{text-align:right\}/);
  assert.doesNotMatch(app, /Balance due/);
});

test('V2 New Article displays and persists generated cartesian variant combinations', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'frontend-v2/core/app.js'), 'utf8');
  assert.match(app, /variant-combination-summary/);
  assert.match(app, /buildVariantCombinations/);
  assert.match(app, /variant_attributes:attributes/);
  assert.match(app, /variant_options:/);
  assert.match(app, /async function renderColorSizeMatrix/);
  assert.match(app, /matrixWrite\(form,data\)/);
  assert.match(app, /data-action="matrix-ai-review"/);
  assert.doesNotMatch(app, /generateVariantRows/);
  assert.match(app, /Les codes-barres des variantes doivent être uniques/);
});

test('Receipt Studio uses vertical flow and continuous 58mm / 80mm print paper', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'frontend-v2/core/app.js'), 'utf8');
  const rendererStart = app.indexOf('function renderReceiptStudioDocument(sale,layout)');
  const rendererEnd = app.indexOf('async function loadSavedReceiptLayoutForPrinting()', rendererStart);
  const renderer = app.slice(rendererStart, rendererEnd);
  assert.ok(renderer.includes("@page{size:'+width+'mm auto;margin:0}"));
  assert.ok(renderer.includes('display:flex;flex-direction:column'));
  assert.ok(renderer.includes('data-receipt-studio='));
  assert.ok(app.includes('function renderReceiptStackBlocks(sale,layout)'));
  assert.ok(app.includes('data-receipt-stack-move'));
  assert.ok(app.includes('data-receipt-stack-toggle'));
  assert.ok(!renderer.includes('position:absolute'));
});

test('Receipt Studio visible labels and payment methods are French', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'frontend-v2/core/app.js'), 'utf8');
  const rendererStart = app.indexOf('function receiptDesignerElement(e)');
  const rendererEnd = app.indexOf('function zrSettings(', rendererStart);
  const renderer = app.slice(rendererStart, rendererEnd);
  assert.ok(renderer.includes('<th>Article</th>'));
  assert.ok(renderer.includes('<th class="rd-number">Qté</th>'));
  assert.ok(renderer.includes('<th class="rd-number">Montant</th>'));
  assert.ok(renderer.includes('Sous-total'));
  assert.ok(renderer.includes('Remise supplémentaire'));
  assert.ok(app.includes("cash:'Espèces'"));
  assert.doesNotMatch(renderer, /Ticket number|Item name|Subtotal|Extra discount|Balance due/);
});


test('V2 item forms retain manual uploads and Catalogue exposes offline bulk photo matching and smart badges', () => {
 const app=fs.readFileSync(path.join(__dirname,'..','frontend-v2/core/app.js'),'utf8');
 const css=fs.readFileSync(path.join(__dirname,'..','frontend-v2/styles/app.css'),'utf8');
 const routes=fs.readFileSync(path.join(__dirname,'..','api/src/routes/items.routes.js'),'utf8');
 const controller=fs.readFileSync(path.join(__dirname,'..','api/src/controllers/items.controller.js'),'utf8');
 const storage=fs.readFileSync(path.join(__dirname,'..','api/src/services/item.service.js'),'utf8');
 assert.ok(app.includes('id="new-item-photo"')&&app.includes('id="edit-item-photo"'),'manual local image upload remains available');
 assert.ok(app.includes('id="bulk-photo-folder"')&&app.includes('data-action="bulk-photo-picker"')&&app.includes('items/bulk-assign-photos'),'Catalogue exposes the folder matcher and bulk save endpoint');
 assert.ok(app.includes('smartItemBadge')&&app.includes('data-bulk-photo-item'),'smart thumbnail fallbacks and manual unmatched-file assignment are wired');
 assert.ok(app.includes('form.dataset.autoImage'));
 assert.ok(css.includes('.smart-product-badge')&&css.includes('.bulk-photo-review'));
 assert.ok(!app.includes('data-auto-photo-search')&&!app.includes('data-auto-photo-refine'),'remote image search controls are removed');
 assert.ok(routes.includes("router.post('/bulk-assign-photos'"));
 assert.ok(!routes.includes("router.post('/search-images'")&&!routes.includes("router.post('/fetch-remote-image'"));
 assert.ok(controller.includes('async bulkAssignPhotos')&&!controller.includes('async searchImages')&&!controller.includes('async fetchRemoteImage'));
 assert.ok(!controller.includes('item-image-finder'));
 assert.ok(storage.includes("path.join(uploadBaseDir, 'item_images')"));
});

test('V2 Receipt Studio persists logo assets and trims transparent PNG whitespace before thermal render', async () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'frontend-v2', 'core', 'app.js'), 'utf8');
  const routes = fs.readFileSync(path.join(__dirname, '..', 'api', 'src', 'routes', 'posnic-next.routes.js'), 'utf8');
  assert.match(app, /put\('posnic-next\/settings\/receipt-template',state\.receiptLayout\)/);
  assert.match(app, /trimReceiptLogoDataUrl/);
  assert.match(app, /logoDataUrl:chosen\?\.logoDataUrl\|\|chosen\?\.logoUrl/);
  assert.match(app, /spacingTop/);
  assert.match(app, /spacingBottom/);
  assert.match(routes, /router\.put\('\/settings\/receipt-template'/);
  assert.match(routes, /router\.get\('\/settings\/receipt-template'/);
});

test('V2 cashier selector resolves accent-folded matrix cells and adds exact SKU price and barcode', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'frontend-v2', 'core', 'app.js'), 'utf8');
  assert.match(app, /function normalizeVariantKey\(value\).*normalize\('NFD'\)/);
  assert.match(app, /_matrixColorRows/);
  assert.match(app, /_matrixSizes/);
  assert.match(app, /selling_price:price,sell_price:price/);
  assert.match(app, /barcode_id:barcode/);
  assert.match(app, /variantId:id/);
  assert.doesNotMatch(app, /Aucune taille configurée pour cette couleur/);
});


test('receipt blocks expose persistent independent left and right print padding', () => {
  const app = fs.readFileSync(path.join(__dirname, '../frontend-v2/core/app.js'), 'utf8');
  assert.match(app, /data-receipt-stack-prop="paddingLeft"/);
  assert.match(app, /data-receipt-stack-prop="paddingRight"/);
  assert.match(app, /padding-left:'\+block\.paddingLeft\+'px!important;padding-right:'\+block\.paddingRight\+'px!important/);
  assert.match(app, /paddingLeft:Math\.max\(0,Math\.min\(80/);
  assert.match(app, /paddingRight:Math\.max\(0,Math\.min\(80/);
});

test('receipt logo no longer reserves a fixed oversized print or preview frame', () => {
  const app = fs.readFileSync(path.join(__dirname, '../frontend-v2/core/app.js'), 'utf8');
  assert.doesNotMatch(app, /\.receipt-stack-image\{height:180px!important;min-height:180px!important;max-height:180px!important/);
  assert.doesNotMatch(app, /\.receipt-stack-image\{[^}]*height:220px!important;min-height:220px!important;max-height:220px!important/);
  assert.match(app, /logoMaxHeight:Math\.max\(40,Math\.min\(160,Number\(b\.logoMaxHeight\)\|\|80\)\)/);
});

test('label print locks the physical page and uses clamped editor coordinates', () => {
  const app = fs.readFileSync(path.join(__dirname, '../frontend-v2/core/app.js'), 'utf8');
  assert.match(app, /coord=\(value,fallback\)=>Number\.isFinite\(Number\(value\)\)/);
  assert.match(app, /position:absolute;box-sizing:border-box;left:'\+coord\(e\.x,0\)\+'%/);
  assert.match(app, /width:'\+width\+'mm!important;height:'\+height\+'mm!important/);
  assert.match(app, /\.designer-object\{position:absolute!important;display:flex!important/);
});


test('receipt print page centers printable head width on physical roll and preserves block alignment controls', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'frontend-v2/core/app.js'), 'utf8');
  const layout = fs.readFileSync(path.join(__dirname, '..', 'src/receipt-page-layout.js'), 'utf8');
  assert.match(layout, /physicalWidth = \{ '58': 58, '80': 80, '112': 112 \}/);
  assert.match(layout, /width:' \+ physicalWidth \+ 'mm!important/);
  assert.match(layout, /margin-left:auto!important;margin-right:auto!important/);
  assert.match(app, /data-receipt-stack-prop="paddingLeft"/);
  assert.match(app, /data-receipt-stack-prop="paddingRight"/);
  assert.match(app, /Math\.min\(80,Number\(b\.paddingLeft\)/);
  assert.match(app, /logoWidth:Math\.max\(60,Math\.min\(320/);
  assert.match(app, /logoMaxHeight:Math\.max\(40,Math\.min\(160/);
  assert.match(app, /transform-origin:top left/);
  assert.match(app, /align-items:'\+\(e\.align==='left'\?'flex-start':e\.align==='right'\?'flex-end':'center'\)/);
});

test('F1/F2 ticket edits settle only the signed difference and print the dated adjustment', () => {
  const app = fs.readFileSync(path.join(__dirname, '../frontend-v2/core/app.js'), 'utf8');
  const service = fs.readFileSync(path.join(__dirname, '../api/src/services/sale.service.js'), 'utf8');
  const controller = fs.readFileSync(path.join(__dirname, '../api/src/controllers/sales.controller.js'), 'utf8');
  const accountingEngine = fs.readFileSync(path.join(__dirname, '../api/src/services/accounting-engine.js'), 'utf8');
  assert.match(app, /difference=Math\.round\(\(sum-oldTotal\)\*100\)\/100/);
  assert.match(app, /oldStatus==='paid'[?]oldTotal/);
  assert.match(app, /apply-sale-edit-adjustment/);
  assert.match(app, /edit_adjustment_method:/);
  assert.match(app, /Remboursement effectif/);
  assert.match(app, /MODIFICATION DU TICKET/);
  assert.match(service, /Never synthesize a Credit tender on an edit/);
  assert.doesNotMatch(service, /This walk-in ticket cannot be changed into a credit sale/);
  assert.match(service, /last_edit_adjustment:/);
  assert.ok(service.includes("const editRecordedAt = id !== '' ? new Date() : mongo_date;"));
  assert.match(service, /payment_amount: editAdjustmentPaymentAmount/);
  assert.match(service, /receivable_adjustment: editReceivableAdjustment/);
  assert.match(accountingEngine, /row\.receivable_adjustment \?\? row\.amount/);
  assert.doesNotMatch(service, /recordedPreviousTotal - legacyReturnedTotal/);
  assert.match(service, /Compare the current net ticket total with the new net ticket total/);
  assert.ok(service.includes("payment_mode: editAdjustmentPaymentAmount === 0 ? 'Credit' : editAdjustmentMethod"));
  assert.match(controller, /is_edit_adjustment: true/);
  assert.match(controller, /editRefundRows\.reduce/);
});

test('history status uses the current saved balance instead of stale pre-edit status', () => {
  const app = fs.readFileSync(path.join(__dirname, '../frontend-v2/core/app.js'), 'utf8');
  assert.match(app, /const hasPending=x\.payment_pending!==undefined&&x\.payment_pending!==null/);
  assert.match(app, /const due=hasPending\?Math\.max\(0,Number\(x\.payment_pending\)\|\|0\)/);
  assert.doesNotMatch(app, /if\(String\(x\.unpaid\)\.toLowerCase\(\)==='true'\|\|String\(x\.payment_status\|\|' '\)\.toLowerCase\(\)==='unpaid'\)due=Math\.max\(due,total\)/);
});

test('receipt left and right spacing controls live in block properties and refresh preview while editing', () => {
  const app = fs.readFileSync(path.join(__dirname, '../frontend-v2/core/app.js'), 'utf8');
  assert.doesNotMatch(app, /receipt-stack-inline-gap/);
  assert.match(app, /<h3>Propriétés du bloc<\/h3>/);
  assert.match(app, /data-receipt-stack-prop="paddingLeft" data-id="'\+esc\(selected\.id\)/);
  assert.match(app, /data-receipt-stack-prop="paddingRight" data-id="'\+esc\(selected\.id\)/);
  assert.match(app, /root\.addEventListener\('input',event=>\{applyReceiptStackProperty\(event\);\}/);
  assert.match(app, /const applyReceiptStackProperty=\(event\)=>/);
  assert.match(app, /refreshReceiptStackPreview\(\);/);
  assert.match(app, /root\.addEventListener\('change',event=>\{applyReceiptStackProperty\(event\);\}/);
  assert.match(app, /padding-left:'\+block\.paddingLeft\+'px!important;padding-right:'\+block\.paddingRight\+'px!important/);
});

test('legacy sale edit COGS can be reconstructed from line buying prices and quantities', () => {
  const service = fs.readFileSync(path.join(__dirname, '../api/src/services/sale.service.js'), 'utf8');
  assert.match(service, /const calculateLinesCost = \(lines\) =>/);
  assert.match(service, /line\?\.company_price_total \?\? line\?\.item_company_price_total/);
  assert.match(service, /Number\(unitRaw\) \* qty/);
  assert.match(service, /cost_data_complete: costAdjustment !== null/);
});

test('new and edit item purchase cost auto-fills company price from EUR price times exchange rate plus DZD charges', () => {
  const app = fs.readFileSync(path.join(__dirname, '../frontend-v2/core/app.js'), 'utf8');
  assert.match(app, /costForm\.elements\.purchase_price_eur/);
  assert.match(app, /eur\*rate\+extra/);
  assert.match(app, /field\.value=cost\.toFixed\(2\)/);
  assert.match(app, /costForm\.querySelector\('#purchase-cost-preview,#item-cost-preview'\)/);
  assert.match(app, /root\.addEventListener\('input',e=>\{const costForm=e\.target\.closest\('#new-item-form,#item-form'\)/);
});
