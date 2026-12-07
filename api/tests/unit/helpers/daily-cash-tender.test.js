'use strict';

const { expenseTender, payrollTender } = require('../../../src/helpers/daily-cash-tender');

describe('daily cash tender legacy defaults', () => {
  test('recognizes historical quick-cash expenses that predate tender fields', () => {
    expect(expenseTender({ type: 'Dépense rapide', amount: 250 })).toBe('Cash');
  });

  test('preserves an explicitly selected expense tender', () => {
    expect(expenseTender({ type: 'Dépense rapide', payment_mode: 'TPE' })).toBe('TPE');
  });

  test('does not guess a tender for ordinary legacy expenses', () => {
    expect(expenseTender({ type: 'Fournitures', amount: 250 })).toBe('');
  });

  test('uses the HR screen default of cash for legacy salary rows without method', () => {
    expect(payrollTender('')).toBe('cash');
    expect(payrollTender(null)).toBe('cash');
  });

  test('preserves explicit bank or cheque methods', () => {
    expect(payrollTender('bank')).toBe('bank');
    expect(payrollTender('cheque')).toBe('cheque');
  });
});
