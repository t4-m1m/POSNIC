'use strict';

// Legacy HR rows and the quick-expense drawer form both have an established
// Cash default in their UI. Preserve that meaning when older MongoDB documents
// predate the explicit tender fields, without guessing for ordinary expenses.
function expenseTender(row = {}) {
  const explicit = row.payment_mode || row.payment_method || row.method;
  if (String(explicit || '').trim()) return String(explicit).trim();
  return /^d[eé]pense rapide$/i.test(String(row.type || '').trim()) ? 'Cash' : '';
}

function payrollTender(method) {
  return String(method || '').trim() || 'cash';
}

module.exports = { expenseTender, payrollTender };
