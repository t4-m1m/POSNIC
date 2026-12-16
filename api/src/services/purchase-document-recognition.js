'use strict';
const { AnalyzeExpenseCommand, StartExpenseAnalysisCommand, GetExpenseAnalysisCommand, TextractClient } = require('@aws-sdk/client-textract');
const { S3Client, PutObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const crypto = require('crypto');
const localDocumentUnderstanding = require('./local-document-understanding');
const MAX_BYTES = 20 * 1024 * 1024;
const round2 = (value) => Math.round((Number(value) || 0) * 100) / 100;
const textOf = (field) => String(field?.ValueDetection?.Text || field?.Text || '').trim();
const numberOf = (value) => {
  if (value === null || value === undefined || value === '') return null;
  let normalized = String(value).replace(/[\s€$]/g, '').replace(/[^0-9,.-]/g, '');
  if (normalized.includes(',') && normalized.includes('.')) {
    normalized = normalized.lastIndexOf(',') > normalized.lastIndexOf('.')
      ? normalized.replace(/\./g, '').replace(',', '.')
      : normalized.replace(/,/g, '');
  } else if (normalized.includes(',')) {
    const tail = normalized.split(',').pop();
    normalized = tail.length === 3 ? normalized.replace(/,/g, '') : normalized.replace(',', '.');
  }
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
};
function decodeDocument(dataUrl) {
  if (typeof dataUrl !== 'string' || dataUrl.length > Math.ceil(MAX_BYTES * 1.4))
    throw Object.assign(new Error('Document invalide ou supérieur à 20 Mo.'), { status: 400 });
  const match = /^data:(image\/(?:jpeg|png|webp)|application\/pdf);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(dataUrl);
  if (!match) throw Object.assign(new Error('Formats acceptés : JPG, PNG, WebP ou PDF.'), { status: 400 });
  const bytes = Buffer.from(match[2], 'base64');
  if (!bytes.length || bytes.length > MAX_BYTES)
    throw Object.assign(new Error('Document vide ou supérieur à 20 Mo.'), { status: 400 });
  const mimeType = match[1].toLowerCase();
  const valid = mimeType === 'image/jpeg'
    ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
    : mimeType === 'image/png'
      ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      : mimeType === 'image/webp'
        ? bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP'
        : bytes.subarray(0, 5).toString('ascii') === '%PDF-';
  if (!valid) throw Object.assign(new Error('Le contenu du fichier ne correspond pas à son format.'), { status: 400 });
  return { bytes, mimeType };
}
function summaryMap(fields = []) {
  const result = {};
  for (const field of fields) {
    const type = String(field?.Type?.Text || '').toUpperCase();
    if (!type) continue;
    result[type] = { value: textOf(field), confidence: Number(field?.ValueDetection?.Confidence || field?.Type?.Confidence || 0) };
  }
  return result;
}
const COLOR_ALIASES = [
  { color: 'Noir', hex: '#111111', terms: ['黑色','黑','noir','black','nero','siyah','preto'] },
  { color: 'Blanc', hex: '#FFFFFF', terms: ['白色','白','blanc','white','bianco','beyaz'] },
  { color: 'Bleu marine', hex: '#172554', terms: ['老兰','藏青','深蓝','海军蓝','bleu marine','navy','marine','lacivert'] },
  { color: 'Bleu', hex: '#2563EB', terms: ['蓝色','蓝','bleu','blue','mavi'] },
  { color: 'Rouge', hex: '#DC2626', terms: ['红色','红','rouge','red','kirmizi','kırmızı'] },
  { color: 'Bordeaux', hex: '#7F1D3A', terms: ['酒紅','酒红','勃艮第','burgundy','bordeaux','wine red','bordo'] },
  { color: 'Rose', hex: '#EC4899', terms: ['粉色','粉红','粉紅','rose','pink','pembe'] },
  { color: 'Violet', hex: '#7C3AED', terms: ['紫红','紫色','紫','violet','purple','mor','lila'] },
  { color: 'Vert kaki', hex: '#68734A', terms: ['卡其绿色','卡其绿','军绿','kaki vert','khaki green','olive','haki'] },
  { color: 'Vert', hex: '#16A34A', terms: ['绿色','绿','vert','green','yeşil'] },
  { color: 'Beige', hex: '#D8C3A5', terms: ['杏色','浅米','米色','beige','light beige','cream','krem'] },
  { color: 'Taupe', hex: '#8B7765', terms: ['淡','浅棕','棕色','咖啡','混咖','卡其','taupe','brown','coffee','cafe','café','marron','camel','kahverengi'] },
  { color: 'Gris', hex: '#6B7280', terms: ['灰色','灰','gris','grey','gray','gri'] },
];
function normalizeColor(value) {
  const source = String(value || '').normalize('NFKC').toLocaleLowerCase('fr').replace(/[（）()#]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!source) return null;
  for (const entry of COLOR_ALIASES) {
    if (entry.terms.some(term => source.includes(String(term).toLocaleLowerCase('fr')))) return { name: entry.color, hex: entry.hex, source: value };
  }
  return null;
}

function extractSize(value) {
  const source=String(value||'').toUpperCase().normalize('NFKC');
  const alpha=source.match(/(?:^|[\s/,-])(XXS|XXL|XS|XL|S|M|L|TU|OS)(?:$|[\s/,-])/);
  if(alpha)return alpha[1];
  const numeric=source.match(/(?:^|[\s/,-])(3[5-9]|4[0-6])(?:$|[\s/,-])/);
  return numeric?numeric[1]:'';
}

function extractColor(description) {
  const color = normalizeColor(description);
  return color ? { color: color.name, color_hex: color.hex, color_source: String(description || '').slice(0, 120) } : { color: '', color_hex: '', color_source: '' };
}
function parseTextract(response) {
  const expenses = response?.ExpenseDocuments || [];
  const summary = summaryMap(expenses[0]?.SummaryFields || []);
  const lines = [];
  for (const expense of expenses) for (const group of expense.LineItemGroups || []) for (const item of group.LineItems || []) {
    const fields = summaryMap(item.LineItemExpenseFields || []);
    const pick = (...keys) => { for (const key of keys) if (fields[key]?.value) return fields[key].value; return ''; };
    const quantity = numberOf(pick('QUANTITY'));
    const unitPrice = numberOf(pick('UNIT_PRICE'));
    const lineTotal = numberOf(pick('PRICE', 'AMOUNT'));
    const confidenceValues = Object.values(fields).map(field => field.confidence).filter(n => n > 0);
    const description = pick('ITEM', 'DESCRIPTION', 'PRODUCT_CODE');
    const color = extractColor(description);
    lines.push({
      reference: pick('PRODUCT_CODE', 'SKU'), description, ...color, size: extractSize(description),
      quantity, unit_price: unitPrice, line_total: lineTotal, currency: pick('CURRENCY'),
      confidence: confidenceValues.length ? Math.round(confidenceValues.reduce((a, b) => a + b, 0) / confidenceValues.length) : 0,
      raw_fields: fields, matched_item_id: null, review_status: 'unmatched',
    });
  }
  return { summary, lines };
}
function parsePdfText(rawText) {
  const source = String(rawText || '').replace(/\r/g, '\n');
  const textLines = source.split('\n').map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const rows = [];
  let currentPage = 1;
  for (const line of textLines) {
    const pageMarker = line.match(/^\[PAGE\s+(\d+)\]$/i);
    if (pageMarker) { currentPage = Number(pageMarker[1]) || currentPage; continue; }
    let prefix = '', quantity = null, unitPrice = null, lineTotal = null;
    const pack = line.match(/(\d+(?:[.,]\d+)?)\s*[x×]\s*(\d+(?:[.,]\d+)?)/i);
    if (pack) {
      prefix = line.slice(0, pack.index).trim();
      quantity = numberOf(pack[1]) * numberOf(pack[2]);
      const tail = line.slice(pack.index + pack[0].length);
      const tokens = [...tail.matchAll(/(?:^|[^\w])(\d+(?:[.,]\d{1,2})?)(?=\s*(?:€|EUR)?(?:\s|$|[)=]))/gi)].map(match => numberOf(match[1])).filter(value => value !== null);
      if (tokens.length >= 2) { unitPrice = tokens[tokens.length - 2]; lineTotal = tokens[tokens.length - 1]; }
    } else {
      const simple = line.match(/^(.*?)\s+(\d+(?:[.,]\d+)?)\s*(?:pcs?|pieces|units?)?\s*(?:@|at)?\s+(\d+(?:[.,]\d{1,2})?)\s*(?:€|EUR)?\s*(?:=|total)?\s+(\d+(?:[.,]\d{1,2})?)\s*(?:€|EUR)?$/i);
      if (simple) { prefix = simple[1].trim(); quantity = numberOf(simple[2]); unitPrice = numberOf(simple[3]); lineTotal = numberOf(simple[4]); }
      else {
        const partial = line.match(/^(.*?)\s+(\d+(?:[.,]\d+)?)\s+([0-9][0-9.,]*)$/i);
        if (partial) { prefix = partial[1].trim(); quantity = numberOf(partial[2]); }
      }
    }
    if (!prefix || !(quantity > 0)) continue;
    const referenceMatch = prefix.match(/^([A-Z0-9][A-Z0-9._/-]{1,24})(?:\s+|$)/i);
    const reference = referenceMatch ? referenceMatch[1] : '';
    const description = reference ? prefix.slice(reference.length).replace(/^[\s:|/-]+/, '').trim() : prefix;
    const color = extractColor(description);
    rows.push({
      reference, description, ...color, size: extractSize(description), quantity,
      unit_price: unitPrice, line_total: lineTotal,
      currency: /€|\bEUR\b/i.test(line) ? 'EUR' : '',
      confidence: unitPrice !== null && lineTotal !== null ? 65 : 30,
      raw_text: line, source_line: line, source_page: currentPage,
      matched_item_id: null, review_status: 'unmatched',
    });
  }
  return { lines: rows, raw_text: textLines.join('\n'), text_lines: textLines };
}
function normalizeMatchText(value) {
  return String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('fr').replace(/[^a-z0-9\u3400-\u9fff]+/g, ' ').trim();
}
function matchCatalogueLines(lines = [], products = []) {
  const catalogue = Array.isArray(products) ? products : [];
  const normalizedProducts = catalogue.map(product => ({
    product,
    ids: [product.itemid, product.sku, product.barcode_id, product.barcode, product.model_reference].map(normalizeMatchText).filter(Boolean),
    name: normalizeMatchText(product.name || product.variant_parent_name || ''),
    color: normalizeMatchText(normalizeColor(product.variant_attributes?.Couleur || product.variant_value_1 || product.color || '')?.name || product.variant_attributes?.Couleur || product.variant_value_1 || product.color || ''),
    size: normalizeMatchText(product.variant_attributes?.Taille || product.variant_value_2 || product.size || ''),
    brand: normalizeMatchText(product.brand_abbreviation || product.brand_name || ''),
  }));
  return (Array.isArray(lines) ? lines : []).map(line => {
    const ref = normalizeMatchText(line.reference);
    const description = normalizeMatchText(line.description);
    const color = normalizeMatchText(line.color || line.color_source || '');
    const size = normalizeMatchText(line.size || '');
    const candidates = normalizedProducts.map(entry => {
      let score = 0, reasons = [];
      if (ref && entry.ids.includes(ref)) { score += 90; reasons.push('Référence exacte'); }
      else if (ref && entry.ids.some(id => id.startsWith(ref) || ref.startsWith(id))) { score += 68; reasons.push('Référence proche'); }
      if (color && entry.color && (entry.color === color || entry.color.includes(color) || color.includes(entry.color))) { score += 7; reasons.push('Couleur'); }
      if (size && entry.size && entry.size === size) { score += 5; reasons.push('Taille'); }
      if (score < 90 && description && entry.name && (entry.name.includes(description) || description.includes(entry.name))) { score += 8; reasons.push('Désignation'); }
      if (description && entry.brand && description.includes(entry.brand)) { score += 2; reasons.push('Marque'); }
      return { id: String(entry.product._id || entry.product.id || ''), name: entry.product.name || '', score, reasons };
    }).filter(candidate => candidate.id && candidate.score > 0).sort((a,b) => b.score-a.score).slice(0,5);
    const best = candidates[0], unambiguous = best && best.score >= 95 && (!candidates[1] || best.score > candidates[1].score);
    const duplicateCount = (Array.isArray(lines) ? lines : []).filter(other =>
      normalizeMatchText(other.reference) === ref &&
      normalizeMatchText(other.color || other.color_source || '') === color &&
      normalizeMatchText(other.size || '') === size
    ).length;
    const setLike = /ensemble|set|sportwear|sweat|pantalon|trouser|top|jacket|veste/.test(description);
    return {
      ...line,
      color: line.color || extractColor(line.description).color,
      color_hex: line.color_hex || extractColor(line.description).color_hex,
      model_group_key: ref || '',
      set_reference: setLike ? (line.set_reference || line.reference || '') : (line.set_reference || ''),
      component_type: /pantalon|trouser|pants/i.test(line.description||'') ? 'pantalon' : /top|haut|blouse|shirt/i.test(line.description||'') ? 'haut' : /veste|jacket|coat/i.test(line.description||'') ? 'veste' : '',
      duplicate_candidate_count: duplicateCount > 1 ? duplicateCount : 0,
      suggested_item_id: unambiguous ? best.id : '',
      match_confidence: best?.score || 0,
      match_reasons: best?.reasons || [],
      match_candidates: candidates,
      review_status: unambiguous ? 'suggested' : 'unmatched',
    };
  });
}
async function recognizeScannedPdf(bytes, region) {
  const bucket = String(process.env.PURCHASE_OCR_S3_BUCKET || process.env.TEXTRACT_S3_BUCKET || '').trim();
  if (!bucket) throw Object.assign(new Error('OCR des PDF scannés multi-pages : configurez PURCHASE_OCR_S3_BUCKET (bucket S3 temporaire privé) et les droits Textract/S3 du serveur.'), { status: 503 });
  const key = 'purchase-ocr/' + crypto.randomUUID() + '.pdf';
  const s3 = new S3Client({ region });
  const textract = new TextractClient({ region, maxAttempts: 2 });
  let uploaded = false;
  try {
    await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes, ContentType: 'application/pdf', ServerSideEncryption: 'AES256' }));
    uploaded = true;
    const started = await textract.send(new StartExpenseAnalysisCommand({ DocumentLocation: { S3Object: { Bucket: bucket, Name: key } } }));
    const jobId = started.JobId;
    if (!jobId) throw new Error('Textract n’a pas retourné de tâche OCR.');
    const deadline = Date.now() + 110000;
    let response, nextToken;
    do {
      if (Date.now() > deadline) throw Object.assign(new Error('Le traitement OCR multi-pages dépasse le délai autorisé. Réessayez avec un PDF plus léger.'), { status: 504 });
      await new Promise(resolve => setTimeout(resolve, 1800));
      response = await textract.send(new GetExpenseAnalysisCommand({ JobId: jobId, ...(nextToken ? { NextToken: nextToken } : {}) }));
      if (response.JobStatus === 'FAILED') throw Object.assign(new Error(response.StatusMessage || 'Textract n’a pas pu analyser le PDF scanné.'), { status: 422 });
      if (response.JobStatus === 'SUCCEEDED') {
        // First response carries all first-page metadata; subsequent tokens are appended below.
        break;
      }
    } while (response.JobStatus === 'IN_PROGRESS');
    const pages = [...(response?.ExpenseDocuments || [])];
    let blocks = [...(response?.Blocks || [])];
    nextToken = response?.NextToken;
    while (nextToken) {
      const page = await textract.send(new GetExpenseAnalysisCommand({ JobId: jobId, NextToken: nextToken }));
      pages.push(...(page.ExpenseDocuments || [])); blocks.push(...(page.Blocks || [])); nextToken = page.NextToken;
    }
    return { ExpenseDocuments: pages, Blocks: blocks };
  } finally {
    if (uploaded) await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })).catch(() => {});
  }
}
function detectDocumentType(text) {
  const value = String(text || '').toLocaleLowerCase('fr');
  if (/bon\s+de\s+livraison|delivery\s+note|livraison\s+n[°o]|送货单|出货单/i.test(value)) return 'delivery_note';
  if (/bon\s+de\s+commande|purchase\s+order|order\s+n[°o]|采购订单|订货单/i.test(value)) return 'purchase_order';
  if (/facture|invoice|bill\s+to|发票/i.test(value)) return 'invoice';
  return 'unknown';
}
function reconcile(lines, declaredTotal, declaredQuantity) {
  const priced = lines.filter((line) => Number.isFinite(line.line_total));
  const computedTotal = priced.length ? round2(priced.reduce((sum, line) => sum + line.line_total, 0)) : null;
  const computedQuantity = lines.reduce((sum, line) => sum + (Number(line.quantity) || 0), 0);
  return {
    computed_line_total: computedTotal, declared_total: declaredTotal,
    total_difference: declaredTotal !== null && computedTotal !== null ? round2(computedTotal - declaredTotal) : null,
    computed_quantity: computedQuantity || null, declared_quantity: declaredQuantity,
    quantity_difference: declaredQuantity !== null && computedQuantity ? round2(computedQuantity - declaredQuantity) : null,
    has_discrepancy: (declaredTotal !== null && computedTotal !== null && Math.abs(computedTotal - declaredTotal) > 0.01) ||
      (declaredQuantity !== null && computedQuantity && Math.abs(computedQuantity - declaredQuantity) > 0.001),
  };
}

