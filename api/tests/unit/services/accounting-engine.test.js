'use strict';

const {
  calculateDailyClose,
  reconstructOutstandingAsOf,
  summarizeSaleReturns,
  aggregateVersementPaymentEvents,
} = require('../../../src/services/accounting-engine');

describe('signed F2 cash modification normalization', () => {
  const { signedCashModificationAmount } = require('../../../src/services/accounting-engine');
  test('negative explicit payment remains a cash reduction despite conflicting total metadata', () => {
    expect(signedCashModificationAmount({ paymentAmount: -4000, cashBreakdownAmount: 4000, priceDelta: 4000 })).toBe(-4000);
  });
  test('negative price delta reverses a legacy positive tender amount', () => {
    expect(signedCashModificationAmount({ paymentAmount: 4000, priceDelta: -4000 })).toBe(-4000);
  });
  test('signed breakdown, positive change, zero change and refunds retain direction', () => {
    expect(signedCashModificationAmount({ paymentAmount: -4000, cashBreakdownAmount: -4000, priceDelta: -4000, tenderDeltasSigned: true })).toBe(-4000);
    expect(signedCashModificationAmount({ paymentAmount: 4000, priceDelta: 4000 })).toBe(4000);
    expect(signedCashModificationAmount({ paymentAmount: 0, priceDelta: 0 })).toBe(0);
    expect(signedCashModificationAmount({ paymentAmount: 4000, priceDelta: 4000, isRefund: true })).toBe(-4000);
  });
});

