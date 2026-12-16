'use strict';
const { extractDocument, extractDocumentWithGemini, normalizeExtractedLine } = require('../../../src/services/local-document-understanding');
function fakeResponse(data) { return { ok: true, json: async () => ({ message: { content: JSON.stringify(data) } }) }; }
test('local semantic extraction accepts values only when quoted evidence exists', async () => {
  const text = 'DRESS MQN-214 BLACK 10 PCS 8.50 EUR 85.00';
  const result = await extractDocument({
    text,
    fetchImpl: async () => fakeResponse({
      document_type: 'invoice', supplier_name: 'MQN', document_reference: 'INV-44',
      document_date: '2026-12-16', currency: 'EUR', declared_total: 85, declared_quantity: 10,
      lines: [{
        reference: '214', description: 'DRESS MQN-214', garment_type: 'DRESS',
        brand: 'MQN', color_original: 'BLACK', color_normalized: 'Noir', size: null,
        quantity: 10, unit_price: 8.5, line_total: 85, currency: 'EUR',
        confidence: 96, source_page: 1, evidence_quote: 'DRESS MQN-214 BLACK 10 PCS 8.50 EUR 85.00',
      }],
    }),
  });
  expect(result.provider).toBe('local-ollama-qwen3.5:2b');
  expect(result.lines[0].quantity).toBe(10);
  expect(result.lines[0].unit_price).toBe(8.5);
  expect(result.lines[0].evidence_valid).toBe(true);
});
test('model cannot inject numbers absent from its cited source line', () => {
  const line = normalizeExtractedLine({
    reference: '214', description: 'DRESS', quantity: 99, unit_price: 8.5,
    line_total: 841.5, confidence: 99, evidence_quote: 'DRESS MQN-214 BLACK',
  }, 'DRESS MQN-214 BLACK');
  expect(line.quantity).toBeNull();
  expect(line.unit_price).toBeNull();
  expect(line.line_total).toBeNull();
  expect(line.confidence).toBe(0);
});
test('unavailable local AI returns null and preserves OCR fallback', async () => {
  const result = await extractDocument({
    text: 'DRESS MQN-214 10 PCS',
    fetchImpl: async () => { throw new Error('Ollama is not installed'); },
  });
  expect(result).toBeNull();
});

function geminiResponse(data) {
  return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(data) }] } }] }) };
}
test('Gemini receives the original image bytes and returns evidence-backed article fields', async () => {
  const bytes = Buffer.from('original-supplier-image');
  let request;
  const result = await extractDocumentWithGemini({
    bytes, mimeType: 'image/jpeg', apiKey: 'test-key',
    knownBrands: [{ name: 'Maison QN', abbreviation: 'MQN' }],
    knownReferences: ['214', 'MQN-215'],
    fetchImpl: async (url, options) => {
      request = { url, options, body: JSON.parse(options.body) };
      return geminiResponse({
        document_type: 'invoice', supplier_name: 'MQN', document_reference: 'F-22',
        document_date: '2026-12-16', currency: 'EUR', declared_total: 85, declared_quantity: 10,
        lines: [{
          reference: '214', description: 'DRESS MQN-214', garment_type: 'DRESS',
          brand: 'MQN', color_original: '黑色', color_normalized: 'Noir', size: 'M',
          quantity: 10, quantity_evidence: '10 PCS',
          unit_price: 8.5, unit_price_evidence: '8.50 EUR',
          line_total: 85, line_total_evidence: '85.00 EUR', currency: 'EUR',
          confidence: 98, source_page: 1,
          evidence_quote: 'DRESS MQN-214 黑色 M 10 PCS 8.50 EUR 85.00',
        }],
      });
    },
  });
  expect(request.url).toContain('gemini-3.8-flash:generateContent');
  expect(request.options.headers['x-goog-api-key']).toBe('test-key');
  expect(request.body.contents[0].parts[0].inlineData.data).toBe(bytes.toString('base64'));
  expect(request.body.contents[0].parts[0].inlineData.mimeType).toBe('image/jpeg');
  expect(request.body.contents[0].parts[1].text).toContain('Maison QN');
  expect(request.body.contents[0].parts[1].text).toContain('MQN-215');
  expect(result.lines[0].reference).toBe('214');
  expect(result.lines[0].color_original).toBe('黑色');
  expect(result.lines[0].quantity).toBe(10);
  expect(result.lines[0].unit_price).toBe(8.5);
  expect(result.lines[0].evidence_valid).toBe(true);
});
test('Gemini direct PDF vision uses application/pdf and rejects unsupported formats', async () => {
  let mime;
  await extractDocumentWithGemini({
    bytes: Buffer.from('%PDF-test'), mimeType: 'application/pdf', apiKey: 'test-key',
    fetchImpl: async (_url, options) => {
      mime = JSON.parse(options.body).contents[0].parts[0].inline_data.mime_type;
      return geminiResponse({ document_type: 'unknown', lines: [] });
    },
  });
  expect(mime).toBe('application/pdf');
  await expect(extractDocumentWithGemini({
    bytes: Buffer.from('x'), mimeType: 'image/bmp', apiKey: 'test-key',
  })).rejects.toThrow('Format non pris en charge');
});
test('Gemini quota/API errors are surfaced instead of silently falling back to weak OCR', async () => {
  await expect(extractDocumentWithGemini({
    bytes: Buffer.from('x'), mimeType: 'image/png', apiKey: 'test-key',
    fetchImpl: async () => ({ ok: false, status: 429, statusText: 'Quota exceeded', json: async () => ({ error: { message: 'Quota exceeded' } }) }),
  })).rejects.toThrow('Gemini (429)');
});

test('Gemini cannot reuse an article reference as a quantity or unit price', async () => {
  const result = await extractDocumentWithGemini({
    bytes: Buffer.from('image'), mimeType: 'image/png', apiKey: 'test-key',
    fetchImpl: async () => geminiResponse({
      document_type: 'invoice', currency: 'EUR',
      lines: [{
        reference: '214', description: 'DRESS MQN-214', garment_type: 'DRESS',
        brand: 'MQN', color_original: 'BLACK', color_normalized: 'Noir', size: 'M',
        quantity: 214, quantity_evidence: '214 (article reference)',
        unit_price: 214, unit_price_evidence: '214 (article reference)',
        line_total: 85, line_total_evidence: '85.00 EUR',
        currency: 'EUR', confidence: 99, source_page: 1,
        evidence_quote: 'DRESS MQN-214 BLACK M 10 PCS 8.50 EUR 85.00 EUR',
      }],
    }),
  });
  expect(result.lines[0].quantity).toBeNull();
  expect(result.lines[0].unit_price).toBeNull();
  expect(result.lines[0].line_total).toBe(85);
  expect(result.lines[0].confidence).toBe(0);
});
