'use strict';

const parseAmount = (value) => {
  if (value && typeof value === 'object') value = value.amount ?? value.value ?? value.total ?? value.sale_payment ?? value.$numberDecimal ?? value.$numberLong;
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  let raw = String(value ?? '').trim().replace(/[^0-9,.-]/g, '');
  if (!raw) return NaN;
  const dot = raw.lastIndexOf('.'), comma = raw.lastIndexOf(',');
  if (dot >= 0 && comma >= 0) raw = comma > dot ? raw.split('.').join('').replace(',', '.') : raw.replace(/,/g, '');
  else if (comma >= 0) raw = raw.length - comma - 1 <= 2 ? raw.replace(',', '.') : raw.replace(/,/g, '');
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : NaN;
};
const round2 = (value) => Math.round((parseAmount(value) || 0) * 100) / 100;
const finite = (value) => value !== null && value !== undefined && value !== '' && Number.isFinite(parseAmount(value));
const asAmount = (value) => (finite(value) ? parseAmount(value) : null);
const normalizeTenderName = (method) => {
  const raw = String(method || '').trim();
  const key = raw.toLowerCase().replaceAll(' ', '').replaceAll('_', '').replaceAll('-', '');
  if (['cash','especes','espèce','espèces','comptant','cashpayment','cashsale','espececomptant','paiementcash','paiementespeces'].includes(key)) return 'CASH';
  if (['card','creditcard','tpe','carte','cartebancaire','bankcard','cardpayment','paiementcarte'].includes(key)) return 'TPE';
  if (['banktransfer','baridimob','baridi','transfer','virement','virementbancaire','baridimobwallet','paiementbaridimob'].includes(key)) return 'BaridiMob';
  if (['credit','crédit'].includes(key)) return 'Crédit';
  if (['other','autre','cheque','check'].includes(key)) return 'Autre';
  if (/^livraison[_ -]?zr$/i.test(raw)) return 'LIVRAISON_ZR';
  if (/livraison|(?:^|[\s/])cod(?:$|[\s/])|zr\s*express/i.test(raw)) return 'Livraison / COD';
  return raw || 'Non classé';
};
const isCashTender = (method) => /^(cash|esp[eè]ces?|esp[eè]ce)$/i.test(String(method || '').trim());
const classifyRefundTender = (method) => {
  const raw = String(method || '').trim();
  const normalized = normalizeTenderName(raw);
  if (['CASH', 'TPE', 'BaridiMob'].includes(normalized)) return normalized;
  if (normalized === 'Crédit' || /avoir|cr[eé]dit/i.test(raw)) return 'CREDIT';
  return 'UNKNOWN';
};

/**
 * The single pure calculation boundary for the daily closing ticket.
 * Inputs are already scoped and date-classified by the caller. Unknown
 * financial inputs remain unavailable; they are never silently coerced to zero.
 */
