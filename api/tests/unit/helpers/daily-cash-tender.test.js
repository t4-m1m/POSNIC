'use strict';

const { expenseTender, payrollTender } = require('../../../src/helpers/daily-cash-tender');

describe('daily cash tender legacy defaults', () => {
  test('recognizes legacy expenses without tender fields as cash by POS default', () => {
    expect(expenseTender({ type: 'Dépense rapide', amount: 250 })).toBe('Cash');
    expect(expenseTender({ type: 'Fournitures', amount: 250 })).toBe('Cash');
  });

  test('does not count a personal expense as drawer cash', () => {
    expect(expenseTender({ type: 'Fournitures', payment_source: 'personal', amount: 250 })).toBe('');
  });

  test('preserves an explicitly selected expense tender', () => {
    expect(expenseTender({ type: 'Dépense rapide', payment_mode: 'TPE' })).toBe('TPE');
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
