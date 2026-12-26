'use strict';
const { ObjectId } = require('mongodb');
const { reconcileReceivables } = require('../../../src/services/receivables-ledger');
function makeDb(seedSales = [], seedTransactions = []) {
  const sales = seedSales.map(row => ({ ...row }));
  const transactions = seedTransactions.map(row => ({ ...row }));
  return {
    sales, transactions,
    collection(name) {
      if (name === 'sales') return { find: () => ({ toArray: async () => sales }) };
      if (name === 'transaction') return {
        find: query => ({ toArray: async () => transactions.filter(row =>
          (query.sale_id.$in || []).some(id => String(id) === String(row.sale_id)) &&
          (!query.license || row.license === query.license) &&
          (!query.branch_id || query.branch_id.$in.some(id => String(id) === String(row.branch_id)))
        ) }),
        async insertOne(doc) { const _id = new ObjectId(); transactions.push({ ...doc, _id }); return { insertedId: _id }; },
        async updateOne(query, update) {
          const row = transactions.find(item => String(item._id) === String(query._id));
          if (row && update.$set) Object.assign(row, update.$set);
          return { matchedCount: row ? 1 : 0 };
        },
      };
      throw new Error('Unexpected collection ' + name);
    },
  };
}
describe('receivables-ledger reconciliation', () => {
  const customer = new ObjectId('64f000000000000000000001');
  const branch = new ObjectId('64f000000000000000000002');
  const license = 'lic-test';
  test('restores a missing ledger row from an unpaid POS sale even when partial_check is false', async () => {
    const sale = { _id: new ObjectId('64f000000000000000000003'), sales_id: '0000510', customer_id: customer, customer_name: 'Client', payment_status: 'Unpaid', partial_check: false, payment_pending: 750, sales_total: 750, branch_id: branch, license };
    const db = makeDb([sale]);
    const result = await reconcileReceivables(db, { license, branchId: branch });
    expect(result.created).toBe(1);
    expect(db.transactions).toHaveLength(1);
    expect(db.transactions[0].pending).toBe(750);
    expect(String(db.transactions[0].customer_id)).toBe(String(customer));
    await reconcileReceivables(db, { license, branchId: branch });
    expect(db.transactions).toHaveLength(1);
    expect(db.transactions[0].pending).toBe(750);
  });
  test('does not recreate or rewrite a manually neutralized migration debt row', async () => {
    const saleId = new ObjectId('64f000000000000000000007');
    const voided = {
      _id: new ObjectId('64f000000000000000000008'),
      sale_id: saleId, customer_id: customer, pending: 1200,
      is_voided: true, voided_reason: 'Already paid in old POS',
      license, branch_id: branch,
    };
    const sale = { _id: saleId, customer_id: customer, payment_pending: 1200, sales_total: 1200, branch_id: branch, license };
    const db = makeDb([sale], [voided]);
    const result = await reconcileReceivables(db, { license, branchId: branch });
    expect(result.created).toBe(0);
    expect(result.updated).toBe(0);
    expect(result.outstanding).toBe(0);
    expect(db.transactions).toHaveLength(1);
    expect(db.transactions[0].pending).toBe(1200);
    expect(db.transactions[0].is_voided).toBe(true);
    expect(db.transactions[0].voided_reason).toBe('Already paid in old POS');
  });
  test('updates an existing sale ledger to the sale balance and neutralizes duplicate rows', async () => {
    const saleId = new ObjectId('64f000000000000000000004');
    const sale = { _id: saleId, customer_id: customer, payment_pending: 300, sales_total: 900, branch_id: branch, license };
    const db = makeDb([sale], [
      { _id: new ObjectId('64f000000000000000000005'), sale_id: saleId, customer_id: customer, pending: 900, license, branch_id: branch },
      { _id: new ObjectId('64f000000000000000000006'), sale_id: String(saleId), customer_id: customer, pending: 900, license, branch_id: branch },
    ]);
    const result = await reconcileReceivables(db, { license, branchId: branch });
    expect(result.updated).toBe(1);
    expect(result.duplicates_neutralized).toBe(1);
    expect(db.transactions.map(row => row.pending)).toEqual([300, 0]);
  });
});
