'use strict';

const applySignedCreditDelta = require('../../../src/helpers/sale-edit-receivable');

describe('signed F2 credit reallocation', () => {
  test('zero-difference paid sale: moves 10,000 from yesterday cash into customer credit', () => {
    const pending = applySignedCreditDelta(0, 10000, 32000);
    expect(pending).toBe(10000);
    expect(32000 - pending).toBe(22000);
  });

  test('repartitions a fully unpaid sale from 32,000 credit to 10,000 credit and 22,000 cash', () => {
    expect(applySignedCreditDelta(32000, -22000, 32000)).toBe(10000);
  });

  test('reduces an existing partial receivable by the signed credit decrease', () => {
    expect(applySignedCreditDelta(10000, -5000, 32000)).toBe(5000);
  });

  test('preserves the old receivable when the Credit allocation is unchanged', () => {
    expect(applySignedCreditDelta(7500, 0, 32000)).toBe(7500);
  });

  test('never allows the receivable to exceed the revised ticket total', () => {
    expect(applySignedCreditDelta(30000, 10000, 25000)).toBe(25000);
  });

  test('never creates a negative customer receivable', () => {
    expect(applySignedCreditDelta(5000, -9000, 32000)).toBe(0);
  });
});