async function recognizeImageWithBedrock(bytes, mimeType) {
  const modelId = String(process.env.PURCHASE_OCR_VISION_MODEL_ID || '').trim();
  if (!modelId) return null;
  const { BedrockRuntimeClient, ConverseCommand } = require('@aws-sdk/client-bedrock-runtime');
  const client = new BedrockRuntimeClient({ region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION, maxAttempts: 2 });
  const format = mimeType === 'image/png' ? 'png' : 'jpeg';
  const mediaBlock = mimeType === 'application/pdf' ? { document: { format: 'pdf', name: 'supplier-document', source: { bytes } } } : { image: { format, source: { bytes } } };
  const prompt = [
    'Extract a fashion wholesaler purchase order, delivery note, or invoice.',
    'The document may contain French, Spanish, Turkish, simplified/traditional Chinese, mixed languages, and handwriting.',
    'Return ONLY JSON with keys document_type, supplier_name, document_reference, document_date, currency, declared_total, declared_quantity, lines.',
    'Each line must contain reference, description, color_original, color_normalized, size, quantity, unit_price, line_total, confidence.',
    'Never invent numbers. Unknown quantity, unit_price, or line_total must be null. Preserve original Chinese colour text.',
    'Allowed document_type values: purchase_order, delivery_note, invoice, unknown.',
  ].join('\n');
  const response = await client.send(new ConverseCommand({
    modelId,
    inferenceConfig: { maxTokens: 6000, temperature: 0 },
    messages: [{ role: 'user', content: [{ text: prompt }, mediaBlock] }],
  }), { abortSignal: AbortSignal.timeout(60000) });
  const output = (response.output?.message?.content || []).filter(part => part.text).map(part => part.text).join('\n');
  const clean = output.trim();
  const start = clean.indexOf('{'), end = clean.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('Le moteur visuel n’a pas retourné de JSON exploitable.');
  const parsed = JSON.parse(clean.slice(start, end + 1));
  const lines = (Array.isArray(parsed.lines) ? parsed.lines : []).slice(0, 500).map(line => {
    const color = normalizeColor(line.color_normalized || line.color_original || line.description || '');
    return {
      reference: String(line.reference || '').trim(),
      description: String(line.description || '').trim(),
      color: color?.name || String(line.color_normalized || ''),
      color_hex: color?.hex || '',
      color_source: String(line.color_original || '').slice(0, 120),
      size: String(line.size || extractSize(line.description) || '').trim(),
      quantity: numberOf(line.quantity),
      unit_price: numberOf(line.unit_price),
      line_total: numberOf(line.line_total),
      currency: String(parsed.currency || '').slice(0, 8),
      confidence: Math.max(0, Math.min(100, Number(line.confidence) || 55)),
      raw_text: String(line.description || ''),
      matched_item_id: null,
      review_status: 'unmatched',
    };
  });
  return {
    document_type: ['purchase_order', 'delivery_note', 'invoice'].includes(parsed.document_type) ? parsed.document_type : 'unknown',
    supplier_name: String(parsed.supplier_name || ''),
    document_reference: String(parsed.document_reference || ''),
    document_date: String(parsed.document_date || ''),
    currency: String(parsed.currency || ''),
    declared_total: numberOf(parsed.declared_total),
    declared_quantity: numberOf(parsed.declared_quantity),
    lines,
    reconciliation: reconcile(lines, numberOf(parsed.declared_total), numberOf(parsed.declared_quantity)),
    raw_text: output.slice(0, 30000),
    source_mime_type: mimeType,
    review_required: true,
    stock_updated: false,
    recognition_provider: 'bedrock-vision',
    message: lines.length ? 'Reconnaissance visuelle multilingue terminée. Vérifiez les lignes.' : 'Aucune ligne fiable détectée; saisie manuelle nécessaire.',
  };
}