describe('accounting engine daily close', () => {
  test('uses the required gross and net profit equations', () => {
    const result = calculateDailyClose({
      salesTotal: 1000,
      costOfGoodsTotal: 600,
      costDataComplete: true,
      expensesTotal: 50,
      salaryPaymentsTotal: 100,
      salaryAdvancesTotal: 20,
      salaryPrimesTotal: 30,
    });
    expect(result.grossProfitTotal).toBe(400);
    expect(result.netProfitTotal).toBe(200);
  });

  test('withholds profit when historical cost is not fully verified', () => {
    const result = calculateDailyClose({
      salesTotal: 1000, costOfGoodsTotal: 600, costDataComplete: false,
      expensesTotal: 50, expensesComplete: true,
      salaryPaymentsTotal: 100, salaryAdvancesTotal: 20, salaryPrimesTotal: 30,
      payrollComplete: true,
    });
    expect(result.costOfGoodsTotal).toBe(600);
    expect(result.grossProfitTotal).toBeNull();
    expect(result.netProfitTotal).toBeNull();
    expect(result.costDataComplete).toBe(false);
    expect(result.profitDataComplete).toBe(false);
  });

  test('never turns missing historical cost into zero profit cost', () => {
    const result = calculateDailyClose({
      salesTotal: 1000,
      costOfGoodsTotal: null,
      costDataComplete: false,
      expensesTotal: 50,
      salaryPaymentsTotal: 0,
      salaryAdvancesTotal: 0,
      salaryPrimesTotal: 0,
    });
    expect(result.costOfGoodsTotal).toBeNull();
    expect(result.grossProfitTotal).toBeNull();
    expect(result.netProfitTotal).toBeNull();
  });

  test('calculates expected drawer cash including opening float and net manual movements', () => {
    const result = calculateDailyClose({
      salesTotal: 1000,
      costOfGoodsTotal: 400,
      costDataComplete: true,
      expensesTotal: 0,
      salaryPaymentsTotal: 0,
      salaryAdvancesTotal: 0,
      salaryPrimesTotal: 0,
      cashDataComplete: true,
      cash: {
        openingBalance: 500,
        cashSales: 200,
        cashVersements: 100,
        cashCreditCollections: 75,
        deliveryPayouts: 25,
        cashExpenses: 50,
        cashSalaries: 0,
        cashAdvances: 0,
        cashBonuses: 0,
        cashRefunds: 20,
        otherCashOutflows: 10,
      },
    });
    expect(result.cashExpected).toBe(795);
  });

  test('uses cash register opening float plus pre-day cash movements and only manual same-day movements', () => {
    const result = require('../../../src/services/accounting-engine').summarizeCashRegisterSessions([
      {
        register_id: 'register-a',
        register_opendate: '2026-11-20T08:00:00Z',
        register_closedate: '2026-11-25T20:00:00Z',
        opening_float: 100,
        cashInOutDetail: [
          { date: '2026-11-22T18:00:00Z', cashin_amount: 20, cashout_amount: 5, source: 'manual' },
          { date: '2026-11-23T10:00:00Z', cashin_amount: 10, cashout_amount: 15, source: 'manual' },
          { date: '2026-11-23T11:00:00Z', cashin_amount: 50, cashout_amount: 0, source: 'credit_settlement' },
          { date: '2026-11-23T12:00:00Z', cashin_amount: 30, cashout_amount: 0, source: 'versement_initial_deposit' },
          { date: '2026-11-23T13:00:00Z', cashin_amount: 70, cashout_amount: 0, source: 'versement_settlement' },
        ],
      },
    ], '2026-11-23T00:00:00Z', '2026-11-24T00:00:00Z');
    expect(result.openingBalance).toBe(115);
    expect(result.otherCashOutflows).toBe(5);
    expect(result.complete).toBe(true);
  });

  test('ignores malformed sessions that were already closed before the report day', () => {
    const result = require('../../../src/services/accounting-engine').summarizeCashRegisterSessions([
      { register_closedate: '2026-11-22T20:00:00Z' },
      {
        register_id: 'register-a',
        register_opendate: '2026-11-23T08:00:00Z',
        opening_float: 250,
        cashInOutDetail: [],
      },
    ], '2026-11-23T00:00:00Z', '2026-11-24T00:00:00Z');
    expect(result.openingBalance).toBe(250);
    expect(result.complete).toBe(true);
  });

  test('does not let sessions closed before the report day invalidate its zero opening baseline', () => {
    const result = require('../../../src/services/accounting-engine').summarizeCashRegisterSessions([
      { register_id: 'register-old', register_opendate: '2026-11-20T08:00:00Z', register_closedate: '2026-11-22T20:00:00Z', opening_float: 100, cashInOutDetail: [] },
    ], '2026-11-23T00:00:00Z', '2026-11-24T00:00:00Z');
    expect(result).toMatchObject({ openingBalance: 0, otherCashOutflows: 0, complete: true, unresolved: 0 });
  });

  test('does not add a second cashier session opening float for the same physical register', () => {
    const result = require('../../../src/services/accounting-engine').summarizeCashRegisterSessions([
      {
        _id: 'session-1', register_id: 'register-a',
        register_opendate: '2026-11-22T08:00:00Z',
        register_closedate: '2026-11-23T12:00:00Z',
        opening_float: 100,
        cashInOutDetail: [
          { date: '2026-11-22T18:00:00Z', cashin_amount: 20, cashout_amount: 5, source: 'manual' },
          { date: '2026-11-23T09:00:00Z', cashin_amount: 0, cashout_amount: 10, source: 'manual' },
        ],
      },
      {
        _id: 'session-2', register_id: 'register-a',
        register_opendate: '2026-11-23T12:30:00Z',
        register_closedate: '2026-11-23T20:00:00Z',
        opening_float: 105,
        cashInOutDetail: [],
      },
    ], '2026-11-23T00:00:00Z', '2026-11-24T00:00:00Z');
    expect(result.openingBalance).toBe(115);
    expect(result.otherCashOutflows).toBe(10);
    expect(result.complete).toBe(true);
  });

  test('uses a zero opening float when the branch has no register-session records', () => {
    const result = require('../../../src/services/accounting-engine').summarizeCashRegisterSessions([], '2026-11-23T00:00:00Z', new Date('2026-11-24T00:00:00Z'));
    expect(result).toMatchObject({ openingBalance: 0, otherCashOutflows: 0, complete: true, unresolved: 0 });
  });

  test('calculates expected drawer cash from sales, settled F6 and cash debt collections', () => {
    const result = calculateDailyClose({
      salesTotal: 363200, costOfGoodsTotal: 195094, costDataComplete: true,
      expensesTotal: 0, salaryPaymentsTotal: 0, salaryAdvancesTotal: 0, salaryPrimesTotal: 0,
      expensesComplete: true, payrollComplete: true, cashDataComplete: true,
      cash: {
        openingBalance: 0, otherCashOutflows: 0, cashSales: 275800,
        cashVersements: 32400, cashCreditCollections: 3200,
        cashExpenses: 0, cashSalaries: 0, cashAdvances: 0, cashBonuses: 0, cashRefunds: 0,
      },
    });
    expect(result.cashExpected).toBe(311400);
    expect(result.cashDataComplete).toBe(true);
  });

  test('classifies credit and avoir returns separately from physical refunds', () => {
    const { classifyRefundTender } = require('../../../src/services/accounting-engine');
    expect(classifyRefundTender('cash')).toBe('CASH');
    expect(classifyRefundTender('TPE')).toBe('TPE');
    expect(classifyRefundTender('BaridiMob')).toBe('BaridiMob');
    expect(classifyRefundTender('Crédit')).toBe('CREDIT');
    expect(classifyRefundTender('Avoir')).toBe('CREDIT');
    expect(classifyRefundTender('')).toBe('UNKNOWN');
  });

  test('returns a provisional cash total when amounts are known but register evidence is incomplete', () => {
    const result = calculateDailyClose({
      salesTotal: 1000, costOfGoodsTotal: 400, costDataComplete: true,
      expensesTotal: 0, salaryPaymentsTotal: 0, salaryAdvancesTotal: 0, salaryPrimesTotal: 0,
      cashDataComplete: false,
      cash: {
        openingBalance: 0, cashSales: 9200, cashVersements: 4000,
        cashCreditCollections: 0, deliveryPayouts: 0, cashExpenses: 0,
        cashSalaries: 0, cashAdvances: 0, cashBonuses: 0, cashRefunds: 0,
        otherCashOutflows: 0,
      },
    });
    expect(result.cashExpected).toBeNull();
    expect(result.cashDataComplete).toBe(false);
  });

  test('keeps cash unavailable when a required daily cash-flow component is unknown', () => {
    const result = calculateDailyClose({
      salesTotal: 10, costOfGoodsTotal: 5, costDataComplete: true,
      expensesTotal: 0, salaryPaymentsTotal: 0, salaryAdvancesTotal: 0, salaryPrimesTotal: 0,
      cashDataComplete: false,
      cash: { cashSales: null },
    });
    expect(result.cashExpected).toBeNull();
  });
});


describe('historical sale cost reconstruction', () => {
  const { summarizeHistoricalSaleCosts } = require('../../../src/services/accounting-engine');
  test('uses sale-line historical totals rather than current Catalogue prices', () => {
    const result = summarizeHistoricalSaleCosts([{ total_companyprice: 99999, items: [
      { item_quantity: 2, company_price_total: 1400 }, { quantity: 3, company_price: 250 },
    ] }]);
    expect(result).toMatchObject({ amount: 2150, complete: true, unresolvedLines: 0 });
  });
  test('uses historical ticket COGS when old sale lines are missing', () => {
    const result = summarizeHistoricalSaleCosts([{ items: [], historical_total_companyprice: '1800' }]);
    expect(result).toMatchObject({ amount: 1800, complete: true, salesWithoutItemLines: 0, estimatedSales: 1 });
  });
  test('falls back to historical ticket total when a line has no saved cost', () => {
    const result = summarizeHistoricalSaleCosts([{ historical_total_companyprice: 2200, items: [
      { item_quantity: 2, item_id: 'old-item-without-cost' },
    ] }]);
    expect(result).toMatchObject({ amount: 2200, complete: true, estimatedSales: 1 });
  });
  test('does not subtract returned quantities or consult current Catalogue costs', () => {
    const result = summarizeHistoricalSaleCosts([{ items: [{ item_quantity: 4, company_price_total: 2000 }],
      items_return: [{ returnArray: { returnValue: [{ item_quantity: 4, company_price_total: 2000 }] } }] }]);
    expect(result.amount).toBe(2000);
  });
  test('keeps genuinely unknown historical cost explicit', () => {
    const result = summarizeHistoricalSaleCosts([{ items: [{ item_quantity: 2, item_id: 'missing' }] }]);
    expect(result).toMatchObject({ amount: 0, complete: false, unresolvedLines: 1 });
  });
});

