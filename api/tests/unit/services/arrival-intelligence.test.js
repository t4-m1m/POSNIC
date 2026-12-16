'use strict';
const { reconcileDocuments, buildArrivalBatch } = require('../../../src/services/arrival-intelligence');

test('matches the same colour when one document uses Chinese and another French', () => {
  const result = reconcileDocuments([
    { id: 'inv', type: 'invoice' }, { id: 'dn', type: 'delivery_note' },
  ], [
    { source_document_id: 'inv', reference: '214', description: 'DRESS MQN', brand: 'MQN',
      garment_type: 'DRESS', color_original: '黑色', color: 'Noir', size: 'M',
      quantity: 10, unit_price: 8.5, currency: 'EUR', confidence: 98 },
    { source_document_id: 'dn', reference: '214', description: 'DRESS MQN', brand: 'MQN',
      garment_type: 'DRESS', color_original: 'Noir', color: 'Noir', size: 'M',
      quantity: 9, unit_price: null, currency: 'EUR', confidence: 98 },
  ]);
  expect(result).toHaveLength(1);
  expect(result[0].invoiced_quantity).toBe(10);
  expect(result[0].delivered_quantity).toBe(9);
  expect(result[0].discrepancies).toContain('invoice_delivery_quantity_difference');
});
test('does not present a generated article name as ready without a printed article reference', () => {
  const batch = buildArrivalBatch({
    documents: [{ id: 'inv', type: 'invoice', date: '2026-12-16', currency: 'EUR' }],
    extractedLines: [{ source_document_id: 'inv', description: 'DRESS MQN', garment_type: 'DRESS',
      brand: 'MQN', color_original: '黑色', color: 'Noir', quantity: 2, unit_price: 8.5,
      currency: 'EUR', confidence: 98 }],
    brandResolver: () => ({ id: 'b1', name: 'MQN', abbreviation: 'MQN' }),
  });
  expect(batch.articles[0].suggested_name).toBe('DRESS MQN-12-26');
  expect(batch.articles[0].flags).toContain('article_reference_needs_review');
  expect(batch.articles[0].status).toBe('review_required');
});
