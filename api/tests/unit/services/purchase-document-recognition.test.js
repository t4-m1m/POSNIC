'use strict';
const { decodeDocument, parseTextract, parsePdfText, detectDocumentType, reconcile } = require('../../../src/services/purchase-document-recognition');
describe('purchase document recognition helpers', () => {
  test('validates image data URLs and their actual signatures', () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
    expect(decodeDocument('data:image/jpeg;base64,' + jpeg).mimeType).toBe('image/jpeg');
    expect(() => decodeDocument('data:image/png;base64,' + jpeg)).toThrow(/ne correspond pas/);
  });
  test('extracts expense fields without changing the source values', () => {
    const parsed = parseTextract({ ExpenseDocuments: [{ SummaryFields: [], LineItemGroups: [{ LineItems: [{ LineItemExpenseFields: [
      { Type: { Text: 'PRODUCT_CODE' }, ValueDetection: { Text: 'CV2217', Confidence: 98 } },
      { Type: { Text: 'ITEM' }, ValueDetection: { Text: 'BLOUSON COAT' } },
      { Type: { Text: 'QUANTITY' }, ValueDetection: { Text: '6' } },
      { Type: { Text: 'UNIT_PRICE' }, ValueDetection: { Text: '36,00' } },
      { Type: { Text: 'PRICE' }, ValueDetection: { Text: '216,00' } },
    ] }] }] }] });
    expect(parsed.lines[0]).toMatchObject({ reference: 'CV2217', quantity: 6, unit_price: 36, line_total: 216 });
  });
  test('reads simple selectable-text PDF rows and identifies document types', () => {
    const parsed = parsePdfText('CV2217 BLOUSON COAT 6 36,00 216,00');
    expect(parsed.lines[0]).toMatchObject({ reference: 'CV2217', quantity: 6, unit_price: 36, line_total: 216 });
    expect(detectDocumentType('BON DE LIVRAISON N° 49')).toBe('delivery_note');
    expect(detectDocumentType('BON DE COMMANDE 1095391')).toBe('purchase_order');
    expect(detectDocumentType('FACTURE FOURNISSEUR')).toBe('invoice');
  });
  test('flags discrepancies without silently correcting totals or quantities', () => {
    const result = reconcile([{ quantity: 6, line_total: 81 }, { quantity: 6, line_total: 81 }], 200, 18);
    expect(result).toMatchObject({ computed_line_total: 162, total_difference: -38, computed_quantity: 12, quantity_difference: -6, has_discrepancy: true });
  });
});