describe('returns never reverse merchandise cost', () => {
  test('records the returned sale amount but leaves merchandise cost untouched', () => {
    const result = summarizeSaleReturns([
      {
        sales_id: 'SALE-1',
        items: [{ item_id: 'item-1', item_quantity: 2, company_price: 1780 }],
        items_return: [{
          returnArray: {
            returnDate: '2026-11-23T10:00:00.000Z',
            itemsTotalAmount: 5000,
            returnValue: [{ item_id: 'item-1', item_quantity: 2, company_price_total: 3560 }],
          },
        }],
      },
    ], '2026-11-23T00:00:00.000Z', '2026-11-24T00:00:00.000Z', {
      // Even a current Catalogue cost is deliberately irrelevant to a return.
      catalogueCosts: new Map([['item-1', 3100]]),
    });
    expect(result.amount).toBe(5000);
    expect(result.itemsCount).toBe(2);
    expect(result.cost).toBe(0);
    expect(result.costComplete).toBe(true);
  });

  test('an unresolved returned item does not make merchandise cost incomplete or reverse it', () => {
    const result = summarizeSaleReturns([
      {
        sales_id: 'SALE-2',
        items_return: [{
          returnArray: {
            returnDate: '2026-11-23T10:00:00.000Z',
            itemsTotalAmount: 100,
            returnValue: [{ item_id: 'missing-item', item_quantity: 1, company_price_total: 230 }],
          },
        }],
      },
    ], '2026-11-23T00:00:00.000Z', '2026-11-24T00:00:00.000Z');
    expect(result.amount).toBe(100);
    expect(result.cost).toBe(0);
    expect(result.costComplete).toBe(true);
  });
});

describe('accounting engine historical receivables', () => {
  const end = new Date('2026-11-23T00:00:00.000Z');

  test('adds back collections made after the selected closing date', () => {
    const result = reconstructOutstandingAsOf({
      end,
      transactions: [{ sale_id: 'S-1', created_date: '2026-11-20T10:00:00Z', pending: 20 }],
      creditPayments: [{ amount: 30, received_at: '2026-11-24T10:00:00Z', allocations: [{ transaction_id: 't1', sale_id: 'S-1', amount: 30 }] }],
    });
    expect(result.amount).toBe(50);
    expect(result.complete).toBe(true);
  });

  test('reverses a started F6 final payment from receivables but flags unfinished recovery', () => {
    const result = reconstructOutstandingAsOf({
      end,
      versements: [{
        status: 'settling', sale_key: 'F6-SETTLING', sale_date: '2026-11-20T10:00:00Z',
        sale_total: 100, initial_amount: 30, initial_recorded_amount: 30,
        initial_collected_at: '2026-11-20T10:00:00Z', remaining: 70,
        settlement_started_at: '2026-11-22T10:00:00Z', settlement_started_amount: 70,
        settlement_started_method: 'cash',
      }],
    });
    expect(result.amount).toBe(0);
    expect(result.complete).toBe(false);
    expect(result.unresolved).toBe(1);
  });

  test('does not leave receivables for a cancelled F6 order whose ledger is retained', () => {
    const result = reconstructOutstandingAsOf({
      end,
      versements: [{
        status: 'cancelled', sale_key: 'F6-CANCELLED', sale_date: '2026-11-20T10:00:00Z',
        sale_total: 100, initial_amount: 30, initial_recorded_amount: 30,
        initial_collected_at: '2026-11-20T10:00:00Z', remaining: 70,
      }],
    });
    expect(result).toMatchObject({ amount: 0, complete: true, unresolved: 0 });
  });

  test('adds collections once across multiple debt rows', () => {
    const result = reconstructOutstandingAsOf({
      end,
      transactions: [
        { _id: 't1', sale_id: 'S-1', created_date: '2026-11-20T10:00:00Z', pending: 20 },
        { _id: 't2', sale_id: 'S-2', created_date: '2026-11-21T10:00:00Z', pending: 10 },
      ],
      creditPayments: [{ amount: 30, received_at: '2026-11-24T10:00:00Z', allocations: [{ transaction_id: 't1', sale_id: 'S-1', amount: 30 }] }],
    });
    expect(result.amount).toBe(60);
  });

  test('does not add collections allocated to a debt created after the selected day', () => {
    const result = reconstructOutstandingAsOf({
      end,
      transactions: [{ _id: 't-new', sale_id: 'S-new', created_date: '2026-11-24T10:00:00Z', pending: 0 }],
      creditPayments: [{ amount: 25, received_at: '2026-11-25T10:00:00Z', allocations: [{ transaction_id: 't-new', sale_id: 'S-new', amount: 25 }] }],
    });
    expect(result.amount).toBe(0);
    expect(result.complete).toBe(true);
  });

  test('reverses later edits and returns when reconstructing an earlier balance', () => {
    const result = reconstructOutstandingAsOf({
      end,
      transactions: [{ sale_id: 'S-2', created_date: '2026-11-20T10:00:00Z', pending: 40 }],
      editAdjustments: [{ sale_id: 'S-2', amount: 10, created_at: '2026-11-24T10:00:00Z' }],
      returns: [{ sale_id: 'S-2', amount: 5, date: '2026-11-25T10:00:00Z' }],
    });
    expect(result.amount).toBe(35);
  });

  test('applies a sale-level edit only once when the sale has multiple debt rows', () => {
    const result = reconstructOutstandingAsOf({
      end,
      transactions: [
        { _id: 't1', sale_id: 'S-5', created_date: '2026-11-20T10:00:00Z', pending: 20 },
        { _id: 't2', sale_id: 'S-5', created_date: '2026-11-20T10:00:00Z', pending: 10 },
      ],
      editAdjustments: [{ sale_id: 'S-5', sales_id: 'S-5', amount: 5, created_at: '2026-11-24T10:00:00Z' }],
    });
    expect(result.amount).toBe(25);
  });

  test('applies a sale-only legacy allocation once across multiple debt rows', () => {
    const result = reconstructOutstandingAsOf({
      end,
      transactions: [
        { _id: 't1', sale_id: 'S-6', created_date: '2026-11-20T10:00:00Z', pending: 5 },
        { _id: 't2', sale_id: 'S-6', created_date: '2026-11-20T10:00:00Z', pending: 5 },
      ],
      creditPayments: [{
        amount: 3,
        received_at: '2026-11-24T10:00:00Z',
        allocations: [{ sale_id: 'S-6', amount: 3 }],
      }],
    });
    expect(result.amount).toBe(13);
    expect(result.complete).toBe(true);
  });

  test('reconstructs an unsettled Versement without counting its initial deposit twice', () => {
    const result = reconstructOutstandingAsOf({
      end,
      versements: [{
        sale_key: 'S-3', sale_date: '2026-11-20T10:00:00Z',
        created_at: '2026-11-20T10:05:00Z', initial_collected_at: '2026-11-20T10:05:00Z',
        initial_amount: 30, remaining: 70, sale_total: 100,
      }],
    });
    expect(result.amount).toBe(70);
  });

  test('adds a later Versement settlement back to the earlier outstanding balance', () => {
    const result = reconstructOutstandingAsOf({
      end,
      versements: [{
        sale_key: 'S-4', sale_date: '2026-11-20T10:00:00Z',
        created_at: '2026-11-20T10:05:00Z', initial_collected_at: '2026-11-20T10:05:00Z',
        initial_amount: 30, remaining: 0, sale_total: 100,
        settlement: { amount: 70, method: 'cash', settled_at: '2026-11-24T10:00:00Z' },
      }],
    });
    expect(result.amount).toBe(70);
  });
});

