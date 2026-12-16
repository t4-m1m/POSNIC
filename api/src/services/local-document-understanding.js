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
  text = '', ocrLines = [],
  model = process.env.SAMARINA_LOCAL_AI_MODEL || 'qwen3.5:2b',
  endpoint = process.env.SAMARINA_LOCAL_AI_URL || 'http://127.0.0.1:11434/api/chat',
  fetchImpl = globalThis.fetch,
} = {}) {
  const rawText = String(text || '').slice(0, 45000);
  if (!rawText.trim() || typeof fetchImpl !== 'function') return null;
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
    'For every line copy an exact evidence_quote from the OCR text and source_page when available.',
    '', 'DOCUMENT OCR TEXT:', rawText, '',
    'OCR POSITIONAL LINES:', JSON.stringify(visualLines),
  ].join('\n');
  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model, stream: false, keep_alive: '5m', format: OUTPUT_SCHEMA,
        options: { temperature: 0, num_ctx: 8192 },
        messages: [
          { role: 'system', content: 'Extract only facts supported by the supplied document. Never guess missing numeric values.' },
          { role: 'user', content: prompt },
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
      provider: 'local-ollama-' + model,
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

async function extractDocumentWithGemini({
  bytes, mimeType, apiKey, knownBrands = [], knownReferences = [],
  model = process.env.SAMARINA_ARRIVAL_GEMINI_MODEL || 'gemini-3.8-flash',
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!apiKey || !bytes || !Buffer.isBuffer(bytes) || typeof fetchImpl !== 'function') return null;
  const allowed = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp']);
  if (!allowed.has(mimeType)) throw new Error('Format non pris en charge par Gemini : ' + mimeType);
  if (bytes.length > 20 * 1024 * 1024) throw new Error('Document trop volumineux pour l’analyse Gemini directe (20 Mo max).');
  const prompt = [
    'You are the purchasing-document vision engine for a fashion and footwear boutique POS.',
    'Inspect the ORIGINAL document image/PDF visually. Do not rely on OCR assumptions. Read the table grid, column headers, row alignment, symbols, decimal separators, and colour text.',
    'Extract every distinct purchasable article line, not supplier headers, subtotals, tax, freight, payment terms, or totals.',
    'For each line identify garment_type, brand, model/article reference, original colour exactly as printed (including Chinese), normalized colour in French, size if present, quantity, unit purchase price, line total, and currency.',
    'Distinguish quantity from pack size, cartons, pieces-per-pack and size breakdown. If a row has colour/size breakdowns, emit one line per distinct colour/size quantity and preserve the same model reference.',
    'Never mistake line total for unit price. Check quantity × unit price against line total when all three are printed; if they conflict, keep the printed values and flag the discrepancy in notes.',
    'For each numeric field return a separate field-specific evidence string: quantity_evidence, unit_price_evidence, line_total_evidence. Each must quote only the exact printed value and its nearby column label/unit, not the whole row. Do not reuse the article reference or size as quantity/price evidence.',
    'Do not infer EUR merely because the supplier is foreign. Use the printed currency symbol/code. Preserve unit prices in EUR when explicitly marked EUR/€.',
    'Read model/reference separately from brand and garment type. Do not invent article references from row numbers, invoice numbers, EANs, page numbers or sequence numbers.',
    'Use exact source evidence: evidence_quote must be a short verbatim excerpt from the corresponding item row including its reference and the numeric quantity/price values. source_page is the visible PDF page number (1-based).',
    'If a field is not legible or not explicitly supported, return null or empty string. Do not guess. Keep all visible rows, including rows with some unknown fields.',
    'KNOWN BRAND CATALOGUE (match exact brand name and abbreviation where supported; never force a wrong match): ' + JSON.stringify((Array.isArray(knownBrands) ? knownBrands : []).slice(0, 300)),
    'KNOWN ARTICLE REFERENCES (use these to recognize existing items only when the printed reference matches; do not substitute a similar reference): ' + JSON.stringify((Array.isArray(knownReferences) ? knownReferences : []).slice(0, 1200)),
    'Classify document_type as invoice, delivery_note, purchase_order, proforma or unknown. Keep supplier and document references separate from article references.',
    'Return only JSON matching the schema. No markdown.',
  ].join('\n');
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent';
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [
        { inlineData: { mimeType, data: bytes.toString('base64') } },
        { text: prompt },
      ] }],
      generationConfig: {
        temperature: 0,
        responseMimeType: 'application/json',
        responseJsonSchema: OUTPUT_SCHEMA,
        maxOutputTokens: 24000,
      },
    }),
    signal: AbortSignal.timeout(180000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = String(payload?.error?.message || response.statusText || 'Gemini API error').slice(0, 500);
    const error = new Error('Gemini (' + response.status + ') : ' + detail);
    error.status = response.status === 429 ? 429 : response.status === 401 || response.status === 403 ? 400 : 502;
    throw error;
  }
  const candidate = payload?.candidates?.[0];
  if (candidate?.finishReason === 'MAX_TOKENS') throw new Error('Gemini a tronqué la réponse : réduisez le nombre de pages ou divisez le document.');
  const content = (candidate?.content?.parts || []).map(part => part.text || '').join('').trim();
  if (!content) throw new Error('Gemini a répondu sans contenu exploitable. Le document doit être réessayé.');
  let parsed;
  try { parsed = JSON.parse(content); } catch (_) { throw new Error('Gemini a renvoyé un JSON invalide. Aucun article n’a été créé.'); }
  if (!parsed || !Array.isArray(parsed.lines)) throw new Error('La réponse Gemini ne contient pas de lignes d’articles.');
  const lines = parsed.lines.slice(0, 500).map(line => normalizeExtractedLine(line, '', { allowVisualEvidence: true, strictFieldEvidence: true }));
  return {
    provider: 'gemini-vision-' + model,
    document_type: DOCUMENT_TYPES.includes(parsed.document_type) ? parsed.document_type : 'unknown',
    supplier_name: String(parsed.supplier_name || '').trim(),
    document_reference: String(parsed.document_reference || '').trim(),
    document_date: String(parsed.document_date || '').trim(),
    currency: String(parsed.currency || '').trim().toUpperCase(),
    declared_total: parseAmount(parsed.declared_total),
    declared_quantity: parseAmount(parsed.declared_quantity),
    lines,
    raw_model_output: undefined,
  };
}

module.exports = { OUTPUT_SCHEMA, normalizeEvidence, evidenceNumbers, normalizeExtractedLine, extractDocument, extractDocumentWithGemini };
