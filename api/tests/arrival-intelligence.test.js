'use strict';
const assert = require('node:assert/strict');
const { parseAmount, inferGarmentType, validateLine, reconcileDocuments, buildArrivalBatch } = require('../src/services/arrival-intelligence');
test('parses EUR amounts in common supplier formats without guessing', () => {
  assert.equal(parseAmount('1.234,50 €'), 1234.5);
  assert.equal(parseAmount('1,234.50 EUR'), 1234.5);
  assert.equal(parseAmount('42,5'), 42.5);
  assert.equal(parseAmount(''), null);
  assert.equal(parseAmount('unreadable'), null);
});
test('classifies French and Chinese fashion descriptions conservatively', () => {
  assert.equal(inferGarmentType('DRESS MQN 214'), 'DRESS');
  assert.equal(inferGarmentType('连衣裙 黑色'), 'DRESS');
  assert.equal(inferGarmentType('unclassified article 214'), '');
});
test('never treats missing quantities or prices as zero', () => {
  const line = { description: 'DRESS MQN 214', quantity: null, unit_price: null, currency: 'EUR', confidence: 99 };
  assert.ok(validateLine(line).includes('quantity_missing_or_invalid'));
  assert.ok(validateLine(line).includes('unit_price_missing_or_invalid'));
});
test('reconciles order, invoice and delivery quantities by article and colour', () => {
  const docs = [{ id: 'po', type: 'purchase_order' }, { id: 'inv', type: 'invoice' }, { id: 'dn', type: 'delivery_note' }];
  const lines = docs.map((doc, i) => ({
    source_document_id: doc.id, reference: '214', description: 'Dress MQN', brand: 'MQN',
    garment_type: 'DRESS', color_original: '黑色', color: 'Noir', quantity: [12, 12, 10][i],
    unit_price: 8.5, currency: 'EUR', confidence: 95,
  }));
  const result = reconcileDocuments(docs, lines);
  assert.equal(result.length, 1);
  assert.equal(result[0].ordered_quantity, 12);
  assert.equal(result[0].invoiced_quantity, 12);
  assert.equal(result[0].delivered_quantity, 10);
  assert.ok(result[0].discrepancies.includes('order_delivery_quantity_difference'));
});
test('groups colour variants into one model and applies the requested name', () => {
  const batch = buildArrivalBatch({
    documents: [{ id: 'inv', type: 'invoice', date: '2026-12-16', currency: 'EUR' }],
    extractedLines: [
      { source_document_id: 'inv', reference: '214', description: 'DRESS MQN', garment_type: 'DRESS', brand: 'MQN',
        color_original: '黑色', color: 'Noir', size: 'M', quantity: 6, unit_price: 8.5, currency: 'EUR', confidence: 96 },
      { source_document_id: 'inv', reference: '214', description: 'DRESS MQN', garment_type: 'DRESS', brand: 'MQN',
        color_original: '白色', color: 'Blanc', size: 'M', quantity: 4, unit_price: 8.5, currency: 'EUR', confidence: 96 },
    ],
    brandResolver: () => ({ id: 'brand-1', name: 'MQN', abbreviation: 'MQN' }),
  });
  assert.equal(batch.articles.length, 1);
  assert.equal(batch.articles[0].suggested_name, 'DRESS MQN-12-26/214');
  assert.equal(batch.articles[0].reference_date, '26-12');
  assert.equal(batch.articles[0].variants.length, 2);
  assert.equal(batch.articles[0].invoiced_quantity, 10);
  assert.equal(batch.articles[0].received_quantity, null);
  assert.equal(batch.articles[0].stock_commit_allowed, false);
  assert.equal(batch.safety.changes_stock, false);
});
test('an invoice quantity never becomes a physical stock receipt', () => {
  const batch = buildArrivalBatch({
    documents: [{ id: 'inv', type: 'invoice', date: '2026-12-16', currency: 'EUR' }],
    extractedLines: [{ source_document_id: 'inv', reference: '214', description: 'DRESS MQN', garment_type: 'DRESS',
      brand: 'MQN', color_original: '黑色', color: 'Noir', quantity: 10, unit_price: 8.5, currency: 'EUR', confidence: 96 }],
    brandResolver: () => ({ id: 'brand-1', name: 'MQN', abbreviation: 'MQN' }),
  });
  assert.equal(batch.articles[0].invoiced_quantity, 10);
  assert.equal(batch.articles[0].received_quantity, null);
  assert.equal(batch.articles[0].stock_commit_allowed, false);
});