describe('sale payment event classification', () => {
  const { aggregateSalePaymentEvents, normalizeTenderName, isCashTender } = require('../../../src/services/accounting-engine');
  const start = '2026-11-23T00:00:00.000Z';
  const end = '2026-11-24T00:00:00.000Z';

  test('normalizes cash, TPE and BaridiMob tender labels', () => {
    expect(normalizeTenderName('cash')).toBe('CASH');
    expect(normalizeTenderName('card')).toBe('TPE');
    expect(normalizeTenderName('bank_transfer')).toBe('BaridiMob');
    expect(isCashTender('CASH')).toBe(true);
    expect(isCashTender('TPE')).toBe(false);
  });

  test('uses dated sale payments and excludes separately recorded credit collections', () => {
    const result = aggregateSalePaymentEvents([{
      date: start,
      payments: [
        { amount: 50, date: '2026-11-23T10:00:00Z', method: 'cash' },
        { amount: 20, date: '2026-11-23T11:00:00Z', method: 'card' },
        { amount: 30, date: '2026-11-23T12:00:00Z', method: 'bank_transfer' },
        { amount: 40, date: '2026-11-23T13:00:00Z', method: 'cash', origin: { type: 'credit_settlement' } },
        { amount: 25, date: '2026-11-24T10:00:00Z', method: 'cash' },
      ],
    }], start, end);
    expect(result.complete).toBe(true);
    expect(result.details).toEqual(expect.arrayContaining([
      expect.objectContaining({ payment_mode: 'CASH', sale_payment: 50 }),
      expect.objectContaining({ payment_mode: 'TPE', sale_payment: 20 }),
      expect.objectContaining({ payment_mode: 'BaridiMob', sale_payment: 30 }),
    ]));
    expect(result.details.reduce((sum, row) => sum + row.sale_payment, 0)).toBe(100);
  });

  test('uses the replacement multi-payment split instead of stale original payment events after a same-day sale edit', () => {
    const result = aggregateSalePaymentEvents([{
      date: start,
      _replace_payment_events: true,
      payments: [{ amount: 4500, date: start, method: 'cash' }],
      multi_payment: { Cash: 1500, TPE: 3000 },
    }], start, end);
    expect(result.complete).toBe(true);
    expect(result.details).toEqual(expect.arrayContaining([
      expect.objectContaining({ payment_mode: 'CASH', sale_payment: 1500 }),
      expect.objectContaining({ payment_mode: 'TPE', sale_payment: 3000 }),
    ]));
    expect(result.details.reduce((sum, row) => sum + row.sale_payment, 0)).toBe(4500);
  });

  test('recovers a malformed legacy payment ledger from the sale saved multi-payment split', () => {
    const result = aggregateSalePaymentEvents([{
      date: start,
      payments: [{ amount: 300, method: '' }, { amount: null, method: 'cash' }],
      multi_payment: { Cash: 100, TPE: 200 },
    }], start, end);
    expect(result.complete).toBe(true);
    expect(result.details).toEqual(expect.arrayContaining([
      expect.objectContaining({ payment_mode: 'CASH', sale_payment: 100 }),
      expect.objectContaining({ payment_mode: 'TPE', sale_payment: 200 }),
    ]));
    expect(result.details.reduce((sum, row) => sum + row.sale_payment, 0)).toBe(300);
  });

  test('falls back to saved legacy multi-payment data only when no event ledger exists', () => {
    const result = aggregateSalePaymentEvents([{
      date: start,
      multi_payment: { Cash: 80, TPE: 20, Credit: 10 },
    }], start, end);
    expect(result.complete).toBe(true);
    expect(result.details.reduce((sum, row) => sum + row.sale_payment, 0)).toBe(100);
  });

  test('accepts legacy payment event field names and inherits the sale date', () => {
    const result = aggregateSalePaymentEvents([{
      date: start,
      payments: [
        { payment_mode: 'cash', sale_payment: 120 },
        { type: 'card', paid_amount: 80 },
      ],
    }], start, end);
    expect(result.complete).toBe(true);
    expect(result.details).toEqual(expect.arrayContaining([
      expect.objectContaining({ payment_mode: 'CASH', sale_payment: 120 }),
      expect.objectContaining({ payment_mode: 'TPE', sale_payment: 80 }),
    ]));
  });

  test('accepts Unix epoch timestamps stored as numeric strings in legacy payment events', () => {
    const timestamp = String(Date.parse('2026-11-23T10:00:00.000Z'));
    const result = aggregateSalePaymentEvents([{
      date: start,
      payments: [{ amount: 1250, method: 'cash', date: timestamp }],
    }], start, end);
    expect(result.complete).toBe(true);
    expect(result.details).toEqual([
      expect.objectContaining({ payment_mode: 'CASH', sale_payment: 1250 }),
    ]);
  });

  test('recovers object-shaped legacy payments stored directly in the payments field', () => {
    const result = aggregateSalePaymentEvents([{
      date: start,
      payments: { Cash: 800, TPE: 200 },
    }], start, end);
    expect(result.complete).toBe(true);
    expect(result.details).toEqual(expect.arrayContaining([
      expect.objectContaining({ payment_mode: 'CASH', sale_payment: 800 }),
      expect.objectContaining({ payment_mode: 'TPE', sale_payment: 200 }),
    ]));
  });

  test('marks missing payment event dates or methods as incomplete', () => {
    const result = aggregateSalePaymentEvents([{
      date: start,
      payments: [{ amount: 20, method: '' }],
    }], start, end);
    expect(result.complete).toBe(false);
  });

  test('marks negative sale payment amounts incomplete instead of silently dropping them', () => {
    const result = aggregateSalePaymentEvents([{
      date: start,
      payments: [{ amount: -25, method: 'cash', date: start }],
    }], start, end);
    expect(result.complete).toBe(false);
    expect(result.details).toEqual([]);
  });
});


