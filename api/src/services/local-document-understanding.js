'use strict';
const { parseAmount } = require('./arrival-intelligence');
const DOCUMENT_TYPES = ['invoice', 'delivery_note', 'purchase_order', 'proforma', 'unknown'];
const OUTPUT_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    document_type: { type: 'string', enum: DOCUMENT_TYPES },
    supplier_name: { type: ['string', 'null'] },
    document_reference: { type: ['string', 'null'] },
    document_date: { type: ['string', 'null'] },
    currency: { type: ['string', 'null'] },
    declared_total: { type: ['number', 'null'] },
    declared_quantity: { type: ['number', 'null'] },
    lines: { type: 'array', items: {
      type: 'object', additionalProperties: false,
      properties: {
        reference: { type: ['string', 'null'] }, description: { type: ['string', 'null'] },
        garment_type: { type: ['string', 'null'] }, brand: { type: ['string', 'null'] },
        color_original: { type: ['string', 'null'] }, color_normalized: { type: ['string', 'null'] },
        size: { type: ['string', 'null'] }, quantity: { type: ['number', 'null'] },
        quantity_evidence: { type: ['string', 'null'] },
        unit_price: { type: ['number', 'null'] }, unit_price_evidence: { type: ['string', 'null'] },
        line_total: { type: ['number', 'null'] }, line_total_evidence: { type: ['string', 'null'] },
        currency: { type: ['string', 'null'] }, confidence: { type: 'number' },
        source_page: { type: ['integer', 'null'] }, evidence_quote: { type: ['string', 'null'] },
      },
      required: ['reference','description','garment_type','brand','color_original','color_normalized','size','quantity','quantity_evidence','unit_price','unit_price_evidence','line_total','line_total_evidence','currency','confidence','source_page','evidence_quote'],
    }},
  },
  required: ['document_type','supplier_name','document_reference','document_date','currency','declared_total','declared_quantity','lines'],
};
function normalizeEvidence(value) {
  return String(value || '').normalize('NFKC').toLocaleLowerCase('fr')
    .replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
}
function evidenceNumbers(value) {
  return (String(value || '').match(/\d[\d.,]*\d|\d/g) || []).map(parseAmount).filter(Number.isFinite);
}
function supportedNumber(value, numbers, tolerance = 0.011) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  const number = Number(value);
  return numbers.some(candidate => Math.abs(candidate - number) <= tolerance) ? number : null;
}
function normalizeExtractedLine(line = {}, rawText = '', { allowVisualEvidence = false, strictFieldEvidence = false } = {}) {
  const quote = String(line.evidence_quote || '').trim().slice(0, 500);
  const quoteKey = normalizeEvidence(quote), textKey = normalizeEvidence(rawText);
  const evidenceValid = quoteKey.length >= 5 && (textKey.includes(quoteKey) || allowVisualEvidence);
  const rowNumbers = evidenceValid ? evidenceNumbers(quote) : [];
  const quantityEvidence = String(line.quantity_evidence || '').trim().slice(0, 100);
  const unitPriceEvidence = String(line.unit_price_evidence || '').trim().slice(0, 100);
  const lineTotalEvidence = String(line.line_total_evidence || '').trim().slice(0, 100);
  const quantityEvidenceValid = !strictFieldEvidence || (quantityEvidence && quoteKey.includes(normalizeEvidence(quantityEvidence)));
  const unitPriceEvidenceValid = !strictFieldEvidence || (unitPriceEvidence && quoteKey.includes(normalizeEvidence(unitPriceEvidence)));
  const lineTotalEvidenceValid = !strictFieldEvidence || (lineTotalEvidence && quoteKey.includes(normalizeEvidence(lineTotalEvidence)));
  const quantityNumbers = strictFieldEvidence && quantityEvidenceValid ? evidenceNumbers(quantityEvidence) : strictFieldEvidence ? [] : rowNumbers;
  const unitPriceNumbers = strictFieldEvidence && unitPriceEvidenceValid ? evidenceNumbers(unitPriceEvidence) : strictFieldEvidence ? [] : rowNumbers;
  const lineTotalNumbers = strictFieldEvidence && lineTotalEvidenceValid ? evidenceNumbers(lineTotalEvidence) : strictFieldEvidence ? [] : rowNumbers;
  const quantity = evidenceValid ? supportedNumber(line.quantity, quantityNumbers, 0.001) : null;
  const unitPrice = evidenceValid ? supportedNumber(line.unit_price, unitPriceNumbers, 0.011) : null;
  const lineTotal = evidenceValid ? supportedNumber(line.line_total, lineTotalNumbers, 0.011) : null;
  const numericEvidenceValid = evidenceValid
    && (line.quantity == null || quantity !== null)
    && (line.unit_price == null || unitPrice !== null)
    && (line.line_total == null || lineTotal !== null);
  return {
    reference: String(line.reference || '').trim(),
    description: String(line.description || '').trim(),
    garment_type: String(line.garment_type || '').trim(),
    brand: String(line.brand || '').trim(),
    color_original: String(line.color_original || '').trim(),
    color_normalized: String(line.color_normalized || '').trim(),
    size: String(line.size || '').trim(),
    quantity, quantity_evidence: quantityEvidence,
    unit_price: unitPrice, unit_price_evidence: unitPriceEvidence,
    line_total: lineTotal, line_total_evidence: lineTotalEvidence,
    currency: String(line.currency || '').trim().toUpperCase(),
    confidence: numericEvidenceValid ? Math.max(0, Math.min(100, Number(line.confidence) || 0)) : 0,
    source_page: Number.isInteger(Number(line.source_page)) && Number(line.source_page) > 0 ? Number(line.source_page) : null,
    evidence_quote: quote, evidence_valid: evidenceValid,
  };
}
async function extractDocument({
  text = '', ocrLines = [], images = [],
  model = process.env.SAMARINA_LOCAL_AI_MODEL || 'qwen3.5:2b',
  visionModel = process.env.SAMARINA_LOCAL_VISION_MODEL || 'qwen2.5vl:3b',
  endpoint = process.env.SAMARINA_LOCAL_AI_URL || 'http://127.0.0.1:11434/api/chat',
  fetchImpl = globalThis.fetch,
} = {}) {
  const rawText = String(text || '').slice(0, 45000);
  const sourceImages = (Array.isArray(images) ? images : []).filter(image => Buffer.isBuffer(image?.bytes) && /^image\/(jpeg|png|webp)$/i.test(image.mimeType || '')).slice(0, 12);
  if ((!rawText.trim() && !sourceImages.length) || typeof fetchImpl !== 'function') return null;
  const selectedModel = sourceImages.length ? visionModel : model;
  const visualLines = (Array.isArray(ocrLines) ? ocrLines : []).slice(0, 600).map(line => ({
    page: Number(line.page_index || line.source_page || 1),
    x: Number.isFinite(Number(line.x)) ? Number(line.x) : null,
    y: Number.isFinite(Number(line.y)) ? Number(line.y) : null,
    text: String(line.text || '').slice(0, 240),
  }));
  const prompt = [
    'Extract purchasing line items from fashion and footwear supplier documents.',
    'Documents may be invoices, purchase orders, delivery notes, proformas, scans or photos.',
    'Languages may be French, Spanish, Turkish, simplified/traditional Chinese, Arabic and English.',
    'Return only the JSON object required by the supplied schema.',
    'Never invent or calculate missing quantities, prices, references, brands or colours.',
    'Unknown numbers must be null. Preserve original colour wording including Chinese characters.',
    'Separate garment type, brand, model reference, colour and size.',
    'Do not treat totals, balances, taxes, shipping or running totals as unit prices.',
    'Do not merge separate top and bottom components unless the document explicitly identifies a set.',
    'For every line copy an exact evidence_quote from the OCR text or visible source image and source_page when available.',
    'When source page images are attached, inspect the original visual layout and table columns. Use OCR text as a cross-check, not as the sole source. Never assume that the closest number is the unit price.',
    '', 'DOCUMENT OCR TEXT:', rawText, '',
    'OCR POSITIONAL LINES:', JSON.stringify(visualLines),
  ].join('\n');
  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: selectedModel, stream: false, keep_alive: '5m', format: OUTPUT_SCHEMA,
        options: { temperature: 0, num_ctx: 8192 },
        messages: [
          { role: 'system', content: 'Extract only facts supported by the supplied document. Never guess missing numeric values.' },
          { role: 'user', content: sourceImages.length ? { text: prompt, images: sourceImages.map(image => image.bytes.toString('base64')) } : prompt },
        ],
      }),
      signal: AbortSignal.timeout(120000),
    });
    if (!response || !response.ok) return null;
    const payload = await response.json(), modelContent = payload?.message?.content;
    if (typeof modelContent !== 'string' || !modelContent.trim()) return null;
    const parsed = JSON.parse(modelContent);
    if (!parsed || !Array.isArray(parsed.lines)) return null;
    return {
      provider: 'local-ollama-' + selectedModel,
      document_type: DOCUMENT_TYPES.includes(parsed.document_type) ? parsed.document_type : 'unknown',
      supplier_name: String(parsed.supplier_name || '').trim(),
      document_reference: String(parsed.document_reference || '').trim(),
      document_date: String(parsed.document_date || '').trim(),
      currency: String(parsed.currency || '').trim().toUpperCase(),
      declared_total: parseAmount(parsed.declared_total),
      declared_quantity: parseAmount(parsed.declared_quantity),
      lines: parsed.lines.slice(0, 500).map(line => normalizeExtractedLine(line, rawText)),
    };
  } catch (_) {
    return null;
  }
}


module.exports = { OUTPUT_SCHEMA, normalizeEvidence, evidenceNumbers, normalizeExtractedLine, extractDocument };