function summarizeCashRegisterSessions(sessions = [], start, end) {
  const startTime = new Date(start).getTime(), endTime = new Date(end).getTime();
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime <= startTime)
    throw new Error('Valid cash-register date boundaries are required.');

  let openingBalance = 0, otherCashOutflows = 0, complete = true, unresolved = 0;
  const canonicalSources = new Set([
    'sale', 'sales', 'sale_payment', 'cash_sale', 'cash_sales',
    'expense', 'salary_payment', 'advance', 'prime',
    'credit_settlement', 'credit_payment', 'credit_collection',
    'debt_settlement', 'debt_payment', 'debt_collection',
    'customer_debt_payment', 'customer_credit_payment',
    'versement', 'refund', 'zr_delivery_payout',
  ]);
  const groups = new Map();

  for (const session of sessions) {
    const closed = session.register_closedate ? new Date(session.register_closedate).getTime() : Infinity;
    if (Number.isFinite(closed) && closed < startTime) continue;
    const opened = session.register_opendate ? new Date(session.register_opendate).getTime() : NaN;
    if (Number.isFinite(opened) && opened >= endTime) continue;
    if (!Number.isFinite(opened)) { complete = false; unresolved += 1; continue; }

    const registerId = session.register_id ? String(session.register_id) : '';
    if (!registerId) { complete = false; unresolved += 1; }
    const key = registerId || 'unlinked-session:' + String(session._id || groups.size);
    const group = groups.get(key) || [];
    group.push({ session, opened, closed });
    groups.set(key, group);
  }

  for (const group of groups.values()) {
    group.sort((a, b) => a.opened - b.opened);
    const first = group[0];
    if (!finite(first.session.opening_float)) { complete = false; unresolved += 1; }
    else openingBalance += parseAmount(first.session.opening_float);

    let previousClose = -Infinity;
    for (const entry of group) {
      const session = entry.session;
      if (entry.opened < previousClose) { complete = false; unresolved += 1; }
      previousClose = Math.max(previousClose, entry.closed);
      if (!finite(session.opening_float)) { complete = false; unresolved += 1; }
      // Legacy register records may omit this optional array; that means no manual movements.
      const cashMovements = session.cashInOutDetail == null ? [] : session.cashInOutDetail;
      if (!Array.isArray(cashMovements)) {
        complete = false;
        unresolved += 1;
        continue;
      }
      for (const movement of cashMovements) {
        const rawDate = movement.date || movement.created_at;
        const time = rawDate ? new Date(rawDate).getTime() : NaN;
        const cashInRaw = movement.cashin_amount ?? movement.cash_in ?? 0;
        const cashOutRaw = movement.cashout_amount ?? movement.cash_out ?? 0;
        const cashIn = finite(cashInRaw) ? parseAmount(cashInRaw) : NaN;
        const cashOut = finite(cashOutRaw) ? parseAmount(cashOutRaw) : NaN;
        if (!Number.isFinite(cashIn) || !Number.isFinite(cashOut) || cashIn < 0 || cashOut < 0) {
          complete = false;
          unresolved += 1;
          continue;
        }
        if (!Number.isFinite(time)) {
          if (cashIn || cashOut) { complete = false; unresolved += 1; }
          continue;
        }
        if (time < entry.opened) continue;

        // Only the first session for a physical register establishes the day's
        // opening cash. Later session opening_float values are hand-off counts,
        // not fresh cash, so adding them would double-count the same drawer.
        if (entry === first && time < startTime) openingBalance += cashIn - cashOut;
        else if (time >= startTime && time < endTime) {
          const source = String(movement.source || movement.origin || movement.category || '')
            .trim().toLowerCase().replaceAll(' ', '_').replaceAll('-', '_');
          const tracked = canonicalSources.has(source) ||
            /^versement(?:_|$)/.test(source) ||
            /^(?:credit|debt|customer_credit|customer_debt)_(?:settlement|payment|collection)$/.test(source);
          if (!tracked) otherCashOutflows += cashOut - cashIn;
        }
      }
    }
  }

  // No session overlapping this reporting day means no opening float or manual
  // movements can be attributed to the day. Treat those optional inputs as zero;
  // malformed sessions that overlap the day are still marked incomplete above.
  return { openingBalance: round2(openingBalance), otherCashOutflows: round2(otherCashOutflows), complete, unresolved };
}

