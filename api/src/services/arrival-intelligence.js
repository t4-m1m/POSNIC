'use strict';

/**
 * Arrival Intelligence: deterministic normalization and reconciliation after OCR.
 * This module never writes catalogue records or stock. It prepares a reviewable,
 * evidence-backed batch; the existing receiving transaction remains the only
 * place allowed to commit inventory.
 */
const DOCUMENT_TYPES = new Set(['invoice', 'delivery_note', 'purchase_order', 'proforma', 'unknown']);
const round = (value, places = 2) => Math.round((Number(value) + Number.EPSILON) * (10 ** places)) / (10 ** places);

function parseAmount(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  let s = String(value).normalize('NFKC').replace(/[\s\u00a0€$₺]/g, '').replace(/[^\d,.-]/g, '');
  if (!s || !/\d/.test(s)) return null;
  const comma = s.lastIndexOf(','), dot = s.lastIndexOf('.');
  if (comma >= 0 && dot >= 0) s = comma > dot ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (comma >= 0) {
    const decimals = s.length - comma - 1;
    s = decimals > 0 && decimals <= 2 ? s.replace(',', '.') : s.replace(/,/g, '');
  } else if (dot >= 0 && s.length - dot - 1 > 2) s = s.replace(/\./g, '');
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}
function normalizeText(value) {
  return String(value || '').normalize('NFKC').normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('fr')
    .replace(/[^a-z0-9\u3400-\u9fff]+/g, ' ').trim();
}
function clean(value, max = 160) { return String(value ?? '').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max); }
function normalizeLine(line = {}, document = {}) {
  const quantity = parseAmount(line.quantity ?? line.qty ?? line.received_quantity);
  const unitPrice = parseAmount(line.unit_price ?? line.unitPrice ?? line.buying_price);
  const lineTotal = parseAmount(line.line_total ?? line.total ?? line.amount);
  const confidence = Math.max(0, Math.min(100, Number(line.confidence) || 0));
  const colorOriginal = clean(line.color_original || line.color_source || line.color || '');
  return {
    source_document_id: clean(line.source_document_id || document.id || ''),
    source_document_type: DOCUMENT_TYPES.has(document.type) ? document.type : 'unknown',
    source_page: Number.isInteger(Number(line.source_page ?? line.page)) ? Number(line.source_page ?? line.page) : null,
    source_line: clean(line.source_line || line.raw_text || line.description || '', 500),
    reference: clean(line.reference || line.sku || line.model_reference || '', 80),
    description: clean(line.description || line.name || '', 240),
    garment_type: clean(line.garment_type || line.article_type || inferGarmentType(line.description || line.name || ''), 80),
    brand: clean(line.brand || document.brand || '', 100),
    color_original: colorOriginal,
    color: clean(line.color_normalized || line.normalized_color || line.color || '', 80),
    size: clean(line.size || '', 32),
    quantity,
    unit_price: unitPrice,
    line_total: lineTotal,
    currency: clean(line.currency || document.currency || '', 8).toUpperCase(),
    confidence,
    evidence: line.evidence && typeof line.evidence === 'object' ? line.evidence : {},
    flags: [],
  };
}
function lineKey(line) {
  const ref = normalizeText(line.reference);
  const desc = normalizeText(line.description);
  const colour = normalizeText(line.color_original || line.color);
  const size = normalizeText(line.size);
  return [ref || desc, colour, size].join('|');
}
function inferGarmentType(value) {
  const text = normalizeText(value);
  const rules = [
    ['DRESS', /\b(dress|robe|vestido|elbise)\b|连衣裙|裙子/],
    ['SKIRT', /\b(skirt|jupe|falda|etek)\b|半身裙/],
    ['PANTS', /\b(pants|trousers|pantalon|jean|jeans|legging)\b|长裤/],
    ['TOP', /\b(top|shirt|chemise|blouse|t shirt|tee)\b|上衣|衬衫/],
    ['JACKET', /\b(jacket|veste|blazer|coat|manteau)\b|外套/],
    ['SWEATER', /\b(sweater|jumper|pull|cardigan|knitwear)\b|毛衣/],
    ['SET', /\b(set|ensemble|two piece|two pieces|co ord)\b|套装/],
    ['BAG', /\b(bag|handbag|sac|purse)\b|包/],
    ['SHOES', /\b(shoes|sneakers|boots|sandals|chaussures)\b|鞋/],
  ];
  const found = rules.find(([, pattern]) => pattern.test(text));
  return found ? found[0] : '';
}
function validateLine(line) {
  const flags = [];
  if (!line.reference && !line.description) flags.push('missing_identity');
  if (!line.garment_type) flags.push('garment_type_needs_review');
  if (!line.brand) flags.push('brand_needs_review');
  if (!(line.quantity > 0)) flags.push('quantity_missing_or_invalid');
  if (!Number.isFinite(line.unit_price) || line.unit_price < 0) flags.push('unit_price_missing_or_invalid');
  if (!line.currency) flags.push('currency_missing');
  if (!line.color_original && !line.color) flags.push('colour_missing');
  if (line.quantity > 0 && line.unit_price >= 0 && line.line_total !== null &&
      Math.abs(round(line.quantity * line.unit_price) - line.line_total) > 0.02) flags.push('line_total_mismatch');
  if (line.confidence < 75) flags.push('low_extraction_confidence');
  return flags;
}
function reconcileDocuments(documents = [], lines = []) {
  const byKey = new Map();
  for (const line of lines) {
    const key = lineKey(line);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(line);
  }
  const reconciled = [];
  for (const [key, rows] of byKey) {
    const byType = type => rows.filter(row => row.source_document_type === type);
    const order = byType('purchase_order'), invoice = byType('invoice'), delivery = byType('delivery_note');
    const sum = values => values.length && values.every(row => Number.isFinite(row.quantity))
      ? values.reduce((n, row) => n + row.quantity, 0) : null;
    const orderQty = sum(order), invoiceQty = sum(invoice), deliveredQty = sum(delivery);
    const discrepancies = [];
    if (orderQty !== null && invoiceQty !== null && orderQty !== invoiceQty) discrepancies.push('order_invoice_quantity_difference');
    if (orderQty !== null && deliveredQty !== null && orderQty !== deliveredQty) discrepancies.push('order_delivery_quantity_difference');
    if (invoiceQty !== null && deliveredQty !== null && invoiceQty !== deliveredQty) discrepancies.push('invoice_delivery_quantity_difference');
    const prices = invoice.map(row => row.unit_price).filter(Number.isFinite);
    if (prices.length > 1 && prices.some(price => Math.abs(price - prices[0]) > 0.001)) discrepancies.push('invoice_unit_price_conflict');
    reconciled.push({
      key, rows,
      identity: rows.find(row => row.reference || row.description) || rows[0],
      ordered_quantity: orderQty, invoiced_quantity: invoiceQty, delivered_quantity: deliveredQty,
      confirmed_received_quantity: deliveredQty ?? null,
      unit_price_eur: rows.find(row => row.source_document_type === 'invoice' && row.currency === 'EUR' && row.unit_price !== null)?.unit_price ?? null,
      discrepancies,
      requires_review: discrepancies.length > 0 || rows.some(row => validateLine(row).length > 0),
    });
  }
  return reconciled;
}
function buildArrivalBatch({ documents = [], extractedLines = [], catalogue = [], brandResolver, naming = {} } = {}) {
  const safeDocs = (Array.isArray(documents) ? documents : []).map((doc, index) => ({
    id: clean(doc.id || 'document-' + (index + 1), 100),
    type: DOCUMENT_TYPES.has(doc.type || doc.document_type) ? (doc.type || doc.document_type) : 'unknown',
    supplier: clean(doc.supplier || doc.supplier_name || '', 120),
    reference: clean(doc.reference || doc.document_reference || '', 100),
    date: clean(doc.date || doc.document_date || '', 32),
    currency: clean(doc.currency || '', 8).toUpperCase(),
  }));
  const docMap = new Map(safeDocs.map(doc => [doc.id, doc]));
  const normalized = (Array.isArray(extractedLines) ? extractedLines : []).map(raw => {
    const doc = docMap.get(clean(raw.source_document_id || '', 100)) || {};
    const line = normalizeLine(raw, doc);
    line.flags = validateLine(line);
    return line;
  });
  const reconciled = reconcileDocuments(safeDocs, normalized);
  const articles = reconciled.map(group => {
    const identity = group.identity;
    const inferredType = identity.garment_type || inferGarmentType(identity.description);\n    const brand = typeof brandResolver === 'function' ? brandResolver(identity.brand || identity.description) : null;
    const brandCode = clean(brand?.abbreviation || brand?.code || identity.brand, 24).toUpperCase();
    const typeCode = clean(naming.typeAbbreviations?.[inferredType] || inferredType, 32).toUpperCase();
    const date = safeDocs.find(doc => doc.date)?.date || '';
    const monthYear = date ? (() => {
      const m = date.match(/^(\d{4})[-/](\d{1,2})/);
      if (m) return String(m[2]).padStart(2, '0') + '-' + m[1].slice(-2);
      const d = date.match(/^(\d{1,2})[/. -](\d{1,2})[/. -](\d{4})$/);
      return d ? d[2].padStart(2, '0') + '-' + d[3].slice(-2) : '';
    })() : '';
    const reference = identity.reference;
    const generatedName = [typeCode, brandCode && (brandCode + (monthYear ? '-' + monthYear : ''))].filter(Boolean).join(' ') + (reference ? '/' + reference : '');
    const candidates = (Array.isArray(catalogue) ? catalogue : []).map(item => {
      const refs = [item.itemid, item.sku, item.barcode, item.model_reference].map(normalizeText).filter(Boolean);
      const ref = normalizeText(reference);
      const exact = ref && refs.includes(ref);
      return exact ? { id: String(item._id || item.id || ''), name: item.name || '', score: 100, reason: 'exact_reference' } : null;
    }).filter(Boolean);
    const match = candidates[0] || null;
    const received = group.confirmed_received_quantity;
    const unitPrice = group.unit_price_eur;
    const flags = [...new Set([...group.rows.flatMap(row => row.flags.filter(flag => !(flag === 'brand_needs_review' && brand) && !(flag === 'garment_type_needs_review' && inferredType))), ...group.discrepancies])];
    if (!monthYear) flags.push('arrival_date_needs_review');
    if (!brandCode) flags.push('brand_abbreviation_needs_review');
    if (!typeCode) flags.push('garment_type_needs_review');
    if (candidates.length > 1) flags.push('catalogue_match_ambiguous');
    return {
      key: group.key,
      suggested_name: generatedName,
      garment_type: identity.garment_type,
      brand: identity.brand,
      brand_id: brand?.id || brand?._id || null,
      reference,
      colours: [...new Map(group.rows.filter(row => row.color || row.color_original).map(row => [normalizeText(row.color_original || row.color), {
        original: row.color_original, normalized: row.color, size: row.size
      }])).values()],
      ordered_quantity: group.ordered_quantity,
      invoiced_quantity: group.invoiced_quantity,
      received_quantity: received,
      unit_buying_price_eur: unitPrice,
      catalogue_match: match,
      extraction_evidence: group.rows.map(row => ({
        document_id: row.source_document_id, document_type: row.source_document_type,
        page: row.source_page, line: row.source_line, confidence: row.confidence
      })),
      flags: [...new Set(flags)],
      status: flags.length ? 'review_required' : (match ? 'existing_item_candidate' : 'ready_for_review'),
      stock_commit_allowed: false,
    };
  });
  return {
    schema_version: 1,
    documents: safeDocs,
    articles,
    summary: {
      document_count: safeDocs.length,
      extracted_line_count: normalized.length,
      article_count: articles.length,
      needs_review_count: articles.filter(article => article.status === 'review_required').length,
      ready_count: articles.filter(article => article.status !== 'review_required').length,
      stock_committed: false,
    },
    safety: {
      creates_catalogue_items: false,
      changes_stock: false,
      requires_explicit_review_and_receiving_commit: true,
    },
  };
}
module.exports = { parseAmount, normalizeText, normalizeLine, inferGarmentType, validateLine, reconcileDocuments, buildArrivalBatch };
