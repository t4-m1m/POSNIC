const { ipcMain: rawIpcMain, app, dialog, BrowserWindow } = require('electron');
/*
 * Every handler below is registered through the guard, which refuses a message
 * from any frame that is not one of this application's own pages. See
 * ipc-guard.js for what counts as one.
 */
const ipcMain = require('./ipc-guard').guard(rawIpcMain);
const os = require('os');
const fs = require('fs');
const path = require('path');
const { EssaeWeightReader, ESSAE_DEFAULTS } = require('./essae-weight-reader');

/*
 * The branches this till serves.
 *
 * Module scope rather than inside setupHardwareIPC, because two callers need
 * it now: the Hardware Manager screen offering a list, and the bill poller
 * working out which shop to ask about. Two copies of a Mongo connection and a
 * credentials-file lookup is two places to fix the day either changes.
 */
async function readLocalBranches() {
  let client = null;
  try {
    const { MongoClient } = require('mongodb');
    let uri = `mongodb://127.0.0.1:${process.env.POSNIC_MONGO_PORT || 47017}`;
    const credFile = path.join(app.getPath('userData'), '.mongodb-credentials.json');
    if (fs.existsSync(credFile)) {
      try {
        const creds = JSON.parse(fs.readFileSync(credFile, 'utf8'));
        if (creds.uri) uri = creds.uri;
      } catch (e) { /* fall through to the default */ }
    }
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 3000 });
    await client.connect();
    /* module_captain_enable rides along because the handset reachability check
       needs it and has no database of its own. It is a settings field on the
       branch document, and the branch document is already open. */
    const rows = await client.db('PosnicPro').collection('branches')
      .find({}, { projection: { branch_name: 1, module_captain_enable: 1 } }).toArray();
    return rows.map((b) => ({
      id: String(b._id),
      name: b.branch_name || String(b._id),
      module_captain_enable: b.module_captain_enable,
    }));
  } catch (e) {
    /* A shop with no database yet is a normal state during setup, not a
       fault. The screen still works; it just cannot offer a list. */
    return [];
  } finally {
    if (client) { try { await client.close(); } catch (e) { /* ignore */ } }
  }
}


// Network scale settings live beside the other app data so a shop keeps its
// configuration across updates.
let _essaeReader = null;
function essaeConfigPath() {
  return path.join(app.getPath('userData'), 'essae-scale.json');
}
function loadEssaeConfig() {
  try { return { ...ESSAE_DEFAULTS, ...JSON.parse(fs.readFileSync(essaeConfigPath(), 'utf8')) }; }
  catch { return { ...ESSAE_DEFAULTS }; }
}
function saveEssaeConfig(config) {
  try { fs.writeFileSync(essaeConfigPath(), JSON.stringify(config, null, 2)); }
  catch (err) { console.warn('[EssaeScale] could not save config:', err.message); }
}
function getEssaeReader() {
  if (!_essaeReader) _essaeReader = new EssaeWeightReader(loadEssaeConfig());
  return _essaeReader;
}

const RECEIPT_SETTINGS_DEFAULTS = Object.freeze({
  printerName: '',
  paperWidth: '80mm',
  designerLayout: null,
  storeName: '',
  storeAddress: '',
  storePhone: '',
  storeEmail: '',
  receiptTitle: 'SALE RECEIPT',
  footer: 'Thank you, please visit again',
  showCashier: true,
  showCustomer: true,
  showBranch: false,
  openDrawer: false,
  design: { logoText: '', alignment: 'left', titleAlignment: 'center', titleSize: 'large', titleBold: true, totalSize: 'large', totalBold: true, separator: '-', showTitle: true, showAddress: true, showPhone: true, showEmail: false, showTicket: true, showDate: true, showCashier: true, showCustomer: true, showBranch: false, itemsHeader: true, showVariant: true, showUnitPrice: true, showSubtotal: true, showTaxes: true, showDiscount: true, showRoundOff: false, showTotalQty: false, showPayments: true, showChange: true, showBarcode: true, showBarcodeText: true, barcodeWidth: 2, barcodeHeight: 55, showNote: true, note: 'Please keep this receipt for your records.', headerRule: true, totalRule: true, currencyFirst: true },
});
function receiptSettingsPath() {
  return path.join(app.getPath('userData'), 'receipt-printer-settings.json');
}
function loadReceiptSettings() {
  try {
    const saved = JSON.parse(fs.readFileSync(receiptSettingsPath(), 'utf8'));
    return { ...RECEIPT_SETTINGS_DEFAULTS, ...(saved && typeof saved === 'object' ? saved : {}) };
  } catch (_) {
    return { ...RECEIPT_SETTINGS_DEFAULTS };
  }
}
function saveReceiptSettings(settings) {
  const allowed = { ...RECEIPT_SETTINGS_DEFAULTS };
  Object.keys(allowed).forEach((key) => {
    if (settings && settings[key] !== undefined) allowed[key] = settings[key];
  });
  allowed.paperWidth = ['58mm', '80mm', '112mm'].includes(String(allowed.paperWidth)) ? String(allowed.paperWidth) : '80mm';
  allowed.printerName = String(allowed.printerName || '').slice(0, 300);
  ['storeName', 'storeAddress', 'storePhone', 'storeEmail', 'receiptTitle', 'footer'].forEach((key) => {
    allowed[key] = String(allowed[key] || '').slice(0, 500);
  });
  ['showCashier', 'showCustomer', 'showBranch', 'openDrawer'].forEach((key) => { allowed[key] = !!allowed[key]; });
  const defaults = RECEIPT_SETTINGS_DEFAULTS.design;
  const supplied = settings && settings.design && typeof settings.design === 'object' ? settings.design : {};
  allowed.design = { ...defaults, ...supplied };
  if (settings && settings.designerLayout !== undefined) {
    if (settings.designerLayout === null) allowed.designerLayout = null;
    else {
      if (!settings.designerLayout || typeof settings.designerLayout !== 'object' || Array.isArray(settings.designerLayout)) throw new Error('Invalid receipt designer layout.');
      const serializedLayout = JSON.stringify(settings.designerLayout);
      if (serializedLayout.length > 1800000) throw new Error('Receipt designer layout is too large.');
      allowed.designerLayout = JSON.parse(serializedLayout);
    }
  }
  ['logoText', 'note'].forEach((key) => { allowed.design[key] = String(allowed.design[key] || '').slice(0, 500); });
  ['alignment', 'titleAlignment'].forEach((key) => { if (!['left', 'center', 'right'].includes(allowed.design[key])) allowed.design[key] = defaults[key]; });
  ['titleSize', 'totalSize'].forEach((key) => { if (!['normal', 'large', 'extra'].includes(allowed.design[key])) allowed.design[key] = defaults[key]; });
  if (!['-', '=', '*', '.'].includes(allowed.design.separator)) allowed.design.separator = '-';
  ['barcodeWidth', 'barcodeHeight'].forEach((key) => { allowed.design[key] = Math.max(key === 'barcodeWidth' ? 2 : 40, Math.min(key === 'barcodeWidth' ? 4 : 120, Number(allowed.design[key]) || defaults[key])); });
  Object.keys(defaults).forEach((key) => { if (typeof defaults[key] === 'boolean') allowed.design[key] = !!allowed.design[key]; });
  fs.writeFileSync(receiptSettingsPath(), JSON.stringify(allowed, null, 2), 'utf8');
  return allowed;
}