describe('F6 Versement payment dates', () => {
  const start = '2026-11-23T00:00:00.000Z';
  const end = '2026-11-24T00:00:00.000Z';

  test('does not count a pending Versement deposit in sales or cash closing before full settlement', () => {
    const result = aggregateVersementPaymentEvents([{
      status: 'pending', sale_total: 100, initial_amount: 30, initial_recorded_amount: 30,
      initial_method: 'cash', initial_collected_at: '2026-11-23T10:00:00Z',
      created_at: '2026-11-23T10:00:00Z', remaining: 70,
    }], start, end);
    expect(result).toMatchObject({ total: 0, cashTotal: 0, complete: true });
    expect(result.details).toEqual([]);
    expect(result.cashDetails).toEqual([]);
  });

  test('tracks cash from an interrupted settlement but withholds sale recognition until recovery', () => {
    const result = aggregateVersementPaymentEvents([{
      status: 'settling', sale_total: 100, initial_recorded_amount: 30,
      initial_method: 'cash', initial_collected_at: '2026-11-22T10:00:00Z',
      settlement_started_at: '2026-11-23T11:00:00Z',
      settlement_started_amount: 70, settlement_started_method: 'cash',
    }], start, end);
    expect(result.total).toBe(0);
    expect(result.cashTotal).toBe(70);
    expect(result.complete).toBe(false);
    expect(result.cashDetails).toEqual([expect.objectContaining({ payment_mode: 'CASH', amount: 70 })]);
  });

  test('keeps a cancelled F6 deposit as a real cash event without recognizing a sale', () => {
    const result = aggregateVersementPaymentEvents([{
      status: 'cancelled', sale_total: 100, initial_recorded_amount: 30,
      initial_method: 'cash', initial_collected_at: '2026-11-23T10:00:00Z',
      remaining: 70,
    }], start, end);
    expect(result.total).toBe(0);
    expect(result.cashTotal).toBe(30);
    expect(result.complete).toBe(true);
  });

  test('recognizes the full sale on settlement day but only current-day cash in drawer', () => {
    const result = aggregateVersementPaymentEvents([{
      status: 'settled', sale_total: 100, initial_amount: 30, initial_recorded_amount: 30,
      initial_method: 'cash', initial_collected_at: '2026-11-22T10:00:00Z',
      settlement: { amount: 70, method: 'tpe', settled_at: '2026-11-23T11:00:00Z' },
      settled_at: '2026-11-23T11:00:00Z',
    }], start, end);
    expect(result).toMatchObject({ total: 100, cashTotal: 30, complete: true });
    expect(result.details).toEqual(expect.arrayContaining([
      expect.objectContaining({ payment_mode: 'CASH', amount: 30 }),
      expect.objectContaining({ payment_mode: 'TPE', amount: 70 }),
    ]));
    expect(result.cashDetails).toEqual(expect.arrayContaining([
      expect.objectContaining({ payment_mode: 'CASH', amount: 30 }),
      expect.objectContaining({ payment_mode: 'TPE', amount: 70 }),
    ]));
  });

  test('keeps actual F6 overpayment in cash movements but never inflates recognized sales', () => {
    const result = aggregateVersementPaymentEvents([{
      status: 'settled', sale_total: 100, initial_recorded_amount: 120,
      initial_method: 'cash', initial_collected_at: '2026-11-23T09:00:00Z',
      settlement: { amount: 0, method: 'none', settled_at: '2026-11-23T11:00:00Z' },
    }], start, end);
    expect(result.total).toBe(100);
    expect(result.cashTotal).toBe(120);
    expect(result.complete).toBe(false);
    expect(result.details).toEqual([expect.objectContaining({ payment_mode: 'CASH', amount: 100 })]);
  });

  test('counts both deposit and final payment when both were received on the same day', () => {
    const result = aggregateVersementPaymentEvents([{
      status: 'settled', sale_total: 100, initial_amount: 30, initial_recorded_amount: 30,
      initial_method: 'baridimob', initial_collected_at: '2026-11-23T09:00:00Z',
      settlement: { amount: 70, method: 'cash', settled_at: '2026-11-23T11:00:00Z' },
    }], start, end);
    expect(result).toMatchObject({ total: 100, cashTotal: 70, complete: true });
    expect(result.details).toEqual(expect.arrayContaining([
      expect.objectContaining({ payment_mode: 'BaridiMob', amount: 30 }),
      expect.objectContaining({ payment_mode: 'CASH', amount: 70 }),
    ]));
  });
});