function findPaddleWorker() {
  const path = require('path'), fs = require('fs');
  const roots = [];
  if (process.resourcesPath) roots.push(path.join(process.resourcesPath, 'paddleocr-runtime'));
  roots.push(path.resolve(__dirname, '../../../../builds/paddleocr-runtime'));
  const executable = process.platform === 'win32' ? 'paddleocr-worker.exe' : 'paddleocr-worker';
  for (const root of roots) {
    const candidate = path.join(root, executable);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

async function recognizeWithPaddleOcr(images) {
  const workerPath = findPaddleWorker();
  if (!workerPath) return null;
  const { spawn } = require('child_process');
  const payload = JSON.stringify({ images: images.map(image => Buffer.from(image).toString('base64')) });
  return new Promise((resolve, reject) => {
    const child = spawn(workerPath, ['--ocr'], {
      windowsHide: true,
      env: { ...process.env, PADDLE_PDX_CACHE_HOME: require('path').join(require('path').dirname(workerPath), 'models') },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '', settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(Object.assign(new Error('Le moteur PaddleOCR a dépassé le délai de traitement.'), { status: 504 }));
    }, 300000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk.slice(0, 4000); });
    child.on('error', error => {
      if (settled) return;
      settled = true; clearTimeout(timeout); reject(error);
    });
    child.on('close', code => {
      if (settled) return;
      settled = true; clearTimeout(timeout);
      if (code !== 0) return reject(new Error('PaddleOCR a échoué: ' + stderr.slice(-2000)));
      try {
        const result = JSON.parse(stdout.trim());
        if (!Array.isArray(result.pages)) throw new Error('Réponse PaddleOCR invalide.');
        resolve(result);
      } catch (error) {
        reject(new Error('Réponse PaddleOCR illisible: ' + error.message));
      }
    });
    child.stdin.end(payload);
  });
}

async function recognizeLocalText(imageBytes) {
  const paddle = await recognizeWithPaddleOcr([imageBytes]);
  if (paddle?.pages?.[0]) return { text: String(paddle.pages[0].text || '').trim(), provider: 'paddleocr-ppocrv6-ppocrv5', ocrLines: (paddle.pages[0].lines || []).map(line => ({ ...line, page_index: 1 })) };
  let worker;
  try {
    const { createWorker, OEM } = require('tesseract.js');
    const path = require('path');
    let tesseractRoot = path.dirname(require.resolve('tesseract.js'));
    while (tesseractRoot !== path.dirname(tesseractRoot) && !require('fs').existsSync(path.join(tesseractRoot, 'package.json'))) {
      tesseractRoot = path.dirname(tesseractRoot);
    }
    worker = await createWorker('eng+fra+chi_sim+chi_tra+ara', OEM.LSTM_ONLY, {
      langPath: path.join(tesseractRoot, 'lang-data'), gzip: true, logger: () => {}, cacheMethod: 'write',
    });
    const result = await worker.recognize(imageBytes, {}, { text: true });
    return { text: String(result?.data?.text || '').trim(), provider: 'local-tesseract-fallback', ocrLines: [] };
  } finally {
    if (worker) await worker.terminate().catch(() => {});
  }
}

async function recognizeScannedPdfLocally(bytes) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const { createCanvas } = require('@napi-rs/canvas');
  const document = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: true }).promise;
  const pageImages = [];
  try {
    if (document.numPages > 40) throw Object.assign(new Error('PDF trop volumineux : 40 pages maximum par import.'), { status: 400 });
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      const viewport = page.getViewport({ scale: 2 });
      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
      pageImages.push(canvas.toBuffer('image/png'));
      page.cleanup();
    }
    const paddle = await recognizeWithPaddleOcr(pageImages);
    if (paddle) return {
      text: paddle.pages.map((page, index) => '[PAGE ' + (index + 1) + ']\n' + (page.text || '')).join('\n'),
      pages: document.numPages,
      provider: 'paddleocr-ppocrv6-ppocrv5',
      ocrLines: paddle.pages.flatMap((page, index) => (page.lines || []).map(line => ({ ...line, page_index: index + 1 }))),
    };
    const fallback = [];
    for (const image of pageImages) fallback.push(await recognizeLocalText(image));
    return { text: fallback.map(page => page.text).filter(Boolean).join('\n'), pages: document.numPages, provider: 'local-tesseract-fallback', ocrLines: fallback.flatMap(page => page.ocrLines || []) };
  } finally {
    await document.destroy().catch(() => {});
  }
}
async function recognizeDocument(dataUrl, options = {}) {
  const { bytes, mimeType } = decodeDocument(dataUrl);
  if (options.geminiApiKey) {
    const vision = await localDocumentUnderstanding.extractDocumentWithGemini({
      bytes, mimeType, apiKey: options.geminiApiKey,
      knownBrands: options.knownBrands || [], knownReferences: options.knownReferences || [],
      model: options.geminiModel || process.env.SAMARINA_ARRIVAL_GEMINI_MODEL || 'gemini-3.8-flash',
    });
    if (vision) {
      const currency = String(vision.currency || '').toUpperCase();
      const lines = vision.lines.map(line => {
        const color = normalizeColor(line.color_normalized || line.color_original || '');
        return {
          reference: line.reference || '', description: line.description || '',
          garment_type: line.garment_type || '', brand: line.brand || '',
          color: color?.name || line.color_normalized || '', color_hex: color?.hex || '',
          color_source: line.color_original || '', color_original: line.color_original || '',
          size: line.size || '', quantity: line.quantity, quantity_evidence: line.quantity_evidence || '',
          unit_price: line.unit_price, unit_price_evidence: line.unit_price_evidence || '',
          line_total: line.line_total, line_total_evidence: line.line_total_evidence || '', currency: line.currency || currency,
          confidence: line.confidence, source_page: line.source_page,
          source_line: line.evidence_quote || '', raw_text: line.evidence_quote || '',
          evidence: { quote: line.evidence_quote || '', quantity: line.quantity_evidence || '', unit_price: line.unit_price_evidence || '', line_total: line.line_total_evidence || '', page: line.source_page, valid: line.evidence_valid === true },
          matched_item_id: null, review_status: 'unmatched',
        };
      });
      const reconciliation = reconcile(lines, vision.declared_total, vision.declared_quantity);
      return {
        document_type: vision.document_type || 'unknown',
        supplier_name: vision.supplier_name || '',
        document_reference: vision.document_reference || '',
        document_date: vision.document_date || '',
        currency, declared_total: vision.declared_total, declared_quantity: vision.declared_quantity,
        lines, reconciliation, raw_text: '',
        source_mime_type: mimeType, review_required: true, stock_updated: false,
        recognition_provider: vision.provider, local_ai_used: false, gemini_vision_used: true,
        pages_processed: Math.max(1, ...lines.map(line => Number(line.source_page) || 1)),
        ocr_languages: ['Chinese simplified', 'Chinese traditional', 'French', 'Spanish', 'Turkish', 'Arabic', 'English'],
        ocr_lines: [],
        message: lines.length
          ? 'Analyse visuelle Gemini terminée sur le document original. Vérifiez les lignes, preuves et écarts avant réception.'
          : 'Gemini a lu le document mais n’a identifié aucune ligne article fiable. Aucun champ inventé et aucun stock modifié.',
      };
    }
    throw new Error('Gemini n’a renvoyé aucune extraction structurée. Aucun repli silencieux vers une extraction OCR incomplète.');
  }
  let rawText = '', pagesProcessed = 1, parsed, recognitionProvider = 'native-pdf-text', ocrLines = [];
  if (mimeType === 'application/pdf') {
    let parser;
    try {
      const { PDFParse } = require('pdf-parse');
      parser = new PDFParse({ data: bytes });
      const result = await parser.getText();
      rawText = String(result?.text || '');
    } catch (_) {
      rawText = '';
    } finally {
      if (parser?.destroy) await parser.destroy().catch(() => {});
    }
    parsed = parsePdfText(rawText);
    if (!rawText.trim() || !parsed.lines.length) {
      const local = await recognizeScannedPdfLocally(bytes);
      rawText = local.text;
      pagesProcessed = local.pages;
      recognitionProvider = local.provider;
      ocrLines = local.ocrLines || [];
      parsed = parsePdfText(rawText);
    }
  } else {
    const local = await recognizeLocalText(bytes);
    rawText = local.text;
    recognitionProvider = local.provider;
    ocrLines = local.ocrLines || [];
    parsed = parsePdfText(rawText);
  }
  const semantic = await localDocumentUnderstanding.extractDocument({ text: rawText, ocrLines });
  const semanticLines = Array.isArray(semantic?.lines) ? semantic.lines : [];
  const currencyFromText = /€|\bEUR\b/i.test(rawText) ? 'EUR'
    : /₺|\bTRY\b|\bTL\b/i.test(rawText) ? 'TRY'
      : /\bDZD\b|\bDA\b/i.test(rawText) ? 'DZD' : '';
  const currency = String(semantic?.currency || currencyFromText || '').toUpperCase();
  const extractedLines = semanticLines.length ? semanticLines.map(line => {
    const color = normalizeColor(line.color_normalized || line.color_original || line.description || '');
    return {
      reference: line.reference || '', description: line.description || '',
      garment_type: line.garment_type || '', brand: line.brand || '',
      color: color?.name || line.color_normalized || '', color_hex: color?.hex || '',
      color_source: line.color_original || '', color_original: line.color_original || '',
      size: line.size || '', quantity: line.quantity, unit_price: line.unit_price,
      line_total: line.line_total, currency: line.currency || currency,
      confidence: line.confidence, source_page: line.source_page,
      source_line: line.evidence_quote || '', raw_text: line.evidence_quote || '',
      evidence: { quote: line.evidence_quote || '', page: line.source_page, valid: line.evidence_valid === true },
      matched_item_id: null, review_status: 'unmatched',
    };
  }) : parsed.lines;
  const summary = parsed.summary || {};
  const value = (...keys) => { for (const key of keys) if (summary[key]?.value) return summary[key].value; return ''; };
  const totalMatch = rawText.match(/(?:TOTAL\s+(?:TO\s+PAY|A\s+PAYER|PAYABLE)|TOTAL\s+AMOUNT|TOTAL\s+HORS\s+TVA|TOTAL\s*\/\s*BALANCE|BALANCE)\D{0,24}([0-9][0-9\s.,]*)\s*(?:€|EUR)?/i);
  const quantityMatch = rawText.match(/(?:QUANTIT[EÉ]\s+TOTALE|TOTAL\s+QUANTITY)\D{0,12}([0-9][0-9\s.,]*)/i);
  const dateMatch = rawText.match(/\b(\d{1,2}[/. -]\d{1,2}[/. -]\d{4})\b/);
  const referenceMatch = rawText.match(/\b(?:commande|order|livraison|facture|invoice)\s*(?:n[°o]|no\.?|number)?\s*[:#-]?\s*([A-Z0-9][A-Z0-9/-]*)/i);
  const declaredTotal = semantic?.declared_total ?? numberOf(value('TOTAL', 'AMOUNT_DUE', 'INVOICE_TOTAL')) ?? numberOf(totalMatch?.[1]);
  const declaredQuantity = semantic?.declared_quantity ?? numberOf(value('TOTAL_QUANTITY', 'QUANTITY')) ?? numberOf(quantityMatch?.[1]);
  const reconciliation = reconcile(extractedLines, declaredTotal, declaredQuantity);
  return {
    document_type: semantic?.document_type && semantic.document_type !== 'unknown' ? semantic.document_type : detectDocumentType(rawText),
    supplier_name: semantic?.supplier_name || value('VENDOR_NAME', 'SUPPLIER_NAME') || (rawText.match(/(?:供应商|供货商|supplier|fournisseur)\s*[:：]?\s*([^\n]+)/i)?.[1] || '').trim(),
    document_reference: semantic?.document_reference || value('INVOICE_RECEIPT_ID', 'RECEIPT_ID', 'ORDER_NUMBER') || referenceMatch?.[1] || '',
    document_date: semantic?.document_date || value('INVOICE_RECEIPT_DATE', 'DATE') || dateMatch?.[1] || '',
    currency: currency || String(value('CURRENCY') || '').toUpperCase(),
    declared_total: declaredTotal, declared_quantity: declaredQuantity, lines: extractedLines, reconciliation,
    raw_text: rawText.slice(0, 30000), source_mime_type: mimeType, review_required: true, stock_updated: false,
    recognition_provider: semantic?.provider || recognitionProvider, local_ai_used: !!semantic,
    pages_processed: pagesProcessed,
    ocr_languages: ['Chinese simplified', 'Chinese traditional', 'French', 'Spanish', 'Turkish', 'Arabic', 'English'],
    ocr_lines: ocrLines,
    message: extractedLines.length
      ? (semantic ? 'OCR et analyse sémantique locale terminés. Vérifiez les lignes et les preuves.' : 'OCR local terminé. Vérifiez chaque ligne et les écarts avant toute réception.')
      : 'Le document a été lu, mais aucune ligne fiable n’a été extraite automatiquement. Les champs inconnus restent à confirmer.',
  };
}
module.exports = { recognizeDocument, decodeDocument, parseTextract, parsePdfText, detectDocumentType, reconcile, normalizeColor, extractColor, extractSize, COLOR_ALIASES, matchCatalogueLines, recognizeImageWithBedrock };