function getLocalIP() {
  const ifaces = os.networkInterfaces();
  const candidates = [];

  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name] || []) {
      if (iface.family !== 'IPv4' || iface.internal) continue;
      candidates.push({ name, address: iface.address });
    }
  }

  if (!candidates.length) {
    return '127.0.0.1';
  }

  // Score IPs so we prefer real LAN addresses over host-only / link-local
  function score(ip) {
    if (ip.startsWith('10.')) return 100; // common Wi-Fi/LAN (10.x.x.x)
    if (ip.startsWith('192.168.56.')) return 10; // VirtualBox host-only (de-prioritize)
    if (ip.startsWith('192.168.')) return 90; // other 192.168.x.x

    const parts = ip.split('.');
    if (parts[0] === '172') {
      const second = parseInt(parts[1], 10);
      if (second >= 16 && second <= 31) return 80; // 172.16.0.0/12 private range
    }

    if (ip.startsWith('169.254.')) return 1; // link-local, avoid if possible

    return 50; // anything else
  }

  candidates.sort((a, b) => score(b.address) - score(a.address));
  return candidates[0].address || '127.0.0.1';
}

let _ipcSetupDone = false;

// Hardware Manager IPC Handlers
function setupHardwareIPC(hardwareManager, kotManager, billManager) {
  if (_ipcSetupDone) {
    console.log('Hardware IPC handlers already registered, skipping duplicate call');
    return;
  }
  _ipcSetupDone = true;
  
  // Serial Port Handlers
  ipcMain.handle('hardware:scan-ports', async (event, enableSimulation = false) => {
    return await hardwareManager.scanSerialPorts(enableSimulation);
  });

  ipcMain.handle('hardware:connect-port', async (event, portPath, isMock = false) => {
    return await hardwareManager.connectPort(portPath, isMock);
  });

  ipcMain.handle('hardware:disconnect-port', async () => {
    return await hardwareManager.disconnectPort();
  });

  ipcMain.handle('hardware:get-status', () => {
    return hardwareManager.getConnectionStatus();
  });

  ipcMain.handle('hardware:broadcast-weight', () => {
    hardwareManager.broadcastLastWeight();
    return { success: true };
  });

  // Essae network scale (TCP/IP). Settings persist so a shop configures its
  // scale once; defaults match the device's factory address.
  ipcMain.handle('essae:connect', async (event, options = {}) => {
    try {
      const reader = getEssaeReader();
      if (options && Object.keys(options).length) {
        reader.configure(options);
      }
      reader.start();
      // Recorded so the scale comes back on its own after a restart. Saved
      // whether or not options came with this call: connecting with the
      // address already stored is still a shop saying "use this scale".
      saveEssaeConfig({ ...reader.getConfig(), enabled: true });
      return { success: true, status: reader.status() };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('essae:disconnect', () => {
    if (_essaeReader) _essaeReader.stop();
    // Stays off across restarts, or auto-start would undo the disconnect the
    // next time the app opened.
    saveEssaeConfig({ ...loadEssaeConfig(), enabled: false });
    return { success: true };
  });

  ipcMain.handle('essae:status', () => getEssaeReader().status());

  ipcMain.handle('essae:save-config', (event, options = {}) => {
    const config = getEssaeReader().configure(options);
    saveEssaeConfig(config);
    return { success: true, config };
  });

  // Printer Handlers
  ipcMain.handle('printer:recovery-status', async () => {
    const environment = await require('./printer-environment').status();
    const queue = hardwareManager.getWindowsPrintQueue();
    let systemSettings;
    if (queue) {
      try { systemSettings = await queue.transport.systemSettings(); }
      catch (_) { systemSettings = { guidance: ['Windows power settings could not be checked. Review Sleep, Hibernate and USB selective suspend manually in Power Options.'] }; }
    }
    return queue ? { supported: true, environment, systemSettings, helper: require('./raw-print-service').status(), bindings: queue.bindings,
      health: [...queue.health.values()].map(item => item.value), keepAlive: queue.keepAlive, jobs: queue.list() } : { supported: false, environment };
  });
  ipcMain.handle('printer:recover-unsubmitted', async (_event, id) => {
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) return { success: false, error: 'Invalid recovery job' };
    const queue = hardwareManager.getWindowsPrintQueue();
    if (!queue) return { success: false, error: 'Windows only' };
    try { return await queue.recoverUnsubmitted(id); }
    catch (error) { return { success: false, error: error.message }; }
  });
  ipcMain.handle('printer:recovery-configure', async (_event, printer, binding) => {
    const queue = hardwareManager.getWindowsPrintQueue();
    if (!queue) return { success: false, error: 'Windows only' };
    if (!(await hardwareManager.listPrinters({ fresh: true })).some(item => item.name === printer)) return { success: false, error: 'Printer queue not found' };
    try {
      queue.configure(printer, binding || {});
      return { success: true };
    } catch (error) { return { success: false, error: error.message }; }
  });
  /* Hardware Manager's chooser, and anything else asking a person to pick:
     always the real list, never a remembered one. */
  ipcMain.handle('printer:list', async () => {
    return await hardwareManager.listPrinters({ fresh: true });
  });

  ipcMain.handle('printer:get-default', async () => {
    return await hardwareManager.getDefaultPrinter();
  });

  /* The paper catalogue, so the screen offers exactly what the print layer
     can honour. Sent over IPC rather than copied into the HTML, because two
     lists drift and the one that drifts is the one nobody tests. */
  ipcMain.handle('printer:get-paper-sizes', () => {
    const { PAPER_SIZES, DEFAULT_PAGE_SIZE, MAX_COPIES } = require('./printer-targets');
    return {
      sizes: Object.entries(PAPER_SIZES).map(([key, v]) => ({ key, label: v.label, roll: v.roll })),
      defaultSize: DEFAULT_PAGE_SIZE,
      maxCopies: MAX_COPIES,
    };
  });

  ipcMain.handle('printer:get-config', async () => {
    const defaultPrinter = await hardwareManager.getDefaultPrinter();
    const paperSize = preferences['paper_size'] || '3inch';
    return {
      printerName: defaultPrinter ? defaultPrinter.name : '',
      paperSize: paperSize
    };
  });

  /*
   * Print a receipt as ESC/POS rather than as a page.
   *
   * The browser keeps printing HTML, because its print dialog scales the page
   * to fit and that has worked for years. A silent print has no dialog and no
   * scaling, so the desktop app builds the receipt as characters and control
   * codes instead - the printer's own language, where a line either fits in 48
   * columns or it does not, and that is decidable before anything reaches the
   * paper.
   */
  ipcMain.handle('printer:receipt-settings-get', async () => {
    const savedPrefs = _loadPrefs();
    const storedPrinter = String(savedPrefs.receipt_printer || savedPrefs.defaultPrinter || '').trim();
    const settings = loadReceiptSettings();
    if (!settings.printerName && storedPrinter) settings.printerName = storedPrinter;
    const defaultPrinter = await hardwareManager.getDefaultPrinter();
    return { success: true, settings, printers: await hardwareManager.listPrinters({ fresh: true }), defaultPrinter: defaultPrinter ? defaultPrinter.name : '' };
  });
  ipcMain.handle('printer:receipt-settings-save', (_event, settings = {}) => {
    try { return { success: true, settings: saveReceiptSettings(settings) }; }
    catch (error) { return { success: false, error: error.message }; }
  });
  ipcMain.handle('printer:receipt-test', async (_event, settings = {}) => {
    try {
      const config = saveReceiptSettings(settings);
      const { render } = require('./tysoo-prp300-receipt');
      const { normalizeTargets, columnsFor } = require('./printer-targets');
      const sale = {
        storeName: config.storeName || 'YOUR STORE',
        storeAddress: config.storeAddress,
        storePhone: config.storePhone,
        storeEmail: config.storeEmail,
        title: config.receiptTitle || 'SAMPLE RECEIPT',
        billNo: 'TEST-0001',
        date: new Date().toLocaleString(),
        cashier: config.showCashier ? 'Sample cashier' : '',
        customer: config.showCustomer ? ['Sample customer'] : [],
        branch: config.showBranch ? 'Sample branch' : '',
        items: [{ name: 'Sample item', qty: 2, rate: 150, amount: 300 }],
        totalQty: 2, subTotal: 300, total: 300, currency: 'DA',
        payments: [{ label: 'Cash', amount: 300 }], change: 0,
        footer: config.footer || '',
        design: config.design,
      };
      const targets = normalizeTargets({ printerName: config.printerName, paperSize: config.paperWidth }, config.paperWidth);
      const results = [];
      for (const target of targets) {
        const columns = columnsFor(target.pageSize);
        const paperWidth = columns <= 32 ? '58' : columns === 69 ? '112' : '80';
        const bytes = render(sale, { paperWidth, cut: true, openDrawer: false });
        const copies = Math.max(1, Math.min(20, parseInt(target.copies, 10) || 1));
        for (let copy = 0; copy < copies; copy++) {
          const result = await hardwareManager.sendRawToPrinter(target.name, bytes, 'POSNIC Receipt Test', { jobId: 'receipt-test:' + Date.now() + ':' + results.length });
          results.push({ printer: target.name || '(default)', ...result });
          if (!result.success) return { success: false, error: result.error || result.status || 'Printer test failed', jobs: results };
        }
      }
      return { success: results.length > 0 && results.every((item) => item.success), jobs: results, message: 'Sample receipt sent.' };
    } catch (error) { return { success: false, error: error.message }; }
  });

  // Render the same bytes for the tender preview without contacting a printer,
  // opening the drawer, or recording a print job.
  // Preview the dedicated ASCII ESC/POS renderer without sending a job.
  ipcMain.handle('printer:preview-receipt', async (_event, sale, options = {}) => {
    const { render, WIDTHS } = require('./tysoo-prp300-receipt');
    const { parse } = require('./escpos-preview');
    const config = loadReceiptSettings();
    const paperKey = String(options.paperWidth || config.paperWidth || '80mm').replace(/mm$/i, '');
    const paperWidth = ['58', '80', '112'].includes(paperKey) ? paperKey : '80';
    const mergedSale = { ...sale,
      storeName: config.storeName || sale.storeName || '',
      storeAddress: config.storeAddress || sale.storeAddress || '',
      storePhone: config.storePhone || sale.storePhone || '',
      storeEmail: config.storeEmail || sale.storeEmail || '',
      title: config.receiptTitle || sale.title || 'SALE RECEIPT',
      footer: config.footer || sale.footer || '',
      design: { ...(sale.design || {}), ...(config.design || {}) },
      cashier: config.showCashier !== false ? (sale.cashier || '') : '',
      customer: config.showCustomer !== false ? (sale.customer || []) : [],
      branch: config.showBranch ? (sale.branch || '') : '' };
    return parse(render(mergedSale || {}, { paperWidth, cut: false }), WIDTHS[paperWidth]);
  });

  ipcMain.handle('printer:print-receipt', async (_event, sale, options = {}) => {
    const startedAt = Date.now();
    const receiptLog = require('./receipt-log');
    const saleId = (sale && (sale.billNo || sale.sales_id || sale.invoice_number)) || '';
    const title = (sale && sale.title) || options.docName || 'Receipt';
    const source = options.source || 'Till';
    try {
      const { render } = require('./tysoo-prp300-receipt');
      const config = loadReceiptSettings();
      const receiptSale = { ...sale,
        storeName: config.storeName || sale.storeName || '',
        storeAddress: config.storeAddress || sale.storeAddress || '',
        storePhone: config.storePhone || sale.storePhone || '',
        storeEmail: config.storeEmail || sale.storeEmail || '',
        title: options.kind === 'versement'
          ? (sale.title || 'VERSEMENT')
          : (config.receiptTitle || sale.title || ' '),
        footer: config.footer || sale.footer || '',
        design: { ...(sale.design || {}), ...(config.design || {}) },
        cashier: config.showCashier !== false ? (sale.cashier || '') : '',
        customer: options.kind === 'versement' || config.showCustomer !== false
          ? (sale.customer || [])
          : [],
        branch: config.showBranch ? (sale.branch || '') : '' };
      const { normalizeTargets, columnsFor } = require('./printer-targets');
      // PRP-300 is an 80mm printer. Keep that as the default while still
      // respecting an explicitly configured printer/paper target.
      // Receipt ESC/POS bytes must only go to the installed Tysoo / PRP-300
      // queue. Never let an empty or stale saved name fall through to Windows'
      // default printer (which may be OneNote or an unrelated office device).
      const installed = await hardwareManager.listPrinters({ fresh: true });
      const requestedReceiptPrinter = String(config.printerName || options.printerName || '').trim();
      const exactRequested = requestedReceiptPrinter
        ? installed.find((printer) => String(printer.name || '').toLowerCase() === requestedReceiptPrinter.toLowerCase()
          || String(printer.displayName || '').toLowerCase() === requestedReceiptPrinter.toLowerCase())
        : null;
      const tysooPrinter = exactRequested && /tysoo|tysso|prp.?300/i.test(String(exactRequested.name || ''))
        ? exactRequested
        : installed.find((printer) => /(?:tysoo|tysso).*prp.?300|prp.?300.*(?:tysoo|tysso)/i.test(String(printer.name || '')))
          || installed.find((printer) => /prp.?300/i.test(String(printer.name || '')));
      if (!tysooPrinter) {
        const available = installed.map((printer) => printer.name || printer.displayName).filter(Boolean).join(', ');
        throw new Error('Imprimante thermique Tysoo PRP-300 introuvable. Vérifiez que son pilote Windows est installé et que son nom apparaît dans les imprimantes. Imprimantes détectées : ' + (available || 'aucune'));
      }
      const targetConfig = {
        printerName: tysooPrinter.name,
        paperSize: options.paperWidth || config.paperWidth || '80mm'
      };
      const targets = normalizeTargets(targetConfig, options.paperWidth || config.paperWidth || '80mm');
      const results = [];
      const requestId = options.jobId || 'receipt:' + require('crypto').createHash('sha256')
        .update(JSON.stringify({ sale: sale || {}, at: Date.now() })).digest('hex');
      for (let targetIndex = 0; targetIndex < targets.length; targetIndex++) {
        const target = targets[targetIndex];
        const columns = columnsFor(target.pageSize);
        const paperWidth = columns <= 32 ? '58' : columns === 69 ? '112' : '80';
        const bytes = render(receiptSale || {}, {
          paperWidth,
          cut: options.cut !== false,
          openDrawer: !!(options.openDrawer !== undefined ? options.openDrawer : config.openDrawer) && results.length === 0
        });
        const requestedCopies = Number.parseInt(options.copies, 10);
        const copies = Number.isFinite(requestedCopies) && requestedCopies > 0
          ? Math.max(1, Math.min(20, requestedCopies))
          : Math.max(1, Math.min(20, parseInt(target.copies, 10) || 1));
        for (let copy = 0; copy < copies; copy++) {
          const label = (options.docName || 'POSNIC Receipt') +
            (copies > 1 ? ' (' + (copy + 1) + '/' + copies + ')' : '');
          // One serial job at a time prevents raw bytes from interleaving.
          const result = await hardwareManager.sendRawToPrinter(
            target.name, bytes, label,
            { jobId: requestId + ':' + targetIndex + ':' + copy }
          );
          results.push({ printer: target.name || '(default)', copy: copy + 1, sent: bytes.length, ...result });
          if (!result.success) console.error('[PRP-300 receipt] print failed:', result.error || result.status);
        }
      }
      const failed = results.filter((result) => !result.success);
      const sentBytes = results.reduce((sum, result) => sum + (result.success ? (result.sent || 0) : 0), 0);
      receiptLog.record({
        kind: options.kind || 'receipt', saleId, title, total: sale && (sale.total ?? sale.sales_total),
        source, ms: Date.now() - startedAt,
        printers: results.map((result) => ({
          name: result.printer, jobId: result.jobId, copy: result.copy,
          status: result.success ? 'success' : 'failed',
          reason: result.success ? undefined : (result.error || 'unknown'), bytes: result.sent
        }))
      });
      return {
        success: results.some((result) => result.success),
        status: results.every((result) => result.success) ? 'Sent to printer' : (results.find((result) => !result.success)?.status || 'Failed'),
        jobs: results, bytes: sentBytes, printed: results.length - failed.length,
        attempted: results.length,
        failures: failed.map((result) => ({ printer: result.printer, error: result.error || 'unknown' })),
        error: failed.length && !results.some((result) => result.success) ? (failed[0].error || 'Print failed') : undefined
      };
    } catch (error) {
      console.error('[PRP-300 receipt] render failed:', error.message);
      receiptLog.record({
        kind: options.kind || 'receipt', saleId, title, total: sale && (sale.total ?? sale.sales_total),
        source, ms: Date.now() - startedAt,
        printers: [{ name: '(never reached a printer)', status: 'failed', reason: error.message }]
      });
      return { success: false, error: error.message };
    }
  });

  /* The day's receipts, for the Hardware Manager screen. */
  ipcMain.handle('receipt:get-logs', (event, date) => hardwareManager.reconcilePrintLogs(require('./receipt-log').forDate(date)));

  ipcMain.handle('receipt:delete-log', (event, date, id) => ({
    success: require('./receipt-log').remove(date, id),
  }));

  /*
   * A report on a roll, as ESC/POS.
   *
   * The renderer lives here rather than in the page because the page cannot
   * require it - and because the shape of a report is data, not markup. The
   * caller declares its sections and this decides how they land on the paper.
   */
  ipcMain.handle('printer:print-report', async (event, doc, options = {}) => {
    try {
      const { renderReport } = require('./escpos-report');
      const bytes = renderReport(doc || {}, {
        paperWidth: options.paperWidth || '80',
        cut: options.cut !== false,
      });
      return await hardwareManager.sendRawToPrinter(
        options.printerName, bytes, options.docName || 'Posnic Report', { jobId: options.jobId });
    } catch (err) {
      console.error('[Print] report render failed:', err.message);
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('printer:print', async (event, htmlContent, options) => {
    return await hardwareManager.printHTML(htmlContent, options);
  });

  ipcMain.handle('printer:render-report-pdf', async (_event, html, suggestedName) => {
    let win;
    try {
      if (typeof html !== 'string' || !html.trim() || Buffer.byteLength(html, 'utf8') > 4 * 1024 * 1024)
        return { success: false, error: 'Rapport PDF invalide ou trop volumineux.' };
      const safeHtml = html
        .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
        .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
        .replace(/(?:src|href)\s*=\s*(['"])\s*(?:https?:|javascript:|file:)[\s\S]*?\1/gi, '');
      const fileName = String(suggestedName || 'SamarinaPOS-Rapport-Cloture')
        .replace(/[\\/:*?"<>|\x00-\x1f]/g, '-').slice(0, 100) || 'SamarinaPOS-Rapport-Cloture';
      win = new BrowserWindow({ show: false, width: 1000, height: 1400,
        webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true } });
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(safeHtml));
      const pdf = await win.webContents.printToPDF({
        pageSize: 'A4', printBackground: true, preferCSSPageSize: true,
        margins: { top: 0.35, bottom: 0.35, left: 0.35, right: 0.35 }
      });
      return { success: true, fileName: fileName + '.pdf', base64: pdf.toString('base64') };
    } catch (error) {
      console.error('[Print] A4 report PDF render failed:', error);
      return { success: false, error: error.message || 'Impossible de générer le PDF.' };
    } finally {
      if (win && !win.isDestroyed()) win.destroy();
    }
  });

  ipcMain.handle('printer:save-report-pdf', async (event, html, suggestedName) => {
    let win;
    try {
      if (typeof html !== 'string' || !html.trim() || Buffer.byteLength(html, 'utf8') > 4 * 1024 * 1024)
        return { success: false, error: 'Rapport PDF invalide ou trop volumineux.' };
      // The report is generated by the trusted POS renderer. Remove executable
      // markup and remote resources before loading it in the isolated PDF window.
      const safeHtml = html
        .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
        .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
        .replace(/(?:src|href)\s*=\s*(['"])\s*(?:https?:|javascript:|file:)[\s\S]*?\1/gi, '');
      const baseName = String(suggestedName || 'SamarinaPOS-Rapport-Cloture')
        .replace(/[\\/:*?"<>|\x00-\x1f]/g, '-').slice(0, 100) || 'SamarinaPOS-Rapport-Cloture';
      const { canceled, filePath } = await dialog.showSaveDialog(
        BrowserWindow.fromWebContents(event.sender) || undefined,
        { title: 'Enregistrer le rapport de clôture en PDF',
          defaultPath: path.join(app.getPath('documents'), baseName + '.pdf'),
          buttonLabel: 'Enregistrer le PDF',
          filters: [{ name: 'Document PDF', extensions: ['pdf'] }] }
      );
      if (canceled || !filePath) return { success: false, canceled: true };
      win = new BrowserWindow({ show: false, width: 1000, height: 1400,
        webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true } });
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(safeHtml));
      const pdf = await win.webContents.printToPDF({
        pageSize: 'A4', printBackground: true, preferCSSPageSize: true,
        margins: { top: 0.35, bottom: 0.35, left: 0.35, right: 0.35 }
      });
      fs.writeFileSync(filePath, pdf, { flag: 'w', mode: 0o600 });
      const { shell } = require('electron');
      shell.showItemInFolder(filePath);
      return { success: true, filePath };
    } catch (error) {
      console.error('[Print] A4 report PDF save failed:', error);
      return { success: false, error: error.message || 'Impossible d’enregistrer le PDF.' };
    } finally {
      if (win && !win.isDestroyed()) win.destroy();
    }
  });

  ipcMain.handle('printer:print-pdf', async (event, bytes, kind, paperSize) => {
    const saved = require('./device-preferences').documentPrintSettings();
    const profile = kind === 'invoice' || kind === 'quotation' ? saved[kind] :
      kind === 'menu' ? { paperSize: ['a4', 'a5', 'letter'].includes(paperSize) ? paperSize : 'a4' } : {};
    if (profile.printerName && profile.printerName !== 'default') {
      const printers = await hardwareManager.listPrinters();
      if (!printers.some((printer) => printer.name === profile.printerName)) {
        return { success: false, error: 'The selected ' + kind + ' printer is unavailable. Check Print settings.' };
      }
    }
    return require('./print-pdf').printPdfDocument(bytes, {
      ...profile,
      parent: BrowserWindow.fromWebContents(event.sender),
    });
  });

  // Preferences Handlers (file-based persistence)
  const _prefsPath = path.join(app.getPath('userData'), 'preferences.json');

  function _loadPrefs(strict = false) {
    try {
      if (fs.existsSync(_prefsPath)) {
        return JSON.parse(fs.readFileSync(_prefsPath, 'utf8'));
      }
    } catch (e) { if (strict) throw e; }
    return {};
  }

  // Merge only the requested keys into the latest file. Kitchen screens and
  // other hardware modules also write this file during the same app session.
  function _savePrefs(patch) {
    const next = { ..._loadPrefs(true), ...patch };
    require('./device-preferences').saveJson(_prefsPath, next);
    Object.assign(preferences, next);
  }

  const preferences = _loadPrefs();

  ipcMain.handle('printer:get-document-settings', () =>
    require('./device-preferences').documentPrintSettings(_loadPrefs()));
  ipcMain.handle('printer:save-document-settings', (_event, value) => {
    try {
      const settings = require('./device-preferences').validateDocumentPrintSettings(value);
      const current = _loadPrefs(true);
      const next = { item_print_languages: settings.itemLanguages || current.item_print_languages, receipt_printers: JSON.stringify(settings.sales),
        receipt_printer: settings.sales[0].name, print_width: settings.sales[0].pageSize,
        document_print_profiles: { invoice: settings.invoice, quotation: settings.quotation } };
      _savePrefs(next);
      return { success: true, settings };
    } catch (error) { return { success: false, error: error.message }; }
  });

  /*
   * Bring the shop's hardware back up by itself.
   *
   * Hardware Manager has always saved the chosen scale port, and the Essae
   * network scale has always saved its address - but nothing read either back
   * at startup. So every restart of the app left the till with no scale until
   * somebody went into Hardware Manager and pressed Connect, which is what a
   * shop describes as the weight machine "not working".
   *
   * Deferred a moment so a scale that is slow to enumerate over USB has
   * appeared before the first attempt, and failure is quiet: the till has to
   * open whether or not a scale is plugged in.
   */
  setTimeout(() => {
    const savedScale = preferences['hardware.weightMachine'];
    if (savedScale && savedScale.port) {
      hardwareManager.autoConnectSaved(savedScale).catch((err) =>
        console.warn('[Scale] auto-connect failed:', err.message));
    }

    const essaeConfig = loadEssaeConfig();
    if (essaeConfig && essaeConfig.enabled) {
      try {
        getEssaeReader().start();
        console.log('[EssaeScale] started from saved configuration');
      } catch (err) {
        console.warn('[EssaeScale] auto-start failed:', err.message);
      }
    }
  }, 3000);

  /*
   * A KEY FOR THE CLOUD THAT IS NOT THIS MACHINE'S KIOSK KEY.
   *
   * The first version sent KIOSK_API_KEY to the shop's cloud address, and that
   * key guards every kiosk route on this till's OWN api - the kitchen display,
   * the tablet, the phone ordering routes. Sending it out means a mistyped
   * address, or one compromised server, hands over far more than printing.
   *
   * So the far door gets its own secret, worth exactly one thing: taking print
   * jobs from a shop that has allowed it. Made once, here, where the
   * preferences object already lives - a second writer of that file would drop
   * whatever the first had in memory.
   */
  if (!preferences.cloud_print_key) {
    preferences.cloud_print_key = require('crypto').randomBytes(32).toString('hex');
    try {
      _savePrefs({ cloud_print_key: preferences.cloud_print_key });
      console.log('[BILL] made this till a printing key for the cloud');
    } catch (error) { console.error('[hardware] Could not persist relay key:', error.message); }
  }

  ipcMain.handle('preferences:get', (event, key) => {
    return _loadPrefs()[key] ?? null;
  });

  ipcMain.handle('preferences:set', (event, key, value) => {
    _savePrefs({ [key]: value });
    if (key === 'mobile.maxDevices' && global.mobileTracker) {
      global.mobileTracker.maxDevices = Math.max(1, parseInt(value, 10) || 6);
    }
    return { success: true };
  });

  // ── Mobile Device Persistence ─────────────────────────
  const _mobileDevicesPath = path.join(app.getPath('userData'), 'mobile-devices.json');
  const _blockedIPsPath    = path.join(app.getPath('userData'), 'blocked-ips.json');

  function _loadPersistedDevices() {
    try {
      if (fs.existsSync(_mobileDevicesPath)) return JSON.parse(fs.readFileSync(_mobileDevicesPath, 'utf8'));
    } catch (e) { /* ignore */ }
    return {};
  }

  function _loadBlockedIPs() {
    try {
      if (fs.existsSync(_blockedIPsPath)) {
        const arr = JSON.parse(fs.readFileSync(_blockedIPsPath, 'utf8'));
        return new Set(Array.isArray(arr) ? arr : []);
      }
    } catch (e) { /* ignore */ }
    return new Set();
  }

  function _savePersistedDevices() {
    try {
      fs.writeFileSync(_mobileDevicesPath, JSON.stringify(global.mobileTracker?.devices || {}, null, 2), 'utf8');
    } catch (e) { /* ignore */ }
  }

  function _saveBlockedIPs() {
    try {
      const arr = [...(global.mobileTracker?.blockedIPs || [])];
      fs.writeFileSync(_blockedIPsPath, JSON.stringify(arr, null, 2), 'utf8');
    } catch (e) { /* ignore */ }
  }

  // Ensure tracker is always initialized with persisted data
  const _savedMaxDevices = Math.max(1, parseInt(preferences['mobile.maxDevices'], 10) || 6);
  if (!global.mobileTracker) {
    global.mobileTracker = { devices: _loadPersistedDevices(), loginLogs: [], blockedIPs: _loadBlockedIPs(), maxDevices: _savedMaxDevices };
  } else {
    if (!global.mobileTracker.blockedIPs) global.mobileTracker.blockedIPs = _loadBlockedIPs();
    global.mobileTracker.maxDevices = _savedMaxDevices;
    if (!global.mobileTracker.devices || !Object.keys(global.mobileTracker.devices).length) {
      global.mobileTracker.devices = { ...global.mobileTracker.devices, ..._loadPersistedDevices() };
    }
  }

  // Mobile Device Connection Handlers
  //
  // The port is read here rather than fixed at 5555: it is derived per
  // installation now, so the address handed to a phone was one nothing
  // listened on and every attempt to pair simply timed out.
  ipcMain.handle('mobile:get-info', () => {
    const ip = getLocalIP();
    const port = Number(process.env.PORT) || 5555;
    return { localIP: ip, port, apiUrl: `http://${ip}:${port}`, appUrl: `http://${ip}:${port}`, remoteUrl: global.companionRemoteUrl || '' };
  });

  /*
   * The Table Order APK handlers stood here.
   *
   * They served builds/mobile/POSNICPRO-TO.apk, an 8.3MB Capacitor build of the
   * table-ordering app - marked variant "debug" and versionName "unknown" in its
   * own manifest. A debug APK is signed with a keystore that is public by
   * design, so it was never something to hand to a shop, and the feature is not
   * in use. Removed with the binary rather than left pointing at a file that is
   * no longer shipped.
   */

  ipcMain.handle('mobile:get-devices', () => {
    const devices = Object.values(global.mobileTracker?.devices || {})
      .sort((a, b) => new Date(b.lastSeen) - new Date(a.lastSeen));
    _savePersistedDevices();
    return devices;
  });

  ipcMain.handle('mobile:get-logs', () => {
    return global.mobileTracker?.loginLogs || [];
  });

  ipcMain.handle('mobile:block-device', (event, ip) => {
    if (global.mobileTracker) {
      if (!global.mobileTracker.blockedIPs) global.mobileTracker.blockedIPs = new Set();
      global.mobileTracker.blockedIPs.add(ip);
      delete global.mobileTracker.devices[ip]; // evict from slot so a new device can fill it
      _saveBlockedIPs();
      _savePersistedDevices();
    }
    return { success: true };
  });

  ipcMain.handle('mobile:remove-device', (event, ip) => {
    if (global.mobileTracker) {
      delete global.mobileTracker.devices[ip];
      _savePersistedDevices();
    }
    return { success: true };
  });

  ipcMain.handle('mobile:get-blocked', () => {
    return [...(global.mobileTracker?.blockedIPs || [])];
  });

  ipcMain.handle('mobile:unblock-device', (event, ip) => {
    if (global.mobileTracker?.blockedIPs) {
      global.mobileTracker.blockedIPs.delete(ip);
      delete global.mobileTracker.devices[ip]; // ensure fresh re-registration on reconnect (limit check applies)
      _saveBlockedIPs();
      _savePersistedDevices();
    }
    return { success: true };
  });

  ipcMain.handle('mobile:clear', () => {
    if (global.mobileTracker) {
      global.mobileTracker.devices = {};
      global.mobileTracker.loginLogs = [];
      // Note: blockedIPs intentionally NOT cleared here
      _savePersistedDevices();
    }
    return { success: true };
  });

  // Printer set-default (saves to preferences)
  ipcMain.handle('printer:get-ui-preferences', () => {
    const saved = _loadPrefs();
    const receipt = loadReceiptSettings();
    return {
      receiptPrinter: String(saved.receipt_printer || receipt.printerName || saved.defaultPrinter || ''),
      labelPrinter: String(saved.label_printer || ''),
      autoPrintReceipt: saved.auto_print_receipt === true,
      autoPrintLabels: saved.auto_print_labels === true,
    };
  });

  ipcMain.handle('printer:set-default', (event, printerName, ui = {}) => {
    try {
      const name = String(printerName || '').trim();
      if (!name || name.length > 300 || /[\\r\\n\\0]/.test(name)) throw new Error('Choose a valid receipt printer.');
      const receipt = saveReceiptSettings({ ...loadReceiptSettings(), printerName: name });
      const pageSize = ['58mm', '80mm', '112mm'].includes(receipt.paperWidth) ? receipt.paperWidth : '80mm';
      _savePrefs({
        defaultPrinter: name,
        receipt_printer: name,
        receipt_printers: JSON.stringify([{ name, pageSize, copies: 1, printMode: 'fast' }]),
        print_width: pageSize,
        label_printer: String(ui.labelPrinter || '').trim(),
        auto_print_receipt: ui.autoPrintReceipt === true,
        auto_print_labels: ui.autoPrintLabels === true,
      });
      return { success: true, printerName: name, settings: receipt };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  // ── Cash Drawer Handlers ─────────────────────────────
  ipcMain.handle('cashDrawer:load-config', () => {
    return hardwareManager.loadCashDrawerConfig();
  });

  ipcMain.handle('cashDrawer:save-config', (event, config) => {
    return hardwareManager.saveCashDrawerConfig(config);
  });

  ipcMain.handle('cashDrawer:open-via-printer', async (event, printerName, pin) => {
    return await hardwareManager.openCashDrawerViaPrinter(printerName, Number(pin) || 0);
  });

  // ── KOT Handlers ─────────────────────────────────────
  /**
   * The branches this installation actually has.
   *
   * Read straight from the local database rather than over HTTP: the branches
   * route sits behind `protect`, and this window has no session to present.
   * Same connection details the cloud data check uses.
   */
  ipcMain.handle('kot:get-branches', async () => readLocalBranches());

  ipcMain.handle('kot:get-config', async () => {
    const fallback = { branchId: '', printerNames: [], apiUrl: `http://127.0.0.1:${Number(process.env.PORT) || 5555}/api` };
    const cfg = kotManager ? await kotManager.loadConfig() : fallback;

    /*
     * Answer the branch question instead of asking it.
     *
     * This screen used to demand a 24 character ObjectId, typed by hand, before
     * a kitchen printer would work - a leftover from Hardware Manager being a
     * separate application that had no way of knowing which shop it served.
     * It runs inside the till now, so it can look.
     *
     * One branch, which is nearly every shop, is chosen outright. Several, and
     * the list is returned so the screen can offer names rather than ids.
     */
    const branches = await readLocalBranches();
    cfg.branches = branches;
    if (!cfg.branchId && branches.length === 1) {
      cfg.branchId = branches[0].id;
      cfg.branchAutoSelected = true;
    }
    return cfg;
  });

  ipcMain.handle('kot:start-polling', async (event, config) => {
    if (!kotManager) return { success: false, error: 'KOT manager not initialized' };
    await kotManager.startPolling(config);
    return { success: true };
  });

  ipcMain.handle('kot:stop-polling', async () => {
    if (!kotManager) return { success: false, error: 'KOT manager not initialized' };
    await kotManager.pausePolling();
    return { success: true };
  });

  ipcMain.handle('kot:get-status', () => {
    if (!kotManager) return { isPolling: false };
    return kotManager.getStatus();
  });

  /*
   * WHAT THE BILL PRINTER IS DOING, for a person rather than a log file.
   *
   * BillManager has kept this since it was written and nothing ever asked for
   * it, so when a bill did not come out the answer lived in a console window
   * nobody has open on a shop floor. "It is not printing" and "no receipt
   * printer is set on this till" are the same sentence to a shopkeeper until
   * something tells them apart.
   */
  ipcMain.handle('bill:get-status', () => {
    if (!billManager) return { isPolling: false };
    return billManager.getStatus();
  });

  /*
   * A PERSON ANSWERING "DID THIS BILL PRINT?".
   *
   * The queue parks a job in `needs_attention` when the till that took it went
   * quiet - it may be on paper, it may not, and only somebody standing at the
   * printer knows. That question had been asked with nowhere to answer it
   * since the queue was written.
   *
   * `printed` closes it. Anything else puts it back on the queue, which is the
   * only retry this design allows: a deliberate one, by somebody who has
   * looked.
   */
  /*
   * WHAT THE SHADOW QUEUE HAS BEEN SEEING.
   *
   * The kitchen prints through the old path; beside it the queue records what
   * IT believes should print and prints nothing, so the two can be compared
   * before anything is cut over. That comparison had no way out of the
   * database until now.
   *
   * Asked through the bill poller because it already holds the address and
   * the key for this shop's server, and this is the same conversation.
   */
  ipcMain.handle('kot:shadow-summary', async (_event, days) => {
    if (!billManager) return null;
    return billManager.shadowSummary(days);
  });

  ipcMain.handle('bill:answer-waiting', async (_event, id, printed) => {
    if (!billManager) return { ok: false, error: 'printing is not running on this till' };
    return billManager.answerWaiting(id, printed === true);
  });

  /*
   * THIS COMPUTER'S PRINTING KEY, so it can be pasted into the shop.
   *
   * A key of its own, NOT this machine's kiosk key: that one guards every
   * kiosk route on this till and is worth far more than printing. Made at
   * startup above and shown on screen so the shopkeeper can allow it in their
   * shop - see api/src/models/print-till.model.js for why the key travels from
   * the till rather than a server secret travelling into a browser.
   *
   * ipcMain.handle THROWS on a duplicate channel, and this was registered
   * twice by a patch that ran twice. Everything after it in this function -
   * the KOT log handlers, reprint, the scale - never registered at all.
   */
  ipcMain.handle('bill:get-printing-key', () => preferences.cloud_print_key || '');

  ipcMain.handle('kot:get-logs', (event, date) => {
    if (!kotManager) return [];
    return hardwareManager.reconcilePrintLogs(kotManager.getLogs(date));
  });

  ipcMain.handle('kot:delete-log', (event, date, logId) => {
    if (!kotManager) return { success: false, error: 'KOT manager not initialized' };
    return kotManager.deleteLog(date, logId);
  });

  ipcMain.handle('kot:reprint', async (event, logEntry) => {
    if (!kotManager) return { success: false, error: 'KOT manager not initialized' };
    return await kotManager.reprint(logEntry);
  });

  ipcMain.handle('kot:print-ticket', async (_event, sale) => {
    if (!kotManager) return { success: false, error: 'KOT manager not initialized' };
    return kotManager.printCounterTicket(sale);
  });

  /*
   * Is Windows letting handsets reach this till?
   *
   * The startup check asks once and can be dismissed for good, which is right
   * for a shop that does not use handsets and wrong for the shop standing at
   * the counter wondering why a phone stopped finding the till. This is the
   * screen they open when that happens, so the answer belongs here too.
   */
  const handsetVerdict = async () => {
    const handsets = require('./handset-reachability');
    const result = await handsets.check({
      exePath: process.execPath,
      port: Number(process.env.PORT) || 5555,
      lanIp: getLocalIP(),
    });
    /* The sentence is built here rather than in the window: explain() lives
       beside the rule that produced the verdict, and a screen that writes its
       own wording is a screen that drifts from it. */
    return { ...result, message: handsets.explain(result) };
  };

  ipcMain.handle('handsets:check', async () => handsetVerdict());

  /*
   * Adding the rule, which needs an administrator, so Windows prompts.
   *
   * The verdict afterwards comes from looking again rather than from assuming
   * the command worked: a cancelled elevation prompt and a successful one look
   * identical from here otherwise.
   */
  ipcMain.handle('handsets:allow', async () => {
    const handsets = require('./handset-reachability');
    const applied = await handsets.applyFix({ exePath: process.execPath });
    if (!applied.ok) return { ok: false, error: applied.error || 'Windows did not grant permission' };
    return { ok: true, result: await handsetVerdict() };
  });

  /*
   * THE KITCHEN SCREEN.
   *
   * Which display, how far away, how big the panel - all per machine, like the
   * printer, and for the same reason: two tills in one shop have different
   * things plugged into them. They live beside the printer choice in
   * preferences.json.
   */
  ipcMain.handle('kitchen-screen:refresh', () => require('./kitchen-screen-feed').refresh());

  ipcMain.handle('kitchen-screen:list', async () => {
    const screens = require('./kitchen-screen');
    return { ok: true, displays: screens.displays(), defaults: screens.DEFAULTS, branches: await readLocalBranches() };
  });

  ipcMain.handle('kitchen-screen:configure', (event, displayId, patch = {}) => {
    const screens = require('./kitchen-screen');
    const result = screens.configure(displayId, patch);
    /* Push straight away so a font or distance change is visible on the wall
       while somebody is still standing in front of it. */
    if (result.ok) screens.push(displayId);
    return { ...result, displays: screens.displays() };
  });

  /*
   * Put the real thing on the real screen, at the real size, with a sample
   * service on it.
   *
   * The only place "can the cook read this?" can be answered is standing where
   * the cook stands. A number on the till is a different room.
   */
  ipcMain.handle('kitchen-screen:preview', (event, displayId, on = true) => {
    const screens = require('./kitchen-screen');
    if (!on) {
      if (!screens.configFor(displayId).enabled) screens.close(displayId);
      else screens.push(displayId);
      return { ok: true };
    }
    screens.open(displayId);
    /* ready fires when the page has loaded; this covers a window already open. */
    setTimeout(() => screens.push(displayId, { setupMode: true }), 400);
    return { ok: true };
  });

  /* The page says it has loaded and asks for its content. */
  ipcMain.handle('kitchen-screen:rendered',(event,receipt)=>require('./kitchen-screen').acknowledgeRender(event.sender,receipt));
  ipcMain.handle('kitchen-screen:ready', (event, displayId) => {
    const screens = require('./kitchen-screen');
    const setup = !screens.configFor(displayId).enabled;
    screens.push(displayId, { setupMode: setup });
    return { ok: true };
  });

  console.log('Hardware IPC handlers registered');
}

module.exports = { setupHardwareIPC, readLocalBranches, getLocalIP };
