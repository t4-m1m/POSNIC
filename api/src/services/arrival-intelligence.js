'use strict';
const DOCUMENT_TYPES = new Set(['invoice', 'delivery_note', 'purchase_order', 'proforma', 'unknown']);
const round = (value, places = 2) => Math.round((Number(value) + Number.EPSILON) * (10 ** places)) / (10 ** places);
function parseAmount(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  let s = String(value).normalize('NFKC').replace(/[\s\u00a0€$₺]/g, '').replace(/[^\d,.-]/g, '');
  if (!s || !/\d/.test(s)) return null;
  const comma = s.lastIndexOf(','), dot = s.lastIndexOf('.');
  if (comma >= 0 && dot >= 0) s = comma > dot ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (comma >= 0) { const decimals = s.length - comma - 1; s = decimals > 0 && decimals <= 2 ? s.replace(',', '.') : s.replace(/,/g, ''); }
  else if (dot >= 0 && s.length - dot - 1 > 2) s = s.replace(/\./g, '');
  const n = Number(s); return Number.isFinite(n) ? n : null;
}
function normalizeText(value) {
  return String(value || '').normalize('NFKC').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('fr').replace(/[^a-z0-9\u3400-\u9fff]+/g, ' ').trim();
}
function clean(value, max = 160) {
  return String(value ?? '').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
function normalizeLine(line = {}, document = {}) {
  const quantity = parseAmount(line.quantity ?? line.qty ?? line.received_quantity);
  const unitPrice = parseAmount(line.unit_price ?? line.unitPrice ?? line.buying_price);
  const lineTotal = parseAmount(line.line_total ?? line.total ?? line.amount);
  const confidence = Math.max(0, Math.min(100, Number(line.confidence) || 0));
  const colorOriginal = clean(line.color_original || line.color_source || line.color || '');
  return {
    source_document_id: clean(line.source_document_id || document.id || ''),
    source_document_type: DOCUMENT_TYPES.has(document.type) ? document.type : 'unknown',
    source_page: Number.isInteger(Number(line.source_page ?? line.page)) && Number(line.source_page ?? line.page) > 0 ? Number(line.source_page ?? line.page) : null,
    source_line: clean(line.source_line || line.evidence_quote || line.raw_text || line.description || '', 500),
    reference: clean(line.reference || line.sku || line.model_reference || '', 80),
    description: clean(line.description || line.name || '', 240),
    garment_type: clean(line.garment_type || line.article_type || inferGarmentType(line.description || line.name || ''), 80),
    brand: clean(line.brand || document.brand || '', 100),
    color_original: colorOriginal, color: clean(line.color_normalized || line.normalized_color || line.color || '', 80),
    size: clean(line.size || '', 32), quantity, unit_price: unitPrice, line_total: lineTotal,
    currency: clean(line.currency || document.currency || '', 8).toUpperCase(), confidence,
    evidence: line.evidence && typeof line.evidence === 'object' ? line.evidence : {
      quote: clean(line.evidence_quote || line.raw_text || '', 500), page: line.source_page ?? line.page ?? null,
    },
    flags: [],
  };
}
function lineKey(line) {
  const ref = normalizeText(line.reference), desc = normalizeText(line.description);
  return [ref || desc, normalizeText(line.color || line.color_normalized || line.color_original), normalizeText(line.size)].join('|');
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
  return rules.find(([, pattern]) => pattern.test(text))?.[0] || '';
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
  const documentMap = new Map((Array.isArray(documents) ? documents : []).map(doc => [clean(doc.id, 100), doc]));
  for (const input of lines) {
    const document = documentMap.get(clean(input.source_document_id || '', 100)) || {};
    const line = input.source_document_type && input.source_document_type !== 'unknown'
      ? input
      : normalizeLine(input, document);
    if (!line.source_document_type || line.source_document_type === 'unknown') {
      line.source_document_type = DOCUMENT_TYPES.has(document.type) ? document.type : 'unknown';
    }
    const key = lineKey(line);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(line);
  }
  const reconciled = [];
  for (const [key, rows] of byKey) {
    const byType = type => rows.filter(row => row.source_document_type === type);
    const order = byType('purchase_order'), invoice = byType('invoice'), delivery = byType('delivery_note');
    const sum = values => values.length && values.every(row => Number.isFinite(row.quantity)) ? values.reduce((n, row) => n + row.quantity, 0) : null;
    const orderQty = sum(order), invoiceQty = sum(invoice), deliveredQty = sum(delivery), discrepancies = [];
    if (orderQty !== null && invoiceQty !== null && orderQty !== invoiceQty) discrepancies.push('order_invoice_quantity_difference');
    if (orderQty !== null && deliveredQty !== null && orderQty !== deliveredQty) discrepancies.push('order_delivery_quantity_difference');
    if (invoiceQty !== null && deliveredQty !== null && invoiceQty !== deliveredQty) discrepancies.push('invoice_delivery_quantity_difference');
    const prices = invoice.map(row => row.unit_price).filter(Number.isFinite);
    if (prices.length > 1 && prices.some(price => Math.abs(price - prices[0]) > 0.001)) discrepancies.push('invoice_unit_price_conflict');
    const priceRow = invoice.find(row => row.currency === 'EUR' && Number.isFinite(row.unit_price))
      || order.find(row => row.currency === 'EUR' && Number.isFinite(row.unit_price));
    const firstIdentity = rows.find(row => row.reference || row.description) || rows[0];
    const identity = {
      ...firstIdentity,
      reference: rows.find(row => row.reference)?.reference || '',
      description: rows.find(row => row.description)?.description || '',
      garment_type: rows.find(row => row.garment_type)?.garment_type || '',
      brand: rows.find(row => row.brand)?.brand || '',
      color_original: rows.find(row => row.color_original)?.color_original || '',
      color: rows.find(row => row.color)?.color || '',
      size: rows.find(row => row.size)?.size || '',
    };
    reconciled.push({
      key, rows, identity,
      ordered_quantity: orderQty, invoiced_quantity: invoiceQty, delivered_quantity: deliveredQty,
      confirmed_received_quantity: deliveredQty ?? null, unit_price_eur: priceRow?.unit_price ?? null,
      discrepancies, requires_review: discrepancies.length > 0 || rows.some(row => validateLine(row).length > 0),
    });
  }
  return reconciled;
}
function sumKnown(values) {
  return values.length && values.every(Number.isFinite) ? round(values.reduce((a, b) => a + b, 0), 3) : null;
}
function buildArrivalBatch({ documents = [], extractedLines = [], catalogue = [], brandResolver, naming = {} } = {}) {
  const safeDocs = (Array.isArray(documents) ? documents : []).map((doc, index) => ({
    id: clean(doc.id || 'document-' + (index + 1), 100),
    type: DOCUMENT_TYPES.has(doc.type || doc.document_type) ? (doc.type || doc.document_type) : 'unknown',
    supplier: clean(doc.supplier || doc.supplier_name || '', 120),
    reference: clean(doc.reference || doc.document_reference || '', 100),
    date: clean(doc.date || doc.document_date || '', 32), currency: clean(doc.currency || '', 8).toUpperCase(), declared_total: parseAmount(doc.declared_total),
  }));
  const docMap = new Map(safeDocs.map(doc => [doc.id, doc]));
  const normalized = (Array.isArray(extractedLines) ? extractedLines : []).map(raw => {
    const line = normalizeLine(raw, docMap.get(clean(raw.source_document_id || '', 100)) || {});
    line.flags = validateLine(line); return line;
  });
  const variantGroups = reconcileDocuments(safeDocs, normalized);
  const modelGroups = new Map();
  for (const variant of variantGroups) {
    const identity = variant.identity;
    const modelKey = [normalizeText(identity.brand), normalizeText(identity.reference) || normalizeText(identity.description)].join('|');
    if (!modelGroups.has(modelKey)) modelGroups.set(modelKey, []);
    modelGroups.get(modelKey).push(variant);
  }
  const namingDate = safeDocs.find(doc => doc.type === 'invoice' && doc.date)?.date || safeDocs.find(doc => doc.date)?.date || '';
  const monthYear = namingDate ? (() => {
    const m = namingDate.match(/^(\d{4})[-/](\d{1,2})/);
    if (m) return String(m[2]).padStart(2, '0') + '-' + m[1].slice(-2);
    const d = namingDate.match(/^(\d{1,2})[/. -](\d{1,2})[/. -](\d{4})$/);
    return d ? d[2].padStart(2, '0') + '-' + d[3].slice(-2) : '';
  })() : '';
  const referenceDate = monthYear ? monthYear.slice(3) + '-' + monthYear.slice(0, 2) : '';
  const articles = [...modelGroups.entries()].map(([modelKey, variants]) => {
    const identity = variants[0].identity;
    const inferredType = identity.garment_type || inferGarmentType(identity.description);
    const resolvedBrand = typeof brandResolver === 'function' ? brandResolver(identity.brand || identity.description) : null;
    const brandName = clean(resolvedBrand?.name || resolvedBrand?.fullName || identity.brand, 100);
    const brandCode = clean(resolvedBrand?.abbreviation || resolvedBrand?.code || identity.brand, 24).toUpperCase();
    const typeCode = clean(naming.typeAbbreviations?.[inferredType] || inferredType, 32).toUpperCase();
    const reference = identity.reference;
    const suggestedName = [typeCode, brandCode && (brandCode + (monthYear ? '-' + monthYear : ''))].filter(Boolean).join(' ') + (reference ? '/' + reference : '');
    const variantRows = variants.map(group => ({
      color_original: group.identity.color_original, color: group.identity.color, size: group.identity.size,
      ordered_quantity: group.ordered_quantity, invoiced_quantity: group.invoiced_quantity,
      received_quantity: group.confirmed_received_quantity, unit_buying_price_eur: group.unit_price_eur,
      discrepancies: group.discrepancies,
      flags: [...new Set(group.rows.flatMap(line => line.flags.filter(flag =>
        !(flag === 'brand_needs_review' && brandName) && !(flag === 'garment_type_needs_review' && inferredType)
      )))],
      extraction_evidence: group.rows.map(line => ({
        document_id: line.source_document_id, document_type: line.source_document_type,
        page: line.source_page, line: line.source_line, confidence: line.confidence,
      })),
    }));
    const candidates = (Array.isArray(catalogue) ? catalogue : []).map(item => {
      const refs = [item.itemid, item.sku, item.barcode, item.model_reference].map(normalizeText).filter(Boolean);
      return normalizeText(reference) && refs.includes(normalizeText(reference)) ? {
        id: String(item._id || item.id || ''),
        family_id: String(item.variant_group_id || item._id || item.id || ''),
        name: item.variant_parent_name || item.name || '', score: 100, reason: 'exact_reference',
      } : null;
    }).filter(Boolean);
    const uniqueFamilies = [...new Map(candidates.map(candidate => [candidate.family_id, candidate])).values()];
    const match = uniqueFamilies.length === 1 ? uniqueFamilies[0] : null;
    const flags = [...new Set([...variantRows.flatMap(row => row.flags), ...variants.flatMap(group => group.discrepancies)])];
    if (!monthYear) flags.push('arrival_date_needs_review');
    if (!reference) flags.push('article_reference_needs_review');
    if (!brandName) flags.push('brand_needs_review');
    if (!brandCode) flags.push('brand_abbreviation_needs_review');
    if (!typeCode) flags.push('garment_type_needs_review');
    if (uniqueFamilies.length > 1) flags.push('catalogue_match_ambiguous');
    const prices = variantRows.map(row => row.unit_buying_price_eur).filter(Number.isFinite);
    const samePrice = prices.length === variantRows.length && prices.every(price => Math.abs(price - prices[0]) < 0.001);
    const colours = [...new Map(variantRows.filter(row => row.color || row.color_original).map(row => [
      normalizeText(row.color_original || row.color), { original: row.color_original, normalized: row.color, size: row.size },
    ])).values()];
    return {
      key: modelKey, suggested_name: suggestedName, garment_type: inferredType,
      brand: brandName, brand_abbreviation: brandCode, brand_id: resolvedBrand?.id || resolvedBrand?._id || null,
      reference, reference_date: referenceDate, colours, variants: variantRows,
      has_variants: variantRows.length > 1 || variantRows.some(row => row.color || row.size),
      ordered_quantity: sumKnown(variantRows.map(row => row.ordered_quantity)),
      invoiced_quantity: sumKnown(variantRows.map(row => row.invoiced_quantity)),
      received_quantity: sumKnown(variantRows.map(row => row.received_quantity)),
      unit_buying_price_eur: samePrice ? prices[0] : null, catalogue_match: match,
      extraction_evidence: variantRows.flatMap(row => row.extraction_evidence),
      flags: [...new Set(flags)], status: flags.length ? 'review_required' : (match ? 'existing_item_candidate' : 'ready_for_review'),
      stock_commit_allowed: false,
    };
  });
  return {
    schema_version: 2, documents: safeDocs, articles,
    summary: {
      document_count: safeDocs.length, extracted_line_count: normalized.length,
      article_count: articles.length, variant_count: articles.reduce((count, article) => count + article.variants.length, 0),
      needs_review_count: articles.filter(article => article.status === 'review_required').length,
      ready_count: articles.filter(article => article.status !== 'review_required').length, stock_committed: false,
    },
    safety: { creates_catalogue_items: false, changes_stock: false, requires_explicit_review_and_receiving_commit: true },
  };
}
module.exports = { parseAmount, normalizeText, normalizeLine, inferGarmentType, validateLine, reconcileDocuments, buildArrivalBatch };
