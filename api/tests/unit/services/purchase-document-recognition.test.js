'use strict';
const { decodeDocument, parseTextract, parsePdfText, detectDocumentType, reconcile, normalizeColor, extractSize, matchCatalogueLines } = require('../../../src/services/purchase-document-recognition');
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
  test('recognizes supplier pack quantities and handwritten-style simple quantity rows', () => {
    const parsed = parsePdfText([
      'CV2193 BLOUSON COAT -29 BURGUNDY 1 x 6 38.00 228.00',
      'GT22 Coffee 6×1 (6 pcs) @ 13.50€ = 81€',
      '9174 Ensemble 18 14 252',
      '3070 Top 6 1572',
    ].join('\n'));
    expect(parsed.lines).toHaveLength(4);
    expect(parsed.lines[0]).toMatchObject({ reference: 'CV2193', quantity: 6, unit_price: 38, line_total: 228 });
    expect(parsed.lines[1]).toMatchObject({ reference: 'GT22', quantity: 6, unit_price: 13.5, line_total: 81 });
    expect(parsed.lines[2]).toMatchObject({ reference: '9174', quantity: 18, unit_price: 14, line_total: 252 });
    expect(parsed.lines[3]).toMatchObject({ reference: '3070', quantity: 6, unit_price: null, line_total: null });
  });

  test('normalizes Chinese colour words while preserving supplier line details', () => {
    expect(normalizeColor('GT22 咖啡 / Coffee')).toMatchObject({ name: 'Taupe', hex: '#8B7765' });
    expect(normalizeColor('酒紅 / Burgundy')).toMatchObject({ name: 'Bordeaux' });
    expect(normalizeColor('卡其绿色 / Kaki Vert')).toMatchObject({ name: 'Vert kaki' });
    expect(extractSize('Manteau Noir 38')).toBe('38');
    expect(extractSize('Ensemble Hiver XL')).toBe('XL');
    const parsed = parsePdfText('GT22 咖啡 / Coffee 6×1 (6 pcs) @ 13.50€ = 81€');
    expect(parsed.lines[0]).toMatchObject({ color: 'Taupe', quantity: 6, unit_price: 13.5 });
  });
  test('only auto-suggests an exact reference plus matching variant colour', () => {
    const products = [
      { _id: 'p1', itemid: 'GT22', name: 'Winter Set', variant_value_1: 'Taupe' },
      { _id: 'p2', itemid: 'GT22', name: 'Winter Set', variant_value_1: 'Noir' },
    ];
    const matched = matchCatalogueLines([{ reference: 'GT22', description: 'Winter Set', color: 'Taupe' }], products);
    expect(matched[0].suggested_item_id).toBe('p1');
    expect(matched[0].match_confidence).toBe(97);
  });
  test('flags discrepancies without silently correcting totals or quantities', () => {
    const result = reconcile([{ quantity: 6, line_total: 81 }, { quantity: 6, line_total: 81 }], 200, 18);
    expect(result).toMatchObject({ computed_line_total: 162, total_difference: -38, computed_quantity: 12, quantity_difference: -6, has_discrepancy: true });
  });
});