function aggregateSalePaymentEvents(sales = [], start, end) {
  const startTime = new Date(start).getTime(), endTime = new Date(end).getTime();
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) throw new Error('Valid payment-event date boundaries are required.');
  const map = new Map();
  let complete = true;
  const storedDateTime = value => {
    if (value instanceof Date) return value.getTime();
    if (value && typeof value === 'object') {
      const nested = value.$date?.$numberLong ?? value.$date ?? value.$numberLong ?? value.date ?? value.created_at;
      if (nested === value || nested === undefined) return NaN;
      return storedDateTime(nested);
    }
    if (value === null || value === undefined || value === '') return NaN;
    if (typeof value === 'number' || /^\d{10,}$/.test(String(value))) {
      const numeric = Number(value);
      return Number.isFinite(numeric) ? (Math.abs(numeric) < 1e12 ? numeric * 1000 : numeric) : NaN;
    }
    const time = new Date(value).getTime();
    return Number.isFinite(time) ? time : NaN;
  };
  const parseStoredStructure = value => {
    if (typeof value !== 'string') return value;
    const raw = value.trim();
    if (!raw || !/^[{[]/.test(raw)) return value;
    try { return JSON.parse(raw); } catch (_) { return value; }
  };
  const add = (method, amount) => {
    const normalized = normalizeTenderName(method);
    const value = parseAmount(amount);
    const supported = ['CASH', 'TPE', 'BaridiMob', 'Crédit', 'Autre', 'Livraison / COD', 'LIVRAISON_ZR'];
    if (!normalized || !supported.includes(normalized) || !Number.isFinite(value) || value < 0) { complete = false; return; }
    if (normalized === 'Crédit' || value === 0) return;
    const row = map.get(normalized) || { payment_mode: normalized, sale_payment: 0, count: 0 };
    row.sale_payment = round2(row.sale_payment + value);
    row.count += 1;
    map.set(normalized, row);
  };
  for (const sale of sales) {
    const rawEvents = sale._replace_payment_events === true ? null : parseStoredStructure(sale.payments);
    const events = Array.isArray(rawEvents) ? rawEvents : null;
    if (events && events.length) {
      const reliableEvents = [];
      let malformedEventLedger = false;
      for (const event of events) {
        if (!event || typeof event !== 'object') { malformedEventLedger = true; continue; }
        const origin = event.origin && typeof event.origin === 'object' ? event.origin : {};
        const eventSource = [
          typeof event.origin === 'string' ? event.origin : '',
          origin.type, origin.source, origin.kind, origin.name, origin.label,
          event.source, event.origin_type, event.origin_model, event.source_type,
          event.transaction_type, event.payment_type, event.kind, event.description,
          event.label, event.title, event.reason,
        ].filter(Boolean).join(' ').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
          .toLowerCase().replace(/[\s-]+/g, '_');
        if (
          /(?:credit|debt).{0,32}(?:settlement|collection|payment|encaissement)|(?:settlement|collection|payment|encaissement).{0,32}(?:credit|debt)/.test(eventSource) ||
          event.is_credit_collection === true || event.is_debt_collection === true ||
          event.is_credit_payment === true || event.is_debt_payment === true ||
          !!(event.credit_payment_id || event.creditPaymentId || event.debt_payment_id ||
             event.debtPaymentId || event.credit_collection_id || event.debt_collection_id ||
             event.settlement_id || event.collection_id)
        ) continue;
        const nestedPayment = event.payment && typeof event.payment === 'object' ? event.payment : {};
        const eventDate = event.date || event.created_at || event.createdAt || event.paid_at || event.paidAt ||
          event.received_at || event.receivedAt || event.payment_date || event.transaction_date || event.timestamp ||
          sale.date || sale.created_date || sale.createdAt || sale.created_at;
        const time = storedDateTime(eventDate);
        const method = event.payment_mode || event.paymentMode || event.payment_method || event.paymentMethod ||
          event.method || event.mode || event.tender || event.payment_type || event.paymentType ||
          event.type || event.name || nestedPayment.payment_mode || nestedPayment.paymentMode ||
          nestedPayment.payment_method || nestedPayment.method || nestedPayment.type ||
          sale.payment_mode || sale.paymentMode || sale.payment_method || sale.paymentMethod ||
          sale.register_paymentmode || sale.payment_type || sale.paymentType;
        const normalizedMethod = normalizeTenderName(method);
        if (normalizedMethod === 'Crédit') continue;
        const rawAmount = event.amount ?? event.sale_payment ?? event.paid_amount ??
          event.payment_amount ?? event.received_amount ?? event.tender_amount ?? event.paid ?? event.total ?? event.value ??
          nestedPayment.amount ?? nestedPayment.sale_payment ?? nestedPayment.paid_amount ?? nestedPayment.total;
        const value = parseAmount(rawAmount);
        const supported = ['CASH', 'TPE', 'BaridiMob', 'Crédit', 'Autre', 'Livraison / COD', 'LIVRAISON_ZR'];
        if (!Number.isFinite(time) || !supported.includes(normalizedMethod) ||
            value === null || value < 0) {
          malformedEventLedger = true;
          continue;
        }
        reliableEvents.push({ time, method, amount: value });
      }
      if (!malformedEventLedger && reliableEvents.length) {
        for (const event of reliableEvents) {
          if (event.time < startTime || event.time >= endTime) continue;
          add(event.method, event.amount);
        }
        continue;
      }
      // Older payment-event mirrors may be partial or malformed. Use the
      // complete saved tender split instead of blocking an otherwise provable close.
    }
    const multi = parseStoredStructure(sale.multi_payment ?? sale.multiPayment ??
      sale.payment_details ?? sale.payment_breakdown ?? sale.paymentDetails ??
      (rawEvents && !Array.isArray(rawEvents) && typeof rawEvents === 'object' ? rawEvents : undefined));
    const entries = [];
    if (Array.isArray(multi)) {
      multi.forEach(row => entries.push({
        method: row?.payment_mode || row?.payment_method || row?.method || row?.type || row?.name || row?.label,
        amount: row?.amount ?? row?.sale_payment ?? row?.paid_amount ?? row?.total ?? row?.value,
      }));
    } else if (multi && typeof multi === 'object') {
      const nested = Array.isArray(multi.payments) ? multi.payments :
        Array.isArray(multi.tenders) ? multi.tenders : null;
      if (nested) nested.forEach(row => entries.push({
        method: row?.payment_mode || row?.payment_method || row?.method || row?.type || row?.name || row?.label,
        amount: row?.amount ?? row?.sale_payment ?? row?.paid_amount ?? row?.total ?? row?.value,
      }));
      else Object.entries(multi).forEach(([method, value]) => entries.push({
        method: value && typeof value === 'object'
          ? (value.payment_mode || value.payment_method || value.method || method) : method,
        amount: value && typeof value === 'object'
          ? (value.amount ?? value.sale_payment ?? value.paid_amount ?? value.total ?? value.value)
          : value,
      }));
    }
    if (entries.length) { entries.forEach(row => add(row.method, row.amount)); continue; }
    const method = sale.payment_mode || sale.payment_method || sale.register_paymentmode;
    const total = sale.sales_total ?? sale.total ?? sale.items_total;
    const pending = sale.payment_pending;
    const paid = sale.paid_amount ?? sale.payment_received ?? sale.partial_balance ??
      (total != null && pending != null ? parseAmount(total) - parseAmount(pending) :
        (String(sale.payment_status || '').toLowerCase() === 'paid' ? total : 0));
    if (!method) { complete = false; continue; }
    add(method, paid);
  }
  return { details: Array.from(map.values()).filter(row => row.sale_payment > 0), complete };
}
function summarizeSaleReturns(sales = [], start, end) {
  const startTime = new Date(start).getTime();
  const endTime = new Date(end).getTime();
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime <= startTime)
    throw new Error('Valid return-report date boundaries are required.');

  let amount = 0, complete = true, count = 0, itemsCount = 0;
  const events = [];
  for (const sale of sales) {
    const saleId = sale.sales_id || sale.sale_id || sale._id;
    for (const block of Array.isArray(sale.items_return) ? sale.items_return : []) {
      const record = block && block.returnArray ? block.returnArray : block || {};
      const rawDate = record.returnDate || record.return_date || block.return_date;
      const time = rawDate ? new Date(rawDate).getTime() : NaN;
      const rawAmount = record.itemsTotalAmount ?? record.amount ?? block.amount;
      const value = rawAmount === null || rawAmount === undefined || rawAmount === ''
        ? NaN : parseAmount(rawAmount);
      if (!Number.isFinite(time) || !Number.isFinite(value) || value < 0) {
        complete = false;
        continue;
      }
      events.push({ sale_id: saleId, date: new Date(time), amount: round2(value) });
      if (time < startTime || time >= endTime) continue;
      amount += value;
      count += 1;
      const lines = Array.isArray(record.returnValue) ? record.returnValue : [];
      if (!lines.length && value > 0) complete = false;
      for (const line of lines) {
        const qty = parseAmount(line.item_quantity ?? line.quantity ?? line.qty);
        if (Number.isFinite(qty) && qty >= 0) itemsCount += qty;
        else complete = false;
      }
    }
  }

  // Kept for backwards-compatible response shape only. Merchandise cost is
  // recognized when the items are sold and is never reversed by a return.
  return {
    amount: round2(amount),
    cost: 0,
    complete,
    costComplete: true,
    count,
    itemsCount: round2(itemsCount),
    events,
  };
}


