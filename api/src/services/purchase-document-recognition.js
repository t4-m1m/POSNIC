'use strict';
const { AnalyzeExpenseCommand, TextractClient } = require('@aws-sdk/client-textract');
const MAX_BYTES = 8 * 1024 * 1024;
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
    throw Object.assign(new Error('Document invalide ou supérieur à 8 Mo.'), { status: 400 });
  const match = /^data:(image\/(?:jpeg|png)|application\/pdf);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(dataUrl);
  if (!match) throw Object.assign(new Error('Formats acceptés : JPG, PNG ou PDF.'), { status: 400 });
  const bytes = Buffer.from(match[2], 'base64');
  if (!bytes.length || bytes.length > MAX_BYTES)
    throw Object.assign(new Error('Document vide ou supérieur à 8 Mo.'), { status: 400 });
  const mimeType = match[1].toLowerCase();
  const valid = mimeType === 'image/jpeg'
    ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
    : mimeType === 'image/png'
      ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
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
function parseTextract(response) {
  const expense = response?.ExpenseDocuments?.[0] || {};
  const summary = summaryMap(expense.SummaryFields || []);
  const lines = [];
  for (const group of expense.LineItemGroups || []) for (const item of group.LineItems || []) {
    const fields = summaryMap(item.LineItemExpenseFields || []);
    const pick = (...keys) => { for (const key of keys) if (fields[key]?.value) return fields[key].value; return ''; };
    const quantity = numberOf(pick('QUANTITY'));
    const unitPrice = numberOf(pick('UNIT_PRICE'));
    const lineTotal = numberOf(pick('PRICE', 'AMOUNT'));
    const confidenceValues = Object.values(fields).map((field) => field.confidence).filter((n) => n > 0);
    lines.push({
      reference: pick('PRODUCT_CODE', 'SKU'),
      description: pick('ITEM', 'DESCRIPTION', 'PRODUCT_CODE'),
      quantity, unit_price: unitPrice, line_total: lineTotal, currency: pick('CURRENCY'),
      confidence: confidenceValues.length ? Math.round(confidenceValues.reduce((a, b) => a + b, 0) / confidenceValues.length) : 0,
      raw_fields: fields, matched_item_id: null, review_status: 'unmatched',
    });
  }
  return { summary, lines };
}
function parsePdfText(rawText) {
  const source = String(rawText || '').replace(/\r/g, '\n');
  const textLines = source.split('\n').map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const rows = [];
  for (const line of textLines) {
    let prefix = '', quantity = null, unitPrice = null, lineTotal = null;
    const pack = line.match(/(\d+(?:[.,]\d+)?)\s*[x×]\s*(\d+(?:[.,]\d+)?)/i);
    if (pack) {
      prefix = line.slice(0, pack.index).trim();
      quantity = numberOf(pack[1]) * numberOf(pack[2]);
      const tail = line.slice(pack.index + pack[0].length);
      const tokens = [...tail.matchAll(/(?:^|[^\w])(\d+(?:[.,]\d{1,2})?)(?=\s*(?:€|EUR)?(?:\s|$|[)=]))/gi)].map((match) => numberOf(match[1])).filter((value) => value !== null);
      if (tokens.length >= 2) {
        unitPrice = tokens[tokens.length - 2];
        lineTotal = tokens[tokens.length - 1];
      }
    } else {
      const simple = line.match(/^(.*?)\s+(\d+(?:[.,]\d+)?)\s*(?:pcs?|pieces|units?)?\s*(?:@|at)?\s+(\d+(?:[.,]\d{1,2})?)\s*(?:€|EUR)?\s*(?:=|total)?\s+(\d+(?:[.,]\d{1,2})?)\s*(?:€|EUR)?$/i);
      if (simple) {
        prefix = simple[1].trim();
        quantity = numberOf(simple[2]);
        unitPrice = numberOf(simple[3]);
        lineTotal = numberOf(simple[4]);
      }
    }
    if (!prefix || !(quantity > 0) || !(unitPrice > 0) || !(lineTotal >= 0)) continue;
    const referenceMatch = prefix.match(/^([A-Z0-9][A-Z0-9._/-]{1,24})(?:\s+|$)/i);
    const reference = referenceMatch ? referenceMatch[1] : '';
    const description = reference ? prefix.slice(reference.length).replace(/^[\s:|/-]+/, '').trim() : prefix;
    rows.push({
      reference,
      description,
      quantity,
      unit_price: unitPrice,
      line_total: lineTotal,
      currency: 'EUR',
      confidence: 55,
      raw_text: line,
      matched_item_id: null,
      review_status: 'unmatched',
    });
  }
  return { lines: rows, raw_text: textLines.join('\n'), text_lines: textLines };
}
function detectDocumentType(text) {
  const value = String(text || '').toLocaleLowerCase('fr');
  if (/bon\s+de\s+livraison|delivery\s+note|livraison\s+n[°o]/i.test(value)) return 'delivery_note';
  if (/bon\s+de\s+commande|purchase\s+order|order\s+n[°o]/i.test(value)) return 'purchase_order';
  if (/facture|invoice|bill\s+to/i.test(value)) return 'invoice';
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
async function recognizeDocument(dataUrl) {
  const { bytes, mimeType } = decodeDocument(dataUrl);
  let parsed, rawText = '';
  if (mimeType === 'application/pdf') {
    let parser;
    try {
      const { PDFParse } = require('pdf-parse');
      parser = new PDFParse({ data: bytes });
      const result = await parser.getText();
      rawText = String(result?.text || '');
    } catch (_) {
      throw Object.assign(new Error('Lecture du PDF impossible. Essayez un PDF avec texte sélectionnable ou importez ses pages en JPG/PNG.'), { status: 422 });
    } finally {
      if (parser?.destroy) await parser.destroy().catch(() => {});
    }
    parsed = parsePdfText(rawText);
    if (!rawText.trim()) throw Object.assign(new Error('Ce PDF semble être un scan image. Importez ses pages en JPG/PNG pour la reconnaissance OCR.'), { status: 422 });
  } else {
    if (bytes.length > 5 * 1024 * 1024) throw Object.assign(new Error('Les images envoyées à Textract doivent rester sous 5 Mo.'), { status: 400 });
    const textract = new TextractClient({
      region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION, maxAttempts: 2,
      ...(process.env.ORDER_PHOTO_AWS_ACCESS_KEY_ID && process.env.ORDER_PHOTO_AWS_SECRET_ACCESS_KEY ? {
        credentials: { accessKeyId: process.env.ORDER_PHOTO_AWS_ACCESS_KEY_ID, secretAccessKey: process.env.ORDER_PHOTO_AWS_SECRET_ACCESS_KEY },
      } : {}),
    });
    let response;
    try {
      response = await textract.send(new AnalyzeExpenseCommand({ Document: { Bytes: bytes } }), { abortSignal: AbortSignal.timeout(45000) });
    } catch (_) {
      throw Object.assign(new Error('OCR indisponible. Vérifiez la configuration AWS Textract du serveur.'), { status: 503 });
    }
    parsed = parseTextract(response);
    rawText = (response?.ExpenseDocuments?.[0]?.Blocks || []).filter((block) => block.BlockType === 'LINE').map((block) => block.Text || '').join('\n');
  }
  const summary = parsed.summary || {};
  const value = (...keys) => { for (const key of keys) if (summary[key]?.value) return summary[key].value; return ''; };
  const totalMatch = rawText.match(/(?:TOTAL\s+(?:TO\s+PAY|A\s+PAYER|PAYABLE)|TOTAL\s+AMOUNT|TOTAL\s+HORS\s+TVA|TOTAL\s*\/\s*BALANCE|BALANCE)\D{0,24}([0-9][0-9\s.,]*)\s*(?:€|EUR)?/i);
  const quantityMatch = rawText.match(/(?:QUANTIT[EÉ]\s+TOTALE|TOTAL\s+QUANTITY)\D{0,12}([0-9][0-9\s.,]*)/i);
  const dateMatch = rawText.match(/\b(\d{1,2}[/. -]\d{1,2}[/. -]\d{4})\b/);
  const referenceMatch = rawText.match(/\b(?:commande|order|livraison|facture|invoice)\s*(?:n[°o]|no\.?|number)?\s*[:#-]?\s*([A-Z0-9][A-Z0-9/-]*)/i);
  const declaredTotal = numberOf(value('TOTAL', 'AMOUNT_DUE', 'INVOICE_TOTAL')) ?? numberOf(totalMatch?.[1]);
  const declaredQuantity = numberOf(value('TOTAL_QUANTITY', 'QUANTITY')) ?? numberOf(quantityMatch?.[1]);
  const reconciliation = reconcile(parsed.lines, declaredTotal, declaredQuantity);
  return {
    document_type: detectDocumentType(rawText), supplier_name: value('VENDOR_NAME', 'SUPPLIER_NAME'),
    document_reference: value('INVOICE_RECEIPT_ID', 'RECEIPT_ID', 'ORDER_NUMBER') || referenceMatch?.[1] || '',
    document_date: value('INVOICE_RECEIPT_DATE', 'DATE') || dateMatch?.[1] || '',
    currency: value('CURRENCY') || (rawText.includes('€') || /\bEUR\b/i.test(rawText) ? 'EUR' : ''),
    declared_total: declaredTotal, declared_quantity: declaredQuantity, lines: parsed.lines, reconciliation,
    raw_text: rawText.slice(0, 30000), source_mime_type: mimeType, review_required: true, stock_updated: false,
    message: parsed.lines.length
      ? 'Reconnaissance terminée. Vérifiez chaque ligne et les écarts avant toute réception.'
      : 'Le document a été lu, mais aucune ligne fiable n’a été extraite automatiquement. Saisissez ou corrigez les lignes manuellement.',
  };
}
module.exports = { recognizeDocument, decodeDocument, parseTextract, parsePdfText, detectDocumentType, reconcile };
