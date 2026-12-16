'use strict';
const { extractDocument, normalizeExtractedLine } = require('../../../src/services/local-document-understanding');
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