/**
 * Reconstruct COGS from the immutable cost recorded on each sale line.
 * company_price_total is already a line total; unit-cost fields are multiplied
 * by sold quantity. Old sales without line snapshots may use their stored
 * historical ticket total. Current Catalogue prices and returns are ignored.
 */
function summarizeHistoricalSaleCosts(sales = []) {
  let amount = 0, complete = true, unresolvedLines = 0;
  let salesWithoutItemLines = 0, estimatedSales = 0;
  const historicalTotal = (sale) => {
    for (const key of ['historical_total_companyprice', 'total_companyprice', 'sales_total_company_price', 'total_company_price']) {
      const value = sale?.[key];
      if (value !== undefined && value !== null && value !== '') {
        const parsed = parseAmount(value);
        if (Number.isFinite(parsed) && parsed >= 0) return parsed;
      }
    }
    return null;
  };
  for (const sale of sales) {
    const items = Array.isArray(sale?.items) ? sale.items : [];
    if (!items.length) {
      const fallback = historicalTotal(sale);
      if (fallback === null) { complete = false; salesWithoutItemLines += 1; }
      else { amount += fallback; estimatedSales += 1; }
      continue;
    }
    let lineTotal = 0, missing = 0;
    for (const item of items) {
      const quantity = parseAmount(item?.item_quantity ?? item?.quantity ?? item?.qty);
      const storedLineTotal = parseAmount(item?.company_price_total ?? item?.total_company_price ?? item?.company_price_amount);
      const unitCost = parseAmount(item?.company_price ?? item?.item_company_price ?? item?.company_price_unit);
      if (storedLineTotal !== null && storedLineTotal >= 0) lineTotal += storedLineTotal;
      else if (quantity !== null && quantity >= 0 && unitCost !== null && unitCost >= 0) lineTotal += quantity * unitCost;
      else missing += 1;
    }
    if (missing) {
      const fallback = historicalTotal(sale);
      if (fallback !== null) { amount += fallback; estimatedSales += 1; }
      else { amount += lineTotal; unresolvedLines += missing; complete = false; }
    } else amount += lineTotal;
  }
  return { amount: round2(amount), complete, unresolvedLines, salesWithoutItemLines, estimatedSales };
}

