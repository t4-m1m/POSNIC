'use strict';
const { ObjectId } = require('mongodb');
const asId = (value) => {
  if (value && typeof value === 'object' && !(value instanceof ObjectId)) value = value._id || value.id || value.customer_id || value;
  if (value == null || value === '') return null;
  const text = String(value);
  return ObjectId.isValid(text) ? new ObjectId(text) : text;
};
const idText = (value) => { const id = asId(value); return id == null ? '' : String(id); };
const money = (value) => {
  if (value === null || value === undefined || value === '') return NaN;
  const n = Number(value); return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
};
const round2 = (value) => Math.round((Number(value) || 0) * 100) / 100;
const salePending = (sale) => {
  const explicit = money(sale.payment_pending ?? sale.due_amount ?? sale.balance);
  if (Number.isFinite(explicit)) return Math.max(0, explicit);
  const total = money(sale.sales_total ?? sale.total ?? sale.items_total);
  const paid = money(sale.paid_amount ?? sale.partial_balance ?? 0);
  const status = String(sale.payment_status || '').trim().toLowerCase();
  if (status === 'unpaid') return Math.max(0, Number.isFinite(total) ? total : 0);
  if (status === 'partialy paid' || status === 'partially paid') return Math.max(0, (Number.isFinite(total) ? total : 0) - (Number.isFinite(paid) ? paid : 0));
  return 0;
};
async function syncSaleReceivable(db, sale, { license, branchId, now = new Date() } = {}) {
  if (!sale || !sale._id) return { skipped: true, reason: 'missing_sale_id' };
  const saleObjectId = asId(sale._id), customerId = asId(sale.customer_id || sale.customer);
  const pending = salePending(sale), saleTotal = round2(sale.sales_total ?? sale.total ?? sale.items_total ?? 0);
  const collection = db.collection('transaction');
  const keys = [...new Set([saleObjectId, String(sale._id), sale.sales_id, sale.sale_id].filter(v => v != null && String(v).trim() !== ''))];
  const query = { sale_id: { $in: keys } };
  if (license) query.license = license;
  const branch = branchId || sale.branch_id || sale.branch;
  if (branch) query.branch_id = { $in: [asId(branch), String(branch)] };
  const rows = await collection.find(query).toArray();
  const activeRows = rows.filter(row => row.is_voided !== true);
  if (rows.length && activeRows.length === 0) {
    return { skipped: true, reason: 'manually_voided_receivable', transaction_id: String(rows[0]._id || '') };
  }
  if (pending > 0.009 && !customerId) throw new Error('Sale ' + String(sale.sales_id || sale._id) + ' has an outstanding balance but no linked customer. Credit ledger was not changed.');
  if (pending <= 0.009 && rows.length === 0) return { skipped: true, reason: 'no_outstanding_balance' };
  const primary = activeRows[0] || null;
  const fields = {
    ...(customerId ? { customer_id: customerId } : {}),
    customer_name: String(sale.customer_name || primary?.customer_name || '').trim(),
    type: 'out', pending: pending > 0.009 ? pending : 0, sale_total: saleTotal,
    updated_date: now, license: license || sale.license,
    branch_id: branch ? asId(branch) : (primary?.branch_id || null),
    transaction_image: 'category.svg',
    description: pending > 0.009 ? (primary?.description || 'Sale credit') : 'Sale credit settled',
  };
  if (!primary && pending > 0.009) {
    const inserted = await collection.insertOne({
      ...fields, sale_id: saleObjectId, amount: round2(sale.wallet_amount || 0),
      created_date: sale.date || sale.created_date || sale.sale_date || now,
      description: 'Reconciled POS sale credit', reconciled_from_sale: true,
    });
    return { created: true, transaction_id: String(inserted.insertedId || ''), pending };
  }
  if (primary) {
    await collection.updateOne({ _id: primary._id }, { $set: fields });
    for (const duplicate of activeRows.slice(1)) {
      await collection.updateOne({ _id: duplicate._id }, { $set: {
        pending: 0, updated_date: now, reconciled_duplicate_of: primary._id,
        description: 'Duplicate sale-credit row reconciled; see primary ledger row',
      } });
    }
    return { updated: true, duplicates_neutralized: Math.max(0, activeRows.length - 1), pending };
  }
  return { skipped: true };
}
async function reconcileReceivables(db, { license, branchId, customerId, now = new Date() } = {}) {
  const query = {};
  if (license) query.license = license;
  if (branchId) query.branch_id = { $in: [asId(branchId), String(branchId)] };
  const sales = await db.collection('sales').find(query).toArray();
  let scanned = 0, created = 0, updated = 0, duplicatesNeutralized = 0, outstanding = 0;
  const requestedCustomer = customerId ? idText(customerId) : '';
  for (const sale of sales) {
    if (!sale || sale.is_deleted === true || String(sale.status || '').toLowerCase() === 'cancelled') continue;
    const saleCustomer = idText(sale.customer_id || sale.customer);
    if (!saleCustomer || (requestedCustomer && saleCustomer !== requestedCustomer)) continue;
    const pending = salePending(sale);
    if (pending <= 0.009 && !requestedCustomer) continue;
    const result = await syncSaleReceivable(db, sale, { license, branchId, now });
    scanned++;
    if (result.created) created++;
    if (result.updated) updated++;
    duplicatesNeutralized += result.duplicates_neutralized || 0;
    if (pending > 0.009 && result.reason !== 'manually_voided_receivable') outstanding += pending;
  }
  return { scanned, created, updated, duplicates_neutralized: duplicatesNeutralized, outstanding: round2(outstanding) };
}
module.exports = { asId, salePending, syncSaleReceivable, reconcileReceivables };
