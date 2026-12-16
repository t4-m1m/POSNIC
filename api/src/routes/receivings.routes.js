const express = require('express');
const router = express.Router();
const receivingsController = require('../controllers/receivings.controller');
const { protect } = require('../middleware/auth');

const bindController = (handler) => {
  if (typeof handler !== 'function') {
    // Some legacy handlers may not yet be ported on the ApiV2
    // controller. Instead of crashing the whole app at require time,
    // expose a placeholder that clearly reports the missing handler.
    return (req, res) => {
      // eslint-disable-next-line no-console
      console.error('Missing receivings controller handler for path', req.path);
      return res.status(500).json({
        type: 'error',
        message: 'Handler not implemented',
        data: null,
      });
    };
  }
  return (req, res, next) => handler.call(receivingsController, req, res, next);
};

// Apply authentication middleware to all routes
router.use(protect);

async function getArrivalGeminiConfig(req) {
  const db = req.db || await require('../models/base.model').getDb();
  const branch = req.tenantContext?.branchId || req.user?.branch_id || req.session?.branch_id;
  if (!branch) {
    const error = new Error('Boutique non résolue pour la configuration Gemini.');
    error.status = 400;
    throw error;
  }
  const { ObjectId } = require('mongodb');
  const branchId = ObjectId.isValid(String(branch)) ? new ObjectId(String(branch)) : branch;
  const settingsDoc = await db.collection('copilot_settings').findOne({ branch_id: branchId });
  const settings = settingsDoc?.settings || {};
  if (settings.provider && settings.provider !== 'gemini') {
    const error = new Error('Dans Paramètres > Copilote IA, choisissez Gemini comme fournisseur avant de lancer les arrivages intelligents.');
    error.status = 400;
    throw error;
  }
  const encrypted = String(settings.apiKeyEncrypted || '');
  if (!encrypted) {
    const error = new Error('Clé Gemini manquante. Configurez votre clé API Gemini dans Paramètres > Copilote IA, puis relancez l’analyse.');
    error.status = 400;
    throw error;
  }
  try {
    const crypto = require('crypto');
    const payload = Buffer.from(encrypted, 'base64');
    if (payload.length < 29) throw new Error('invalid encrypted key');
    const iv = payload.subarray(0, 12);
    const tag = payload.subarray(12, 28);
    const ciphertext = payload.subarray(28);
    const secret = process.env.JWT_SECRET || process.env.ENCRYPTION_KEY || 'samarina-pos-local-copilot-key';
    const key = crypto.createHash('sha256').update(secret).digest();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const apiKey = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8').trim();
    if (!apiKey) throw new Error('empty key');
    return { apiKey, model: process.env.SAMARINA_ARRIVAL_GEMINI_MODEL || 'gemini-3.8-flash' };
  } catch (_) {
    const error = new Error('La clé Gemini enregistrée ne peut pas être déchiffrée. Réenregistrez-la dans Paramètres > Copilote IA.');
    error.status = 400;
    throw error;
  }
}