function signedCashModificationAmount({ paymentAmount, cashBreakdownAmount, priceDelta, tenderDeltasSigned = false, isRefund = false, eventType = '' } = {}) {
  const payment = Number(paymentAmount), breakdown = Number(cashBreakdownAmount);
  const hasPayment = Number.isFinite(payment) && Math.abs(payment) >= 0.01;
  const hasBreakdown = Number.isFinite(breakdown) && Math.abs(breakdown) >= 0.01;
  const magnitude = hasBreakdown ? Math.abs(breakdown) : hasPayment ? Math.abs(payment) : 0;
  if (!magnitude) return 0;
  const event = String(eventType || '').trim().toLowerCase();
  if (isRefund || event === 'refund') return round2(-magnitude);
  if (event === 'collection') return round2(magnitude);
  if (tenderDeltasSigned && hasBreakdown) return round2(breakdown);
  if (hasBreakdown && breakdown < -0.009) return round2(breakdown);
  if (hasPayment && payment < -0.009) return round2(-magnitude);
  const delta = Number(priceDelta);
  if (Number.isFinite(delta) && Math.abs(delta) >= 0.01) return round2(Math.sign(delta) * magnitude);
  return round2(hasPayment ? payment : breakdown);
}

function calculateDailyClose(input = {}) {
  const salesTotal = asAmount(input.salesTotal);
  const cost = asAmount(input.costOfGoodsTotal);
  const costAvailable = cost !== null && salesTotal !== null;
  const costComplete = input.costDataComplete === true && costAvailable;
  // Never publish a profit figure from a partial or estimated COGS subtotal.
  const grossProfit = costComplete ? round2(salesTotal - cost) : null;

  const expenses = asAmount(input.expensesTotal);
  const salaries = asAmount(input.salaryPaymentsTotal);
  const advances = asAmount(input.salaryAdvancesTotal);
  const bonuses = asAmount(input.salaryPrimesTotal);
  const netProfitAvailable = grossProfit !== null &&
    expenses !== null && salaries !== null && advances !== null && bonuses !== null;
  const profitComplete = costComplete &&
    input.expensesComplete !== false &&
    input.payrollComplete !== false &&
    netProfitAvailable;
  // Net profit is an official figure only when every required input is
  // complete. A partial amount is not safe to present as the store's profit.
  const netProfit = profitComplete
    ? round2(grossProfit - expenses - salaries - advances - bonuses)
    : null;

  const cash = input.cash || {};
  const cashKeys = [
    'cashSales',
    'cashVersements',
    'cashCreditCollections',
    'cashExpenses',
    'cashAdvances',
    'cashBonuses',
    'cashRefunds',
  ];
  const cashInputsAvailable = cashKeys.every((key) => finite(cash[key])) &&
    (cash.cashSaleModifications === undefined || finite(cash.cashSaleModifications));
  const cashComplete = input.cashDataComplete === true && cashInputsAvailable;
  // The drawer total is built only from real cash receipts and cash outflows.
  // Opening float, salaries and manual register adjustments are reported
  // separately; they are not part of the requested sales/collections formula.
  const expectedCash = cashComplete
    ? round2(
        parseAmount(cash.cashSales) +
        parseAmount(cash.cashSaleModifications || 0) +
        parseAmount(cash.cashVersements) +
        parseAmount(cash.cashCreditCollections) -
        parseAmount(cash.cashExpenses) -
        parseAmount(cash.cashAdvances) -
        parseAmount(cash.cashBonuses) -
        parseAmount(cash.cashRefunds)
      )
    : null;

  return {
    salesTotal: salesTotal === null ? null : round2(salesTotal),
    costOfGoodsTotal: costAvailable ? round2(cost) : null,
    costDataComplete: costComplete,
    grossProfitTotal: grossProfit,
    expensesTotal: expenses === null ? null : round2(expenses),
    salaryPaymentsTotal: salaries === null ? null : round2(salaries),
    salaryAdvancesTotal: advances === null ? null : round2(advances),
    salaryPrimesTotal: bonuses === null ? null : round2(bonuses),
    netProfitTotal: netProfit,
    profitDataComplete: profitComplete,
    cashExpected: expectedCash,
    cashDataComplete: cashComplete,
  };
}

/**
 * Reconstruct a balance at an earlier close from current ledger balances and
 * dated events. Positive collections after the close are added back; later
 * increases/decreases from edits and returns are reversed. Versements are
 * kept separate from the ordinary customer-debt ledger.
 */