describe('daily close sale return reconciliation', () => {
  test('subtracts dated returned merchandise revenue and its persisted returned COGS', () => {
    const result = summarizeSaleReturns([{
      sales_id: 'S-RET-1',
      sale_original_snapshot: { items: [
        { item_id: 'ret-a', item_quantity: 2, company_price_total: 20 },
        { item_id: 'ret-b', item_quantity: 1, company_price_total: 8 },
      ] },
      items_return: [
        { returnArray: { returnDate: '2026-11-23T10:00:00Z', itemsTotalAmount: 45, returnValue: [
          { item_id: 'ret-a', item_quantity: 2, company_price_total: 20 },
          { item_id: 'ret-b', item_quantity: 1, company_price_total: 8 },
        ] } },
        { returnArray: { returnDate: '2026-11-24T10:00:00Z', itemsTotalAmount: 10, returnValue: [
          { item_quantity: 1, company_price_total: 4 },
        ] } },
      ],
    }], '2026-11-23T00:00:00Z', '2026-11-24T00:00:00Z');
    expect(result).toMatchObject({ amount: 45, cost: 28, complete: true, costComplete: true, count: 1 });
    expect(result.events).toHaveLength(2);
  });

  test('does not invent returned COGS when the return snapshot has no cost', () => {
    const result = summarizeSaleReturns([{
      sales_id: 'S-RET-2',
      items_return: [{ returnArray: { returnDate: '2026-11-23T10:00:00Z', itemsTotalAmount: 10, returnValue: [
        { item_quantity: 1, item_price: 10 },
      ] } }],
    }], '2026-11-23T00:00:00Z', '2026-11-24T00:00:00Z');
    expect(result.amount).toBe(10);
    expect(result.costComplete).toBe(false);
  });
});

describe('sale return historical cost snapshots', () => {
  test('uses original invoice unit cost, not the catalogue cost recorded at return time', () => {
    const result = summarizeSaleReturns([{
      sales_id: 'S-RET-COST',
      sale_original_snapshot: { items: [
        { item_id: 'item-1', item_quantity: 4, company_price_total: 80 },
      ] },
      items_return: [{ returnArray: { returnDate: '2026-11-23T10:00:00Z', itemsTotalAmount: 30, returnValue: [
        { item_id: 'item-1', item_quantity: 2, company_price_total: 120 },
      ] } }],
    }], '2026-11-23T00:00:00Z', '2026-11-24T00:00:00Z');
    expect(result.cost).toBe(40);
    expect(result.costComplete).toBe(true);
  });
});

test('return-only day keeps returned COGS as a negative adjustment instead of clamping it to zero', () => {
  const returned = summarizeSaleReturns([{
    sales_id: 'S-RET-ONLY',
    sale_original_snapshot: { items: [{ item_id: 'item-2', item_quantity: 1, company_price_total: 30 }] },
    items_return: [{ returnArray: { returnDate: '2026-11-23T10:00:00Z', itemsTotalAmount: 50, returnValue: [
      { item_id: 'item-2', item_quantity: 1, company_price_total: 90 },
    ] } }],
  }], '2026-11-23T00:00:00Z', '2026-11-24T00:00:00Z');
  expect(Math.round((0 - returned.cost) * 100) / 100).toBe(-30);
});