// Multi-document arrival analysis. This is intentionally read-only: it prepares
// evidence-backed article suggestions and never creates catalogue records or stock.
router.post('/recognize-arrival', async (req, res) => {
  try {
    if (req.user?.access?.receiving?.write === false) {
      return res.status(403).json({ type: 'error', message: 'Unauthorized', data: null });
    }
    const uploads = Array.isArray(req.body?.documents) ? req.body.documents : [];
    if (!uploads.length || uploads.length > 12) {
      return res.status(400).json({ type: 'error', message: 'Importez entre 1 et 12 documents par arrivée.', data: null });
    }
    const encodedBytes = uploads.reduce((total, upload) => total + String(upload?.document_data_url || '').length, 0);
    if (encodedBytes > 28 * 1024 * 1024) {
      return res.status(413).json({ type: 'error', message: 'La taille totale des documents dépasse 20 Mo.', data: null });
    }
    const recognition = require('../services/purchase-document-recognition');
    const intelligence = require('../services/arrival-intelligence');
    const geminiConfig = await getArrivalGeminiConfig(req);
    let catalogue = [], brands = [];
    const db = req.db || await require('../models/base.model').getDb();
    if (db?.collection) {
      [catalogue, brands] = await Promise.all([
        db.collection('items').find({}).project({
          _id: 1, name: 1, itemid: 1, sku: 1, barcode_id: 1, barcode: 1,
          model_reference: 1, brand: 1, brand_abbreviation: 1, brand_name: 1, article_type: 1, reference_date: 1,
          variant_group_id: 1, variant_value_1: 1, variant_value_2: 1,
          variant_attributes: 1,
        }).limit(10000).toArray(),
        db.collection('brands').find({}).project({ _id: 1, name: 1, abbreviation: 1, brand_abbreviation: 1, code: 1 }).limit(2000).toArray(),
      ]);
    }
    const brandContext = [...brands, ...catalogue.filter(item => item.brand || item.brand_abbreviation).map(item => ({
      name: item.brand || item.brand_name || item.brand_abbreviation,
      abbreviation: item.brand_abbreviation || item.brand || '',
    }))].map(brand => ({ name: brand.name || '', abbreviation: brand.abbreviation || brand.brand_abbreviation || brand.code || '' }));
    const referenceContext = [...new Set(catalogue.map(item => String(item.model_reference || item.itemid || item.sku || '').trim()).filter(Boolean))];
    const documents = [];
    const extractedLines = [];
    const seenDocumentHashes = new Map();
    const duplicateDocuments = [];
    for (let index = 0; index < uploads.length; index += 1) {
      const upload = uploads[index] || {};
      const id = 'document-' + (index + 1);
      const crypto = require('crypto');
      const documentHash = crypto.createHash('sha256').update(String(upload.document_data_url || '')).digest('hex');
      if (seenDocumentHashes.has(documentHash)) {
        duplicateDocuments.push({ file_name: String(upload.name || ''), duplicate_of: seenDocumentHashes.get(documentHash) });
        continue;
      }
      seenDocumentHashes.set(documentHash, String(upload.name || id));
      const result = await recognition.recognizeDocument(upload.document_data_url, { ...geminiConfig, knownBrands: brandContext, knownReferences: referenceContext });
      const type = result.document_type || 'unknown';
      documents.push({
        id, file_name: String(upload.name || ''), type, supplier: result.supplier_name, reference: result.document_reference,
        date: result.document_date, currency: result.currency,
        pages_processed: result.pages_processed || 1,
        recognition_provider: result.recognition_provider || 'unknown',
      });
      for (const line of result.lines || []) extractedLines.push({
        ...line, source_document_id: id,
        source_page: line.source_page || line.page || null,
        source_line: line.raw_text || line.description || '',
      });
    }
    const brandCandidates = [...brands, ...catalogue.filter(item => item.brand || item.brand_abbreviation).map(item => ({
      _id: item.brand_id || null, name: item.brand || item.brand_name || item.brand_abbreviation,
      abbreviation: item.brand_abbreviation || item.brand || '', brand_abbreviation: item.brand_abbreviation || '',
    }))];
    const resolveBrand = value => {
      const normalized = intelligence.normalizeText(value);
      const match = brandCandidates.find(brand => [brand.name, brand.abbreviation, brand.brand_abbreviation, brand.code]
        .some(candidate => {
          const key = intelligence.normalizeText(candidate);
          return key.length >= 3 && normalized && (key === normalized || normalized.includes(key));
        }));
      return match ? {
        id: match._id ? String(match._id) : null, name: match.name || '',
        abbreviation: match.abbreviation || match.brand_abbreviation || match.code || '',
      } : null;
    };
    const batch = intelligence.buildArrivalBatch({
      documents, extractedLines, catalogue, brandResolver: resolveBrand,
    });
    batch.duplicates = duplicateDocuments;
    batch.summary.duplicate_document_count = duplicateDocuments.length;
    return res.json({
      type: 'success',
      message: 'Analyse multi-document terminée. Les suggestions restent en brouillon : aucun article ni stock modifié.',
      data: batch,
    });
  } catch (error) {
    return res.status(error.status || 500).json({
      type: 'error', message: error.message || 'Arrival analysis failed', data: null,
    });
  }
});

// Purchase-document OCR is read-only: it creates no stock movement and no purchase.
router.post('/recognize-document', async (req, res) => {
  try {
    if (req.user?.access?.receiving?.write === false) {
      return res.status(403).json({ type: 'error', message: 'Unauthorized', data: null });
    }
    const service = require('../services/purchase-document-recognition');
    const result = await service.recognizeDocument(req.body?.document_data_url);
    // Suggestions are read-only: exact barcode/SKU/model matches outrank fuzzy
    // text matches. No item or variant is created or merged by OCR.
    if (req.db?.collection) {
      const products = await req.db.collection('items').find({}).project({
        _id: 1, name: 1, itemid: 1, sku: 1, barcode_id: 1, model_reference: 1,
        brand_abbreviation: 1, brand_name: 1, variant_group_id: 1, variant_value: 1,
        variant_value_1: 1, variant_value_2: 1, variant_attributes: 1,
        available_quantity: 1, quantity: 1,
      }).limit(10000).toArray();
      result.lines = service.matchCatalogueLines(result.lines, products);
    }
    return res.json({ type: 'success', message: result.message, data: result });
  } catch (error) {
    return res.status(error.status || 500).json({
      type: 'error',
      message: error.message || 'Document recognition failed',
      data: null,
    });
  }
});

// POST /api/receivings - Create a new receiving
router.post('/', bindController(receivingsController.create));

// GET /api/receivings - List receivings with filters
router.get('/', bindController(receivingsController.getAll));