function reconstructOutstandingAsOf({
  transactions = [],
  creditPayments = [],
  editAdjustments = [],
  returns = [],
  versements = [],
  orphanVersements = [],
  saleDates = {},
  end,
  saleDateStart,
  saleDateEnd,
  includeVersements = true,
} = {}) {
  const endTime = new Date(end).getTime();
  if (!Number.isFinite(endTime)) throw new Error('A valid exclusive closing boundary is required.');
  const hasSaleDateScope = saleDateStart !== undefined || saleDateEnd !== undefined;
  const saleStartTime = saleDateStart === undefined ? -Infinity : new Date(saleDateStart).getTime();
  const saleEndTime = saleDateEnd === undefined ? Infinity : new Date(saleDateEnd).getTime();
  if (hasSaleDateScope && (!Number.isFinite(saleStartTime) && saleStartTime !== -Infinity ||
      !Number.isFinite(saleEndTime) && saleEndTime !== Infinity || saleEndTime <= saleStartTime))
    throw new Error('A valid sale-date range is required for selected-day receivables.');
  const saleDateInScope = (value) => {
    const time = value ? new Date(value).getTime() : NaN;
    return Number.isFinite(time) && time >= saleStartTime && time < saleEndTime;
  };
  const after = (value) => {
    const time = value ? new Date(value).getTime() : NaN;
    return Number.isFinite(time) && time >= endTime;
  };
  const id = (value) => {
    if (value && typeof value.toHexString === 'function') return value.toHexString();
    if (value && typeof value === 'object') return String(value._id || value.id || value.sale_id || '');
    return String(value || '');
  };
  const collectionsAfter = new Map();
  const saleCollectionsAfter = new Map();
  const transactionIds = new Set(transactions.map(row => id(row._id)).filter(Boolean));
  const saleIds = new Set(transactions.map(row => id(row.sale_id)).filter(Boolean));
  let complete = true;
  let unresolved = 0;
  for (const payment of creditPayments.filter(row => after(row.received_at))) {
    const allocations = Array.isArray(payment.allocations) ? payment.allocations : [];
    if (!allocations.length) { complete = false; unresolved += 1; continue; }
    let allocatedTotal = 0;
    for (const allocation of allocations) {
      const amount = parseAmount(allocation.amount);
      if (!Number.isFinite(amount) || amount <= 0) { complete = false; unresolved += 1; continue; }
      allocatedTotal += amount;
      const transactionId = id(allocation.transaction_id);
      const saleId = id(allocation.sale_id);
      if (transactionId && transactionIds.has(transactionId)) {
        collectionsAfter.set(transactionId, (collectionsAfter.get(transactionId) || 0) + amount);
      } else if (saleId && saleIds.has(saleId)) {
        // Older allocations may identify only the sale. Apply them once to
        // the grouped sale balance, never once per transaction row.
        saleCollectionsAfter.set(saleId, (saleCollectionsAfter.get(saleId) || 0) + amount);
      } else {
        complete = false; unresolved += 1;
      }
    }
    if (Math.abs(allocatedTotal - (parseAmount(payment.amount) || 0)) > 0.01) {
      complete = false; unresolved += 1;
    }
  }
  const editsAfter = new Map();
  editAdjustments.filter(row => after(row.created_at)).forEach(row => {
    const keys = [...new Set([id(row.sale_id), id(row.sales_id)].filter(Boolean))];
    for (const key of keys) editsAfter.set(key, (editsAfter.get(key) || 0) + (parseAmount(row.receivable_adjustment ?? row.amount) || 0));
  });
  const returnsAfter = new Map();
  returns.filter(row => after(row.date)).forEach(row => {
    const keys = [...new Set([id(row.sale_id), id(row.sales_id)].filter(Boolean))];
    for (const key of keys) returnsAfter.set(key, (returnsAfter.get(key) || 0) + (parseAmount(row.amount) || 0));
  });

  const versementKeys = new Set([
    ...versements.map((row) => String(row.sale_key || row.sale_id || '')),
    ...orphanVersements.map((row) => String(row.sales_id || row.sale_id || row._id || '')),
  ]);
  let total = 0;
  const transactionGroups = new Map();
  for (const row of transactions) {
    const saleKey = id(row.sale_id);
    const groupKey = saleKey || "transaction:" + id(row._id);
    const group = transactionGroups.get(groupKey) || { saleKey, rows: [] };
    group.rows.push(row);
    transactionGroups.set(groupKey, group);
  }
  for (const group of transactionGroups.values()) {
    const saleKey = group.saleKey;
    if (saleKey && versementKeys.has(saleKey)) continue;
    const groupSaleDate = group.rows.map(row => row.created_date || saleDates[saleKey]).find(Boolean);
    if (hasSaleDateScope && groupSaleDate && !saleDateInScope(groupSaleDate)) continue;
    if (hasSaleDateScope && !groupSaleDate) { complete = false; unresolved += 1; continue; }
    let current = 0;
    let rowCollections = 0;
    let hasHistoricalRows = false;
    for (const row of group.rows) {
      const created = row.created_date || saleDates[saleKey];
      if (!created || !Number.isFinite(new Date(created).getTime())) {
        complete = false; unresolved += 1;
        continue;
      }
      if (new Date(created).getTime() >= endTime) continue;
      hasHistoricalRows = true;
      current += Math.max(0, parseAmount(row.pending) || 0);
      rowCollections += collectionsAfter.get(id(row._id)) || 0;
    }
    if (!hasHistoricalRows) continue;
    const laterCollections = rowCollections + (saleKey ? (saleCollectionsAfter.get(saleKey) || 0) : 0);
    const laterEdit = saleKey ? (editsAfter.get(saleKey) || 0) : 0;
    const laterReturn = saleKey ? (returnsAfter.get(saleKey) || 0) : 0;
    total += Math.max(0, current + laterCollections - laterEdit + laterReturn);
  }

  if (includeVersements) for (const row of versements) {
    if (['cancelled', 'cancelling'].includes(String(row.status || '').toLowerCase())) continue;
    const saleKey = String(row.sale_key || row.sale_id || '');
    const saleDate = row.sale_date || saleDates[saleKey];
    if (hasSaleDateScope && saleDate && !saleDateInScope(saleDate)) continue;
    if (!saleDate || !Number.isFinite(new Date(saleDate).getTime())) {
      complete = false; unresolved += 1; continue;
    }
    if (new Date(saleDate).getTime() >= endTime) continue;
    const initialDate = row.initial_collected_at || row.sale_date;
    const settlementDate = row.settlement?.settled_at || row.settled_at;
    const remainingAmount = row.remaining !== null && row.remaining !== undefined && row.remaining !== ''
      ? parseAmount(row.remaining)
      : parseAmount(row.sale_total) - (parseAmount(row.initial_amount || 0) || 0) - (parseAmount(row.settlement?.amount || 0) || 0);
    let due = Math.max(0, Number.isFinite(remainingAmount) ? remainingAmount : 0);
    if (!initialDate || !Number.isFinite(new Date(initialDate).getTime())) {
      complete = false; unresolved += 1;
    } else if (after(initialDate)) due += parseAmount(row.initial_recorded_amount ?? row.initial_amount) || 0;
    if (parseAmount(row.settlement?.amount || 0) > 0) {
      if (!settlementDate || !Number.isFinite(new Date(settlementDate).getTime())) {
        complete = false; unresolved += 1;
      } else if (after(settlementDate)) due += parseAmount(row.settlement.amount) || 0;
    }
    if (String(row.status || '').toLowerCase() === 'settling') {
      const startedAt = row.settlement_started_at;
      const startedAmount = parseAmount(row.settlement_started_amount);
      if (!startedAt || !Number.isFinite(new Date(startedAt).getTime()) || !Number.isFinite(startedAmount) || startedAmount < 0) {
        complete = false; unresolved += 1;
      } else if (!after(startedAt)) {
        // The final tender was taken before this close but the ledger commit
        // is still recovering. Reverse it from the stored remaining balance,
        // while flagging the receivable as provisional until recovery finishes.
        due = Math.max(0, due - startedAmount);
        complete = false;
        unresolved += 1;
      }
    }
    total += Math.max(0, due - (editsAfter.get(saleKey) || 0) + (returnsAfter.get(saleKey) || 0));
  }

  if (includeVersements) for (const sale of orphanVersements) {
    const saleKey = String(sale.sales_id || sale.sale_id || sale._id || '');
    const saleDate = sale.date || sale.created_date;
    if (hasSaleDateScope && saleDate && !saleDateInScope(saleDate)) continue;
    complete = false; unresolved += 1;
    if (!saleDate || !Number.isFinite(new Date(saleDate).getTime())) {
      complete = false; unresolved += 1; continue;
    }
    if (new Date(saleDate).getTime() >= endTime) continue;
    const meta = sale.versement_checkout || {};
    const initialDate = meta.initial_collected_at || sale.date || sale.created_date;
    const initial = parseAmount(meta.initial_amount || 0) || 0;
    let due;
    if (finite(sale.payment_pending)) due = Math.max(0, parseAmount(sale.payment_pending));
    else {
      due = Math.max(0, parseAmount(sale.sales_total ?? sale.total ?? 0) - initial);
      complete = false; unresolved += 1;
    }
    if (initial > 0 && after(initialDate)) due += initial;
    total += Math.max(0, due - (editsAfter.get(saleKey) || 0) + (returnsAfter.get(saleKey) || 0));
  }

  return { amount: round2(total), complete, unresolved };
}


