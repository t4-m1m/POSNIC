'use strict';

// The POS expense entry screens do not expose a tender selector: expenses
// are paid from the drawer by default. Honor explicit legacy tenders and the
// personal-source exception, and resolve older records with no tender as Cash.
function expenseTender(row = {}) {
  const explicit = row.payment_mode || row.payment_method || row.method;
  if (String(explicit || '').trim()) return String(explicit).trim();
  if (String(row.payment_source || '').trim().toLowerCase() === 'personal') return '';
  return 'Cash';
}

function payrollTender(method) {
  return String(method || '').trim() || 'cash';
}

module.exports = { expenseTender, payrollTender };