// Legacy receiving report table endpoint
router.get('/receivingReportTable', bindController(receivingsController.receivingReportTable));

// Legacy supplier receiving report endpoint
router.get(
  '/supplierReceivingReportTable',
  bindController(receivingsController.supplierReceivingReportTable)
);

// Legacy return receiving report endpoint
router.get(
  '/returnReceivingReportTable',
  bindController(receivingsController.returnReceivingReportTable)
);

router.get(
  '/receivingsGraphicalReports',
  bindController(receivingsController.receivingsGraphicalReports)
);

router.get(
  '/productBasedReceivingReturnDetails',
  bindController(receivingsController.productBasedReceivingReturnDetails)
);

// GET /api/receivings/summary - Summary stats
router.get('/summary', bindController(receivingsController.getSummary));

// Legacy pending report routes that frontend still requests under /receivings
router.get(
  '/pendingReceivingReportTable',
  bindController(receivingsController.pendingReceivingReportTable)
);
router.get(
  '/pendingSupplierReportTable',
  bindController(receivingsController.pendingSupplierReportTable)
);

// PHP: receivedReceiving() - Mark as received
router.post('/receivedReceiving', bindController(receivingsController.receivedReceiving));

// PHP: returnReceiving() - Process return
// Legacy frontend issues a PUT request via PosnicPro.put(), so support
// both POST and PUT methods for compatibility.
router.post('/returnReceiving', bindController(receivingsController.returnReceiving));
router.put('/returnReceiving', bindController(receivingsController.returnReceiving));

// PHP: getDataChanges() - Sync data changes
router.get('/getDataChanges', bindController(receivingsController.getDataChanges));

// PHP: receivingsPdf() - Generate PDF
router.get('/receivingsPdf', bindController(receivingsController.receivingsPdf));

// Email the same PDF to the supplier (outward-facing: receiving write).
router.post('/emailToSupplier', bindController(receivingsController.emailToSupplier));

// Purchase attachments: the supplier's PO, invoice scans, delivery notes.
const { documentUpload } = require('../middleware/upload');
router.post(
  '/:id/attachments',
  documentUpload.single('file'),
  bindController(receivingsController.addAttachment)
);
router.delete('/:id/attachments/:attId', bindController(receivingsController.removeAttachment));

// PHP: exportReceivings() - Excel export
router.post('/exportReceivings', bindController(receivingsController.exportReceivings));

// Frontend POSTs to lowercase /exportreceivings (from PosnicPro.getExportValue)
router.post('/exportreceivings', bindController(receivingsController.exportReceivings));

// PHP: supplierReceivingDetails() - Supplier details
router.get(
  '/supplierReceivingDetails',
  bindController(receivingsController.supplierReceivingDetails)
);

// PHP: uploadReceivingImage() - Upload receipt image
router.post('/uploadReceivingImage', bindController(receivingsController.uploadReceivingImage));

// PHP: pendingReceivingProductDetails() - Pending product details
router.get(
  '/pendingReceivingProductDetails',
  bindController(receivingsController.pendingReceivingProductDetails)
);

// PHP: returnReceivingProductView() - Return product view
router.get(
  '/returnReceivingProductView',
  bindController(receivingsController.returnReceivingProductView)
);

// PHP: returnPrintDetails() - Return print details
router.get('/returnPrintDetails', bindController(receivingsController.returnPrintDetails));

// PHP: gstTwoReportTable() - GST-2 report
router.get('/gstTwoReportTable', bindController(receivingsController.gstTwoReportTable));

// PHP: gstNineReportTable() - GST-9 report
router.get('/gstNineReportTable', bindController(receivingsController.gstNineReportTable));

// PHP: companyPriceUpdate() - Update company/supplier price
// Frontend sends PUT request, support both POST and PUT for compatibility
router.post('/companyPriceUpdate', bindController(receivingsController.companyPriceUpdate));
router.put('/companyPriceUpdate', bindController(receivingsController.companyPriceUpdate));

// PHP: returnReceivingProductDetails() - Return product details
router.get(
  '/returnReceivingProductDetails',
  bindController(receivingsController.returnReceivingProductDetails)
);

// Legacy bulk delete endpoint used by frontend: DELETE /receivings/delete
// G8: void keeps the record, reverses stock, withdraws the credit
// Partial receiving: goods arrive in steps; close_short cancels the rest
router.post('/:id/receive', bindController(receivingsController.receive));
router.post('/:id/void', bindController(receivingsController.void));
router.delete('/delete', bindController(receivingsController.delete));

// GET /api/receivings/:id - Single receiving
router.get('/:id', bindController(receivingsController.getById));

// PUT /api/receivings/:id - Update receiving (Edit Purchase)
router.put('/:id', bindController(receivingsController.update));

// PATCH /api/receivings/:id/status - Update receiving status only
router.patch('/:id/status', bindController(receivingsController.updateStatus));

module.exports = router;
