'use strict';

/**
 * Recalculate the receivable after a full F2 payment reallocation.
 *
 * The edit ledger carries a signed Credit delta (new allocation minus old
 * allocation). Apply it to the receivable already attached to the old sale,
 * independently of the invoice-total difference.
 */
function applySignedCreditDelta(oldPending, signedCreditDelta, newTotal) {
  const roundMoney = (value) => Math.round((Number(value) || 0) * 100) / 100;
  const ceiling = Math.max(0, roundMoney(newTotal));
  const nextPending = Math.max(0, roundMoney(
    (Number(oldPending) || 0) + (Number(signedCreditDelta) || 0)
  ));
  return Math.min(ceiling, nextPending);
}

module.exports = applySignedCreditDelta;