describe('fourteen-day business accounting regression fixture', () => {
  test('keeps sales, returns, profit and cash-flow events separate across two weeks', () => {
    const { parseAmount, calculateDailyClose, summarizeSaleReturns, aggregateSalePaymentEvents } =
      require('../../../src/services/accounting-engine');
    expect(parseAmount('1,200.50')).toBe(1200.5);
    expect(parseAmount('1 200,50 DZD')).toBe(1200.5);
    const daily = Array.from({ length: 14 }, (_, index) => {
      const start = new Date(Date.UTC(2026, 10, 1 + index));
      const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
      const result = calculateDailyClose({
        salesTotal: '1,000.00', costOfGoodsTotal: '600,00', costDataComplete: true,
        expensesTotal: '50,00', salaryPaymentsTotal: 100, salaryAdvancesTotal: 20,
        salaryPrimesTotal: 30, cashDataComplete: true,
        cash: { cashSales: '200,00', cashVersements: 100, cashCreditCollections: 75,
          cashExpenses: 50, cashSalaries: 0, cashAdvances: 0, cashBonuses: 0,
          cashRefunds: 20, deliveryPayouts: 9999, openingBalance: 500, otherCashOutflows: 0 },
      });
      const payments = aggregateSalePaymentEvents([{
        date: start.toISOString(), payments: [
          { amount: '50,00', method: 'cash', date: start.toISOString() },
          { amount: '20.00', method: 'card', date: start.toISOString() },
          { amount: '30,00', method: 'bank_transfer', date: start.toISOString() },
          { amount: '75,00', method: 'cash', date: start.toISOString(), origin: { type: 'credit_settlement' } },
        ],
      }], start, end);
      expect(payments.complete).toBe(true);
      expect(payments.details.reduce((sum, row) => sum + row.sale_payment, 0)).toBe(100);
      expect(result.grossProfitTotal).toBe(400);
      expect(result.netProfitTotal).toBe(200);
      expect(result.cashExpected).toBe(305);
      return result;
    });
    expect(daily).toHaveLength(14);
    expect(daily.reduce((sum, row) => sum + row.grossProfitTotal, 0)).toBe(5600);
    expect(daily.reduce((sum, row) => sum + row.netProfitTotal, 0)).toBe(2800);
    expect(daily.reduce((sum, row) => sum + row.cashExpected, 0)).toBe(4270);
    const returned = summarizeSaleReturns([{
      sales_id: 'LEGACY-RETURN-14D',
      sale_original_snapshot: { items: [{ item_id: 'legacy-item', item_quantity: 2, company_price_total: 40 }] },
      items_return: [{ returnArray: { returnDate: '2026-11-07T12:00:00Z', itemsTotalAmount: '60,00',
        returnValue: [{ item_id: 'legacy-item', item_quantity: 1 }] } }],
    }], '2026-11-01T00:00:00Z', '2026-11-15T00:00:00Z');
    expect(returned).toMatchObject({ amount: 60, cost: 20, count: 1, itemsCount: 1, complete: true, costComplete: true });
    const outstanding = require('../../../src/services/accounting-engine').reconstructOutstandingAsOf({
      end: '2026-11-15T00:00:00Z',
      transactions: [{ _id: 'tx-legacy', sale_id: 'sale-legacy', pending: '100,00', created_date: '2026-11-01T10:00:00Z' }],
      creditPayments: [{ received_at: '2026-11-20T10:00:00Z', amount: '20,00',
        allocations: [{ transaction_id: 'tx-legacy', amount: '20,00' }] }],
      editAdjustments: [{ sale_id: 'sale-legacy', created_at: '2026-11-20T10:00:00Z', amount: '5,00' }],
      returns: [{ sale_id: 'sale-legacy', date: '2026-11-20T10:00:00Z', amount: '10,00' }],
      versements: [{ sale_id: 'sale-versement', sale_date: '2026-11-01T10:00:00Z',
        sale_total: '150,00', initial_amount: '50,00', initial_collected_at: '2026-11-01T10:00:00Z',
        settlement: { amount: '20,00', settled_at: '2026-11-20T10:00:00Z' }, remaining: '80,00' }],
    });
    expect(outstanding).toMatchObject({ amount: 225, complete: true, unresolved: 0 });
  });
});


test('recognizes the full F6 amount only on its settlement day and splits it by its original and final tenders', () => {
  const versement = [{
    status: 'settled', sale_total: 6000, initial_recorded_amount: 1000, initial_amount: 1000,
    initial_method: 'cash', initial_collected_at: '2026-11-05T10:00:00Z', created_at: '2026-11-05T10:00:00Z',
    settlement: { amount: 5000, method: 'TPE', settled_at: '2026-11-07T12:00:00Z' },
  }];
  const advanceDay = aggregateVersementPaymentEvents(versement, '2026-11-05T00:00:00Z', '2026-11-06T00:00:00Z');
  expect(advanceDay.total).toBe(0);
  // The deposit remains visible in Versements but is held out of the daily drawer total.
  expect(advanceDay.cashTotal).toBe(0);
  expect(advanceDay.cashDetails).toEqual([]);
  const settlementDay = aggregateVersementPaymentEvents(versement, '2026-11-07T00:00:00Z', '2026-11-08T00:00:00Z');
  expect(settlementDay.total).toBe(6000);
  // Reconcile the original 1,000 DA cash deposit together with the final tender on settlement day.
  expect(settlementDay.cashTotal).toBe(1000);
  expect(settlementDay.cashDetails).toEqual(expect.arrayContaining([
    expect.objectContaining({ payment_mode: 'CASH', amount: 1000 }),
    expect.objectContaining({ payment_mode: 'TPE', amount: 5000 }),
  ]));
  expect(settlementDay.details).toEqual(expect.arrayContaining([
    expect.objectContaining({ payment_mode: 'CASH', amount: 1000 }),
    expect.objectContaining({ payment_mode: 'TPE', amount: 5000 }),
  ]));
});


test('treats omitted legacy cash movement arrays as empty when register opening is valid', () => {
  const result = require('../../../src/services/accounting-engine').summarizeCashRegisterSessions([
    { register_id: 'legacy-register', register_opendate: '2026-11-23T08:00:00Z', register_closedate: '2026-11-23T20:00:00Z', opening_float: 500 },
  ], '2026-11-23T00:00:00Z', '2026-11-24T00:00:00Z');
  expect(result).toMatchObject({ openingBalance: 500, otherCashOutflows: 0, complete: true, unresolved: 0 });
});


describe('sale edit receivable reconciliation', () => {
  const { reconstructOutstandingAsOf } = require('../../../src/services/accounting-engine');
  const end = '2026-11-10T00:00:00Z';
  const transaction = { _id: 'tx-edit-1', sale_id: 'sale-edit-1', pending: 300, created_date: '2026-11-01T10:00:00Z' };

  test('a cash-collected edit difference does not change the original customer receivable', () => {
    const result = reconstructOutstandingAsOf({
      end,
      transactions: [transaction],
      editAdjustments: [{
        sale_id: 'sale-edit-1', amount: 200, receivable_adjustment: 0,
        payment_amount: 200, payment_mode: 'Cash', created_at: '2026-11-12T10:00:00Z',
      }],
    });
    expect(result).toMatchObject({ amount: 300, complete: true, unresolved: 0 });
  });

  test('a price reduction beyond the amount paid reduces receivable by only its unpaid portion', () => {
    const result = reconstructOutstandingAsOf({
      end,
      transactions: [{ ...transaction, pending: 100 }],
      editAdjustments: [{
        sale_id: 'sale-edit-1', amount: -500, receivable_adjustment: -200,
        payment_amount: -300, payment_mode: 'Cash', created_at: '2026-11-12T10:00:00Z',
      }],
    });
    expect(result).toMatchObject({ amount: 300, complete: true, unresolved: 0 });
  });
});