function aggregateVersementPaymentEvents(versements = [], start, end) {
  const startTime = new Date(start).getTime(), endTime = new Date(end).getTime();
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime <= startTime)
    throw new Error('Valid Versement payment-event date boundaries are required.');

  // Sale recognition and physical cash collection are different timelines:
  // the complete F6 sale is recognized on settlement day, while each tender
  // affects the drawer only on the date that money was actually received.
  const saleMap = new Map();
  const cashMap = new Map();
  let complete = true;
  const timeOf = (value) => {
    if (value && typeof value === 'object' && !(value instanceof Date))
      value = value.$date?.$numberLong ?? value.$date ?? value.$numberLong ?? value;
    const time = value instanceof Date ? value.getTime() : new Date(value).getTime();
    return Number.isFinite(time) ? time : NaN;
  };
  const inRange = (value) => {
    const time = timeOf(value);
    return Number.isFinite(time) && time >= startTime && time < endTime;
  };
  const add = (map, method, amount, field) => {
    const value = parseAmount(amount);
    const tender = normalizeTenderName(method);
    if (!Number.isFinite(value) || value < 0 || !method || tender === 'Non classé') {
      complete = false;
      return;
    }
    if (value <= 0) return;
    const row = map.get(tender) || { payment_mode: tender, amount: 0, count: 0 };
    row.amount = round2(row.amount + value);
    row.count += 1;
    map.set(tender, row);
  };

  for (const row of versements) {
    const status = String(row.status || '').toLowerCase();

    const total = parseAmount(row.sale_total);
    const initialRaw = row.initial_recorded_amount ?? row.initial_amount ?? 0;
    const initialParsed = initialRaw === null || initialRaw === undefined || initialRaw === ''
      ? 0 : parseAmount(initialRaw);
    const initialCollected = Number.isFinite(initialParsed) && initialParsed >= 0
      ? initialParsed : NaN;
    const initial = Number.isFinite(total) && total >= 0 && Number.isFinite(initialCollected)
      ? Math.min(total, initialCollected)
      : NaN;
    if (!Number.isFinite(initial) || !Number.isFinite(total)) {
      complete = false;
      continue;
    }
    if (initialCollected > total + 0.01) complete = false;

    // F6 deposits remain in the separate Versements register until settlement.
    // Cancelled orders retain their actual receipt date because they never become sales.
    if (status === 'cancelled' || status === 'cancelling') {
      if (initialCollected > 0) {
        const initialDate = row.initial_collected_at || row.created_at;
        if (!initialDate || !Number.isFinite(timeOf(initialDate))) complete = false;
        else if (inRange(initialDate)) add(cashMap, row.initial_method, initialCollected, 'cash');
      }
    }

    if (status === 'settling') {
      const startedAt = row.settlement_started_at;
      const startedAmount = parseAmount(row.settlement_started_amount);
      if (!startedAt || !Number.isFinite(timeOf(startedAt)) || !Number.isFinite(startedAmount) || startedAmount < 0) {
        complete = false;
      } else if (startedAmount > 0 && inRange(startedAt)) {
        add(cashMap, row.settlement_started_method, startedAmount, 'cash');
      }
      // The drawer event is recorded, but the ledger has not completed its
      // sale/stock commit. Keep the day's cash result unavailable until retry
      // recovery finalizes this settlement.
      complete = false;
    }

    const settled = !['cancelled', 'cancelling', 'settling'].includes(status) &&
      (status === 'settled' || !!row.settlement?.settled_at || !!row.settled_at);
    if (!settled) continue;

    const settlementDate = row.settlement?.settled_at || row.settled_at;
    if (!settlementDate || !Number.isFinite(timeOf(settlementDate))) {
      complete = false;
      continue;
    }
    const settlementAmountRaw = row.settlement?.amount;
    const finalCollected = settlementAmountRaw !== undefined && settlementAmountRaw !== null && settlementAmountRaw !== ''
      ? parseAmount(settlementAmountRaw)
      : Math.max(0, total - initial);
    if (!Number.isFinite(finalCollected) || finalCollected < 0) {
      complete = false;
      continue;
    }
    const finalAmount = Math.min(Math.max(0, total - initial), finalCollected);
    if (finalCollected > finalAmount + 0.01) complete = false;

    // Reconcile the original deposit and final tender together on settlement day.
    // Their original collection timestamps remain preserved in the Versements ledger.
    if (inRange(settlementDate)) {
      if (initialCollected > 0) add(cashMap, row.initial_method, initialCollected, 'cash');
      if (finalCollected > 0) add(cashMap, row.settlement?.method || row.settlement_started_method, finalCollected, 'cash');
      // Recognize no more than the invoice total, only on settlement day.
      if (initial > 0) add(saleMap, row.initial_method, initial, 'sale');
      if (finalAmount > 0) add(saleMap, row.settlement?.method || row.settlement_started_method, finalAmount, 'sale');
    }
    const recognized = round2(initial + finalAmount);
    if (Math.abs(recognized - total) > 0.01) complete = false;
  }

  const details = Array.from(saleMap.values()).filter(row => row.amount > 0);
  const cashDetails = Array.from(cashMap.values()).filter(row => row.amount > 0);
  return {
    details,
    total: round2(details.reduce((sum, row) => sum + row.amount, 0)),
    cashDetails,
    cashTotal: round2(cashDetails.filter(row => isCashTender(row.payment_mode)).reduce((sum, row) => sum + row.amount, 0)),
    complete,
  };
}

module.exports = { signedCashModificationAmount, parseAmount, round2, normalizeTenderName, isCashTender, classifyRefundTender, aggregateSalePaymentEvents, aggregateVersementPaymentEvents, summarizeCashRegisterSessions, summarizeSaleReturns, summarizeHistoricalSaleCosts, calculateDailyClose, reconstructOutstandingAsOf };