describe('selected-day drawer cash and receivable totals', () => {
  const { calculateDailyClose, reconstructOutstandingAsOf } = require('../../../src/services/accounting-engine');

  test('expected cash uses only cash sales, signed F2 changes, collections and specified cash outflows', () => {
    const result = calculateDailyClose({
      salesTotal: 1000,
      costOfGoodsTotal: 500,
      costDataComplete: true,
      expensesTotal: 50,
      cashDataComplete: true,
      cash: {
        cashSales: 200,
        cashSaleModifications: -50,
        cashVersements: 100,
        cashCreditCollections: 75,
        cashExpenses: 50,
        cashAdvances: 20,
        cashBonuses: 30,
        cashRefunds: 10,
        openingBalance: 500,
        cashSalaries: 900,
        otherCashOutflows: 700,
      },
    });
    expect(result.cashExpected).toBe(215);
  });
  test('negative F2 cash difference is subtracted from expected cash without absolute-value conversion', () => {
    const result = calculateDailyClose({
      cashDataComplete: true,
      cash: { cashSales: 10000, cashSaleModifications: -4000, cashVersements: 0, cashCreditCollections: 0, cashExpenses: 0, cashAdvances: 0, cashBonuses: 0, cashRefunds: 0 },
    });
    expect(result.cashExpected).toBe(6000);
  });

  test('positive and zero F2 cash differences retain their signed meaning', () => {
    const positive = calculateDailyClose({
      cashDataComplete: true,
      cash: { cashSales: 10000, cashSaleModifications: 4000, cashVersements: 0, cashCreditCollections: 0, cashExpenses: 0, cashAdvances: 0, cashBonuses: 0, cashRefunds: 0 },
    });
    const zero = calculateDailyClose({
      cashDataComplete: true,
      cash: { cashSales: 10000, cashSaleModifications: 0, cashVersements: 0, cashCreditCollections: 0, cashExpenses: 0, cashAdvances: 0, cashBonuses: 0, cashRefunds: 0 },
    });
    expect(positive.cashExpected).toBe(14000);
    expect(zero.cashExpected).toBe(10000);
  });


  test('credit remaining includes only sales and versements created on the selected date', () => {
    const result = reconstructOutstandingAsOf({
      end: '2026-11-11T00:00:00Z',
      saleDateStart: '2026-11-10T00:00:00Z',
      saleDateEnd: '2026-11-11T00:00:00Z',
      transactions: [
        { _id: 'old-debt', sale_id: 'old-sale', pending: 900, created_date: '2026-11-09T10:00:00Z' },
        { _id: 'today-debt', sale_id: 'today-sale', pending: 120, created_date: '2026-11-10T10:00:00Z' },
      ],
      versements: [
        { sale_key: 'old-f6', sale_date: '2026-11-09T10:00:00Z', sale_total: 300, initial_amount: 100, initial_recorded_amount: 100, initial_collected_at: '2026-11-09T10:00:00Z', remaining: 200 },
        { sale_key: 'today-f6', sale_date: '2026-11-10T10:00:00Z', sale_total: 150, initial_amount: 50, initial_recorded_amount: 50, initial_collected_at: '2026-11-10T10:00:00Z', remaining: 100 },
      ],
      orphanVersements: [
        { sales_id: 'old-orphan-f6', date: '2026-11-09T10:00:00Z', payment_pending: 400 },
      ],
    });
    expect(result).toMatchObject({ amount: 220, complete: true, unresolved: 0 });
  });
});

describe('legacy sale payment event normalization', () => {
  const { aggregateSalePaymentEvents } = require('../../../src/services/accounting-engine');
  const start = '2026-12-08T00:00:00.000Z';
  const end = '2026-12-09T00:00:00.000Z';

  test('reads a persisted JSON multi_payment split when old payment events are incomplete', () => {
    const result = aggregateSalePaymentEvents([{
      date: '2026-12-08T10:00:00.000Z',
      payment_mode: 'Mixed',
      payments: [{ amount: null, payment_mode: null }],
      multi_payment: JSON.stringify({ Cash: 1200, TPE: 800, BaridiMob: 500 }),
      sales_total: 2500,
      payment_status: 'paid',
    }], start, end);
    expect(result.complete).toBe(true);
    expect(result.details).toEqual(expect.arrayContaining([
      expect.objectContaining({ payment_mode: 'CASH', sale_payment: 1200 }),
      expect.objectContaining({ payment_mode: 'TPE', sale_payment: 800 }),
      expect.objectContaining({ payment_mode: 'BaridiMob', sale_payment: 500 }),
    ]));
  });

  test('uses stored event date wrappers and legacy tender aliases', () => {
    const result = aggregateSalePaymentEvents([{
      date: '2026-12-08T09:00:00.000Z',
      payments: [{ paid_at: { $date: '2026-12-08T11:00:00.000Z' }, payment_method: 'Espèces', paid_amount: '3500' }],
    }], start, end);
    expect(result).toMatchObject({ complete: true, details: [expect.objectContaining({ payment_mode: 'CASH', sale_payment: 3500 })] });
  });

  test('falls back to the sale date and saved single tender when legacy event dates are absent', () => {
    const result = aggregateSalePaymentEvents([{
      date: '2026-12-08T12:00:00.000Z',
      payments: [{ amount: 500, payment_mode: 'Cash' }],
      payment_mode: 'Cash',
      paid_amount: 500,
    }], start, end);
    expect(result.complete).toBe(true);
    expect(result.details).toEqual([expect.objectContaining({ payment_mode: 'CASH', sale_payment: 500 })]);
  });
});
