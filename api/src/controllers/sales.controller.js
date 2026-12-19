const { reportableSales } = require('../helpers/reportable-sales');
// src/controllers/sales_controller.js
const BaseController = require('./base.controller');
const { clientIp } = require('../utils/client-ip');
const { currentConnection } = require('../db/tenant-context');
const Sale = require('../models/sale.model');
const BaseModel = require('../models/base.model');
const mongoose = require('mongoose');
const salesService = require('../services/sale.service');
const accountingEngine = require('../services/accounting-engine');

/* The branch doc carries the shop's own SMTP settings; owner rule is
   theirs first, the platform chain otherwise. Absent config, bad ids
   and read errors all fall through to the platform transport. */
async function shopTransportOf(req) {
  const { resolveShopTransport } = require('../utils/email');
  let branchDoc = null;
  try {
    const { ObjectId } = require('mongodb');
    const bid = req.user && req.user.branch_id;
    if (bid && req.db && ObjectId.isValid(String(bid))) {
      branchDoc = await req.db.collection('branches').findOne({ _id: new ObjectId(String(bid)) });
    }
  } catch (e) {
    /* platform chain covers it */
  }
  /* The branch rides along: the mail LAYOUT needs the same document the
     transport was resolved from (shop name, address, white-label). */
  return { ...resolveShopTransport(branchDoc), branch: branchDoc };
}
const ItemService = require('../services/item.service');
const LoyaltyService = require('../services/loyalty.service');
const loyaltyService = new LoyaltyService();
const CouponService = require('../services/coupon.service');
const couponService = new CouponService();
const CreditService = require('../services/credit.service');
const creditService = new CreditService();
const CashbackService = require('../services/cashback.service');
const cashbackService = new CashbackService();
const { createActivityLog } = require('../utils/activityLogger');
const { AuditService, AUDIT_EVENTS } = require('../services/audit.service');
const transcribeService = require('../services/transcribe.service');
const voiceIntent = require('../services/voice-intent.service');
const { canPos } = require('../utils/pos-permission.util');
const { isApprovedFor } = require('../utils/approval-token.util');
const sessionFilterUtil = require('../utils/session-filter.util');
const { SALE_STATUS } = require('../constants');
const {
  ERROR_MESSAGES,
  SUCCESS_MESSAGES,
  GRAPH_ALLOWED_SALE_PROCESSES,
} = require('../constants/sales.constants');
const { safeJsonParse, formatDate } = require('../utils/helpers');
const {
  roundToTwo,
  numberOrZero,
  normalizeToMongooseId,
  resolveBranchId,
  parseSaleDate,
  normalizeRangeDate,
  calculateInstantMetrics,
  normalizeSaleItems,
  resolveTimeZonePreference,
  parseSalesFilters,
  parseBranchIdsFromRequest,
  formatSaleListEntry,
  formatDateForTimezone,
} = require('../helpers/sales.helper');
const path = require('path');
const fs = require('fs');
const { getRequestDeviceId } = require('../utils/device-id.util');

/*
 * The sale screen sends several of these fields as DISPLAY text, straight out
 * of the totals row - "1,459.00", not 1459. Number.parseFloat stops at the
 * thousands separator and returns 1, which made a 34-rupee discount look like
 * 3400% of the bill and tripped the manager-approval cap on every discounted
 * sale over a thousand rupees. The role's discount cap was therefore broken
 * for exactly the bills big enough to need it.
 *
 * So: strip anything that is not part of a number, then work out which
 * separator is the decimal one. The rightmost of '.' and ',' wins when both
 * appear ("1,459.00" and "1.459,00" both parse); a lone comma is a thousands
 * group only when every group is three digits, otherwise it is a decimal
 * comma. NaN is preserved for genuinely non-numeric text because
 * auditFirstNumber relies on it to fall through to the next candidate field.
 */
const parseAuditNumber = (value) => {
  if (typeof value === 'number') return value;
  let s = String(value === null || value === undefined ? '' : value).trim();
  if (!s) return NaN;
  s = s.replace(/[^\d.,-]/g, '');
  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) {
    s = lastComma > lastDot ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else if (lastComma >= 0) {
    s = /^-?\d{1,3}(,\d{3})+$/.test(s) ? s.replace(/,/g, '') : s.replace(',', '.');
  }
  return Number.parseFloat(s);
};
const auditNumber = (value) => {
  const parsed = parseAuditNumber(value);
  return Number.isFinite(parsed) ? parsed : 0;
};
const auditFirstNumber = (...values) => {
  for (const value of values) {
    if (value === null || value === undefined || value === '' || value === 'undefined') continue;
    const parsed = parseAuditNumber(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
};

const auditItems = (payload) => {
  let items = payload?.items || [];
  if (typeof items === 'string') items = safeJsonParse(items, []);
  return Array.isArray(items) ? items : [];
};

const auditItemId = (item) => String(item?.item_id?._id || item?.item_id || item?._id || '');
const auditItemPrice = (item) =>
  auditFirstNumber(
    item?.sale_inline_item_price,
    item?.item_price_total,
    item?.item_price,
    item?.selling_price
  );
const auditItemDiscount = (item) => ({
  amount: auditFirstNumber(
    item?.sale_inline_discount_value,
    item?.item_discount,
    item?.discount_amount
  ),
  percentage: auditFirstNumber(
    item?.sale_inline_discount_pervalue,
    item?.item_discount_percentage,
    item?.discount_percentage
  ),
});

// Best-effort percent estimate of a sale's manual discount, for the role's
// discount_max_percent cap: the larger of (total discount amount / subtotal)
// and any raw percent entered on a line or the extra discount. Mirrors the
// till's estimate (sales.js _manualDiscountPct).
const estimateManualDiscountPct = (payload) => {
  const subtotal = auditFirstNumber(payload?.sales_sub_total, payload?.sales_total);
  let amount = 0;
  let maxPct = 0;
  auditItems(payload).forEach((item) => {
    const d = auditItemDiscount(item);
    amount += d.amount;
    if (d.percentage > maxPct) maxPct = d.percentage;
  });
  const extra = auditNumber(payload?.extra_discount);
  if (extra > 0) {
    if ((payload?.extra_discount_type || 'price') === 'percent') {
      if (extra > maxPct) maxPct = extra;
    } else {
      amount += extra;
    }
  }
  if (subtotal > 0) {
    const pctOfBill = (amount / subtotal) * 100;
    if (pctOfBill > maxPct) maxPct = pctOfBill;
  }
  return maxPct;
};

const collectSaleAuditChanges = async (payload, existingSale = null) => {
  const incoming = auditItems(payload);
  const oldItems = auditItems(existingSale);
  const oldById = new Map(oldItems.map((item) => [auditItemId(item), item]));
  const priceChanges = [];
  const discounts = [];

  incoming.forEach((item) => {
    const id = auditItemId(item);
    const oldItem = oldById.get(id);
    const oldPrice = oldItem
      ? auditItemPrice(oldItem)
      : auditFirstNumber(item?.audit_original_price);
    const newPrice = auditItemPrice(item);
    if (oldPrice > 0 && Math.abs(oldPrice - newPrice) > 0.0001) {
      priceChanges.push({
        type: 'price_change',
        item_id: id,
        item_name: item.item_name || oldItem?.item_name || '',
        old_price: oldPrice,
        new_price: newPrice,
      });
    }

    const newDiscount = auditItemDiscount(item);
    const oldDiscount = oldItem ? auditItemDiscount(oldItem) : { amount: 0, percentage: 0 };
    if (
      (newDiscount.amount > 0 || newDiscount.percentage > 0) &&
      (newDiscount.amount !== oldDiscount.amount ||
        newDiscount.percentage !== oldDiscount.percentage)
    ) {
      discounts.push({
        type: 'inline_discount',
        discount_type: newDiscount.percentage > 0 ? 'percent' : 'price',
        item_id: id,
        item_name: item.item_name || oldItem?.item_name || '',
        old_value: newDiscount.percentage > 0 ? oldDiscount.percentage : oldDiscount.amount,
        new_value: newDiscount.percentage > 0 ? newDiscount.percentage : newDiscount.amount,
        old_amount: oldDiscount.amount,
        new_amount: newDiscount.amount,
        old_percentage: oldDiscount.percentage,
        new_percentage: newDiscount.percentage,
      });
    }
  });

  const oldExtra = auditNumber(existingSale?.extra_discount);
  const newExtra = auditNumber(payload?.extra_discount);
  if (newExtra > 0 && newExtra !== oldExtra) {
    discounts.push({
      type: 'extra_discount',
      old_value: oldExtra,
      new_value: newExtra,
      discount_type: payload?.extra_discount_type || existingSale?.extra_discount_type || 'price',
    });
  }
  return { priceChanges, discounts };
};

// Sensitive sale actions also belong in the canonical accountability trail
// (audit_log) that the shift / payout reports read - separate from the activity
// feed written by createActivityLog. Map the activity action -> AUDIT_EVENTS.
const SALE_AUDIT_EVENT = {
  delete: AUDIT_EVENTS.SALE_VOID,
  cancel: AUDIT_EVENTS.SALE_VOID,
  refund: AUDIT_EVENTS.SALE_REFUND,
  discount: AUDIT_EVENTS.DISCOUNT_APPLIED,
  price_change: AUDIT_EVENTS.PRICE_OVERRIDE,
};

const writeSaleAudit = async (req, action, entityId, description, changes) => {
  const user = req.user || {};
  await createActivityLog({
    user: user._id,
    userName: user.username || user.name || user.email || 'System',
    action,
    entity: 'sale',
    entityId,
    description,
    changes,
    branch: resolveBranchId(user, req.session) || BaseModel.currentBranch,
    license: user.license || user.licenseId || BaseModel.license,
    ipAddress: clientIp(req),
    userAgent: typeof req.get === 'function' ? req.get('user-agent') : req.headers?.['user-agent'],
  });

  // Mirror sensitive actions into the append-only accountability trail. Actor +
  // tenant are passed explicitly (same source as the activity log) so this does
  // not depend on the per-request context being set. Fail-safe: record() never
  // throws, so an audit failure can never break the sale operation.
  const event = SALE_AUDIT_EVENT[action];
  if (event) {
    await new AuditService().record(event, {
      entity: 'sale',
      entity_id: entityId,
      actor_user_id: user._id,
      actor_name: user.username || user.name || user.email || null,
      license: user.license || user.licenseId || BaseModel.license,
      branch_id: resolveBranchId(user, req.session) || BaseModel.currentBranch,
      amount: changes && typeof changes.total === 'number' ? changes.total : undefined,
      reason: description,
      details: changes && typeof changes === 'object' ? changes : undefined,
    });
  }
};

const duplicateSaleData = (sale) => ({
  _id: sale._id,
  sales_id: sale._id,
  sale_number: sale.sales_id || '',
  duplicate: true,
  sms: false,
  whatsapp: false,
  print: false,
  mail: false,
  waring: 'success',
  name: sale.customer_name || '',
  phone: sale.customer_phone || '',
  customer_balance: 0,
  country_sort: sale.country_sort || 'in',
});

const findSaleByBillingTransaction = async (license, transactionId) => {
  const query = Sale.findOne({
    license,
    billing_transaction_id: transactionId,
  });
  return query && typeof query.lean === 'function' ? query.lean() : query;
};

const ensureVersementForSavedSale = async (req, sale) => {
  if (!sale || !sale.versement_checkout) return null;
  return require('./versements.controller').ensureForSale(req, sale);
};

const dejavuSansCondensedPath = path.join(
  __dirname,
  '../../../Api/src/vendor/mpdf/mpdf/ttfonts/DejaVuSansCondensed.ttf'
);
const windowsFontDir =
  process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'Fonts') : '';
const reportUnicodeFontPath = windowsFontDir ? path.join(windowsFontDir, 'segoeui.ttf') : '';
const reportUnicodeBoldFontPath = windowsFontDir ? path.join(windowsFontDir, 'segoeuib.ttf') : '';

class SalesController extends BaseController {
  constructor() {
    super(Sale);
    this.model = Sale;
    this.itemService = new ItemService();
    this.create = this.create.bind(this);
    this.update = this.update.bind(this);
    this.getAll = this.getAll.bind(this);
    this.dailySalesReports = this.dailySalesReports.bind(this);
    this.salesGraphicalReports = this.salesGraphicalReports.bind(this);
    this.salesReports = this.salesReports.bind(this);
    this.salesSummaryReports = this.salesSummaryReports.bind(this);
    this.instantSalesReports = this.instantSalesReports.bind(this);
    this.instantSaleDetails = this.instantSaleDetails.bind(this);
    this.categorySalesReportTable = this.categorySalesReportTable.bind(this);
    this.getLatestSales = this.getLatestSales.bind(this);
    this.holdSale = this.holdSale.bind(this);
    this.delete = this.delete.bind(this);
    this.resolveBranchContext = this.resolveBranchContext.bind(this);
  }

  /**
   * Set branch / license / user context on BaseModel so that legacy-
   * style static model methods (sales_model.php parity) can read the same
   * globals as the PHP code did.
   */
  setRequestContext(req) {
    const user = req.user || {};
    const sessionBranch =
      req.tenantContext?.branchId || req.session?.selectedBranchId || req.session?.branch_id;
    const branchAccessEntry = Array.isArray(user.branch_access) ? user.branch_access[0] : null;

    const branchParam =
      sessionBranch ||
      req.query?.branch_id ||
      req.query?.branch ||
      req.body?.branch_id ||
      req.body?.branch ||
      user.branch_id ||
      (user.branch && (user.branch._id || user.branch.id)) ||
      user.default_branch_id ||
      (branchAccessEntry && (branchAccessEntry.branch_id || branchAccessEntry._id)) ||
      null;

    if (branchParam) {
      const raw = Array.isArray(branchParam) ? branchParam[0] : branchParam;
      if (raw instanceof mongoose.Types.ObjectId) {
        BaseModel.currentBranch = raw;
      } else if (mongoose.Types.ObjectId.isValid(String(raw))) {
        BaseModel.currentBranch = new mongoose.Types.ObjectId(String(raw));
      } else {
        BaseModel.currentBranch = raw;
      }
    }

    const licenseParam =
      req.tenantContext?.licenseId ||
      user.license ||
      user.license_id ||
      req.query?.license_id ||
      req.body?.license_id ||
      null;

    if (licenseParam) {
      if (licenseParam instanceof mongoose.Types.ObjectId) {
        BaseModel.license = licenseParam;
      } else if (mongoose.Types.ObjectId.isValid(String(licenseParam))) {
        BaseModel.license = new mongoose.Types.ObjectId(String(licenseParam));
      } else {
        BaseModel.license = licenseParam;
      }
    }

    if (user._id) {
      if (user._id instanceof mongoose.Types.ObjectId) {
        BaseModel.loggedUser = user._id;
      } else if (mongoose.Types.ObjectId.isValid(String(user._id))) {
        BaseModel.loggedUser = new mongoose.Types.ObjectId(String(user._id));
      } else {
        BaseModel.loggedUser = user._id;
      }
    }

    // Prefer login identifier (username/email) for audit trails like stock logs
    const userName = user.username || user.email || user.name;
    if (userName) {
      BaseModel.loggedUserName = userName;
    }

    BaseModel.loggedUserDetails = user;
  }

  async ensureContext(req) {
    this.setRequestContext(req);
  }

  resolveBranchContext(req) {
    const branchId = resolveBranchId(req.user, req.session) || BaseModel.currentBranch;

    let branchName = req.session?.selectedBranchName || null;
    if (!branchName) {
      const branchCandidate = req.user?.branch;
      if (branchCandidate && typeof branchCandidate === 'object') {
        branchName =
          branchCandidate.branch_name || branchCandidate.name || branchCandidate.store_name || null;
      }
    }

    const normalizedBranchId =
      branchId instanceof mongoose.Types.ObjectId
        ? branchId
        : branchId && mongoose.Types.ObjectId.isValid(String(branchId))
          ? new mongoose.Types.ObjectId(String(branchId))
          : null;

    return {
      branch_id: normalizedBranchId,
      branch_name: branchName,
    };
  }

  // Per-request context the loyalty engine needs: which branch, who, and the
  // branch's currency (display-only - the maths is a pure ratio and never looks
  // at the currency). license is already on BaseModel via the tenant middleware.
  buildLoyaltyCtx(req) {
    const u = req.user || {};
    const { branch_id, branch_name } = this.resolveBranchContext(req);
    return {
      branchId: branch_id,
      branchName: branch_name,
      userName: u.username || u.name || u.email || 'System',
      userId: u._id || u.id || null,
      currency: (req.tenantContext && req.tenantContext.currency) || u.currency_type || '',
    };
  }

  /*
   * Turn a redemption request into a validated discount before the sale is
   * priced. The client only says how many points the customer wants to spend;
   * the server decides what that is worth, against this branch's loyalty rules
   * and the customer's real balance, and caps it at the configured share of the
   * bill. An invalid or stale request is dropped (the sale proceeds at full
   * price) rather than allowed to fail the sale.
   */
  async prepareLoyaltyRedemption(req, payload) {
    try {
      const requested = Math.max(
        0,
        parseInt(
          payload.redeem_points != null ? payload.redeem_points : payload.loyalty_redeem_points,
          10
        ) || 0
      );
      // The server owns these fields; never trust a client-sent value.
      payload.loyalty_redeem_points = 0;
      delete payload.loyalty_redeem_value;
      if (!requested || !payload.customer_id) return;
      if (!mongoose.Types.ObjectId.isValid(String(payload.customer_id))) return;

      const ctx = this.buildLoyaltyCtx(req);
      const cfg = await loyaltyService.getConfig(ctx.branchId);
      if (!cfg || !cfg.enabled) return;

      const db = await BaseModel.getDb();
      const cust = await db.collection('customers').findOne({
        _id: new mongoose.Types.ObjectId(String(payload.customer_id)),
        license: BaseModel.license,
      });
      const available = cust && cust.loyalty ? Number(cust.loyalty.points) || 0 : 0;
      const billBasis = Number(payload.loyalty_bill_total || payload.sales_total || 0);
      const r = LoyaltyService.computeRedeem(requested, billBasis, available, cfg);
      if (!r.valid) {
        console.error('[loyalty] redemption ignored:', r.error);
        return;
      }
      payload.loyalty_redeem_points = r.points;
      payload.loyalty_redeem_value = r.value;
    } catch (e) {
      console.error('[loyalty] prepare redemption skipped:', e && e.message);
      payload.loyalty_redeem_points = 0;
      delete payload.loyalty_redeem_value;
    }
  }

  /*
   * Turn a coupon code into a validated discount before the sale is priced. The
   * client sends a code; the server decides what it is worth against this
   * branch's coupons and the customer, and caps it. The validated code and its
   * value ride into processSale as a fixed discount; an invalid or stale code is
   * dropped (the sale proceeds at full price) rather than allowed to fail it.
   */
  async prepareCouponRedemption(req, payload) {
    try {
      const code = String(payload.coupon_code || '').trim();
      // The server owns the applied value; never trust a client-sent amount.
      payload.coupon_discount_value = 0;
      if (!code) {
        payload.coupon_code = '';
        return;
      }
      const ctx = this.buildLoyaltyCtx(req);
      const billBasis = Number(payload.loyalty_bill_total || payload.sales_total || 0);
      const r = await couponService.validate(code, {
        billTotal: billBasis,
        customerId: payload.customer_id || null,
        branchId: ctx.branchId,
      });
      if (!r.valid || !r.data) {
        console.error('[coupon] code ignored:', r.message);
        payload.coupon_code = '';
        return;
      }
      payload.coupon_code = r.data.code;
      payload.coupon_discount_value = r.data.discount;
    } catch (e) {
      console.error('[coupon] prepare redemption skipped:', e && e.message);
      payload.coupon_code = '';
      payload.coupon_discount_value = 0;
    }
  }

  /*
   * Enforce the customer's credit limit before an on-credit sale is priced. Only
   * an explicit credit sale (partial, or the unpaid toggle) counts; a normal paid
   * sale is never touched. Returns { blocked, error } - blocked only when a limit
   * is actually configured and this sale would break it. Fail-open: any error in
   * the check lets the sale through rather than blocking a shop over a glitch.
   */
  async checkCustomerCreditLimit(req, payload) {
    const role = String(req.user?.usertype || req.user?.role || '').trim().toLowerCase();
    if (role === 'admin' || role === 'super_admin') return { blocked: false };
    const total = Number(payload.sales_total) || 0;
    const isPartial = String(payload.partial_check) === 'true';
    const isUnpaid = String(payload.unpaid) === 'true';
    const paid = Number(payload.partial_balance);
    // Reject malformed entered amounts even when the unpaid toggle is on;
    // processSale still receives this payload and must never store an invalid
    // paid_amount greater than the sale total.
    if (isPartial && (!Number.isFinite(paid) || paid < 0 || paid > total + 0.009)) {
      return { blocked: true, error: 'Enter a payment amount between 0 and the sale total.' };
    }
    // The unpaid toggle overrides any entered amount in processSale, so use
    // the same precedence when deciding whether this sale creates receivables.
    // A partial payment is authoritative even if an older UI toggle leaves
    // the legacy unpaid flag stale. Credit is always total minus amount paid.
    // Only a non-partial, explicitly unpaid sale carries the entire bill.
    const creditAmount = isPartial
      ? Math.max(0, total - paid)
      : isUnpaid
        ? Math.max(0, total)
        : 0;

    if (creditAmount <= 0) return { blocked: false };

    try {
      const customerId = String(payload.customer_id || '').trim();
      const customerName = String(payload.customer_name || '').trim();
      if (!customerId || !mongoose.Types.ObjectId.isValid(customerId) ||
          /walk.?in|cash customer|comptoir|client\s+de\s+passage/i.test(customerName)) {
        // Walk-in partial payments stay attached to the sale ticket; they do not
        // create a registered-customer receivable or customer-ledger entry.
        return { blocked: false };
      }

      // Validate the actual account in the tenant database; a forged ObjectId or
      // a stale walk-in customer id must never create an account receivable.
      const db = await BaseModel.getDb();
      const customer = await db.collection('customers').findOne({
        _id: new mongoose.Types.ObjectId(customerId),
        license: BaseModel.license,
        is_deleted: { $ne: true },
        status: { $nin: ['inactive', 'blocked'] },
      }, { projection: { _id: 1, name: 1 } });
      if (!customer || /walk.?in|cash customer|comptoir|client\s+de\s+passage/i.test(String(customer.name || ''))) {
        return { blocked: false };
      }

      const ctx = this.buildLoyaltyCtx(req);
      const r = await creditService.checkCreditLimit(customerId, creditAmount, ctx.branchId);
      if (r && !r.allowed) {
        return {
          blocked: true,
          error: `Credit limit exceeded. Limit ${r.limit}, already outstanding ${r.outstanding}, this sale would make it ${r.wouldBe}.`,
          data: r,
        };
      }
      return { blocked: false };
    } catch (e) {
      // Fail closed for credit: a database/ledger failure must not silently turn
      // an unverified debt into a saved sale. Fully-paid sales never enter here.
      console.error('[credit] validation failed:', e && e.message);
      return {
        blocked: true,
        error: 'Could not verify the customer account and credit balance. Please retry or collect the full amount.',
      };
    }
  }

  /*
   * Loyalty is a side effect of a completed sale, not part of saving one. It
   * runs after the sale is safely committed and is wrapped so that a loyalty
   * failure can never fail a sale. Walk-in sales (no customer) do nothing. Both
   * the spend and the earn are idempotent per sale, so a retry or an Edit will
   * not double-spend points or double-credit them.
   */
  async applyLoyaltyEarn(req, saleData) {
    try {
      const saleId = saleData && (saleData._id || saleData.sales_id);
      if (!saleId) return;
      const SaleModel = this.model || Sale;
      const sale = await salesService.getSaleById(saleId, { SaleModel });
      if (!sale || !sale.customer_id) return; // walk-in => no loyalty
      if (sale.status === SALE_STATUS.CANCELLED) return;
      const ctx = this.buildLoyaltyCtx(req);

      // Spend first: the points the customer chose to redeem on this bill.
      const redeemPts = Math.max(0, parseInt(sale.loyalty_redeem_points, 10) || 0);
      if (redeemPts > 0) {
        await loyaltyService.applyRedeemPoints(sale.customer_id, {
          points: redeemPts,
          value: Number(sale.loyalty_redeem_value) || 0,
          saleId: sale._id || saleId,
          reference: sale.sales_id || '',
          ctx,
        });
      }

      // Then earn on what they actually paid (already net of the redemption).
      const amount = Number(sale.sales_total || sale.total || 0);
      if (amount > 0) {
        const earned = await loyaltyService.earn(sale.customer_id, {
          amount,
          saleId: sale._id || saleId,
          reference: sale.sales_id || '',
          ctx,
        });
        /* Hand the points back to the till. This runs before the response is
           written, so attaching them here puts them in it - and the cashier
           can tell the customer what they just earned while they are still
           standing there, which is the only moment it is worth anything.
           Absent or zero simply means the strip says nothing about loyalty. */
        const pts = Number(earned?.data?.points) || 0;
        if (pts > 0) {
          saleData.loyalty_earned = {
            points: pts,
            balance: Number(earned?.data?.balance) || 0,
            tier: earned?.data?.tier || '',
          };
        }
        // If this is the referred customer's first qualifying purchase, reward
        // both them and whoever referred them.
        await loyaltyService.grantReferralIfEligible(sale.customer_id, {
          amount,
          saleId: sale._id || saleId,
          ctx,
        });
      }
    } catch (e) {
      console.error('[loyalty] sale hook skipped:', e && e.message);
    }
  }

  /*
   * Record a coupon redemption once the sale is committed - separate from
   * loyalty because a coupon needs no customer (walk-in sales can use one). The
   * discount was already applied to the bill in processSale; this just books the
   * usage. Idempotent per sale and wrapped so it can never fail a sale.
   */
  async applyCoupon(req, saleData) {
    try {
      const saleId = saleData && (saleData._id || saleData.sales_id);
      if (!saleId) return;
      const SaleModel = this.model || Sale;
      const sale = await salesService.getSaleById(saleId, { SaleModel });
      if (!sale || sale.status === SALE_STATUS.CANCELLED) return;
      const code = (sale.coupon_code || '').toString().trim();
      const discount = Number(sale.coupon_discount_value) || 0;
      if (!code || !(discount > 0)) return;
      await couponService.apply(code, {
        saleId: sale._id || saleId,
        customerId: sale.customer_id || null,
        customerName: sale.customer_name || '',
        billTotal: Number(sale.sales_total || sale.total || 0),
        discount,
        reference: sale.sales_id || '',
        ctx: this.buildLoyaltyCtx(req),
      });
    } catch (e) {
      console.error('[coupon] apply skipped:', e && e.message);
    }
  }

  /*
   * Mint a cashback coupon for a completed sale - a discount the customer can
   * spend on their next visit. Idempotent per sale, and wrapped so it can never
   * fail a sale. Works for walk-in sales too; delivery just needs a phone.
   */
  async applyCashback(req, saleData) {
    try {
      const saleId = saleData && (saleData._id || saleData.sales_id);
      if (!saleId) return;
      const SaleModel = this.model || Sale;
      const sale = await salesService.getSaleById(saleId, { SaleModel });
      if (!sale || sale.status === SALE_STATUS.CANCELLED) return;
      await cashbackService.issueForSale(sale, { ctx: this.buildLoyaltyCtx(req) });
    } catch (e) {
      console.error('[cashback] issue skipped:', e && e.message);
    }
  }

  // Shared internal implementation for creating or holding a sale (PHP salesInsertUpdate parity)
  // Manual remise is an ordinary till action. Keep the method in place
  // for both Add and Edit call sites, but do not block a sale or require a
  // manager token based on role permissions or discount percentage.
  discountNeedsApproval(req, payload, auditChanges) {
    return false;
  }

  async buildSaleContext(req) {
    const { branch_id, branch_name } = this.resolveBranchContext(req);
    const user = req.user || {};
    return salesService.enrichSaleContext({
      branchId: branch_id,
      branchName: branch_name,
      licenseId: BaseModel.license || user.license || user.license_id,
      userId: user._id,
      userName: user.username || user.name || 'System',
      isAdmin: ['admin', 'super_admin'].includes(String(user.usertype || user.role || '').trim().toLowerCase()),
      deviceId: getRequestDeviceId(req),
      salesPrefix: 'INV',
      stockManagement: true,
      stockLogStatus: true,
      roundOff: true,
      branchSettings: {},
      branchState: '',
      seatingProtocol: true,
    });
  }

  async businessDiscountDecision(req, res, next) {
    try {
      await this.ensureContext(req);
      if (
        req.params.requestId === 'capabilities' &&
        req.method === 'GET' &&
        !require('../services/business-checkout-transport').checkoutMode()
      )
        return res.json({
          data: {
            enabled: false,
            branchId: String(this.resolveBranchContext(req).branch_id || ''),
            requesterId: String(req.user?._id || ''),
          },
        });
      const context = await this.buildSaleContext(req);
      const decisions = require('../services/business-checkout-decisions').createCheckoutDecisions(
        await BaseModel.getDb()
      );
      let record;
      if (req.params.operationId && req.method === 'GET') {
        record = await decisions.lookup(context, req.user, req.params.operationId);
      } else if (req.params.requestId === 'capabilities' && req.method === 'GET') {
        record = await decisions.capabilities(context, req.user);
      } else if (req.params.requestId === 'recoveries' && req.method === 'GET') {
        record = await decisions.recoveries(
          context,
          req.user,
          req.query?.cursor,
          req.query?.requests === '1'
        );
      } else if (req.method === 'GET') {
        record = await decisions.read(context, req.user, req.params.requestId);
      } else if (req.params.requestId) {
        record = await decisions.cancel(context, req.user, req.params.requestId);
      } else {
        record = await decisions.request(context, req.user, req.body?.sale, req.body?.reason);
      }
      return res.json({ data: record });
    } catch (error) {
      if (error.status && error.code)
        return res.status(error.status).json({ error: { code: error.code } });
      next(error);
    }
  }

  async createOrHoldInternal(
    req,
    res,
    next,
    { processOverride = null, successMessage = SUCCESS_MESSAGES.SALE_ADDED } = {}
  ) {
    try {
      let payload = req.createSalePayload || req.body;
      if (typeof payload === 'string') {
        payload = safeJsonParse(payload, req.body);
      } else if (payload && typeof payload.data === 'string') {
        // Handle "data" wrapper (legacy PHP structure)
        payload = safeJsonParse(payload.data, payload);
      }

      await this.ensureContext(req); // Ensure BaseModel globals are set
      const user = req.user || {};
      if (payload.versement_checkout) {
        const meta = payload.versement_checkout, total = Number(payload.sales_total || payload.total || 0);
        const initial = Number(meta.initial_amount), method = String(meta.initial_method || 'cash').toLowerCase();
        // F6 is a dedicated advance-payment flow, not an ordinary partial
        // payment. The advance is recorded independently and may cover or exceed
        // the discounted sale total; never reject a valid sale because the
        // entered advance is greater than the final payable after remise.
        if (!String(meta.customer_name || '').trim() || !(initial > 0) || !(total > 0) ||
            !Number.isFinite(initial) || !['cash','tpe','baridimob'].includes(method)) {
          return this.error(res, 'Versement client name, amount and payment method are required.', 400);
        }
        payload.payment_mode = 'Versement';
        payload.multi_payment = { Versement: roundToTwo(total) };
        payload.partial_check = 'false';
        payload.partial_balance = String(roundToTwo(total));
        payload.unpaid = 'false';
      }
      const billingTransactionId = String(payload.billing_transaction_id || '').trim();
      if (billingTransactionId) {
        payload.billing_transaction_id = billingTransactionId.slice(0, 128);
        const existingSale = await findSaleByBillingTransaction(
          BaseModel.license || user.license || user.license_id,
          payload.billing_transaction_id
        );
        if (existingSale) {
          if (existingSale.versement_checkout) await ensureVersementForSavedSale(req, existingSale);
          return this.success(
            res,
            duplicateSaleData(existingSale),
            'Sale already saved. Duplicate billing prevented.',
            200
          );
        }
      }

      // Normalize the till-selected seller before pricing/persistence. Keep this separate from the authenticated account.
      payload.cashier_name = String(payload.cashier_name || payload.seller_name || payload.vendeur || '').trim().slice(0, 80);

      // Build Context for Service
      const context = await this.buildSaleContext(req);

      // Delegate core Add / Hold business logic to salesService.processSale,
      // which is a line-by-line port of PHP sales_model::salesInsertUpdate.
      const processValue =
        processOverride != null && processOverride !== undefined ? processOverride : 'Add';
      const auditChanges =
        processValue === 'Hold'
          ? { priceChanges: [], discounts: [] }
          : await collectSaleAuditChanges(payload);

      if (payload.business_decision_id && processValue !== 'Add') {
        return res.status(422).json({ error: { code: 'unsupported_discount_combination' } });
      }
      if (
        processValue !== 'Hold' &&
        !payload.business_decision_id &&
        this.discountNeedsApproval(req, payload, auditChanges)
      ) {
        return this.error(res, ERROR_MESSAGES.DISCOUNT_NEEDS_APPROVAL, 403);
      }

      // Validate any loyalty redemption and coupon BEFORE the sale is priced, so
      // the discounts that reach processSale are ones the branch's rules, the
      // customer's balance and the coupon's limits actually allow. A held bill
      // earns and spends nothing.
      if (processValue !== 'Hold') {
        await this.prepareLoyaltyRedemption(req, payload);
        await this.prepareCouponRedemption(req, payload);
        const creditCheck = await this.checkCustomerCreditLimit(req, payload);
        if (creditCheck.blocked) {
          return this.error(res, creditCheck.error, 400, creditCheck.data);
        }
      }

      let decisionOptions;
      if (payload.business_decision_id) {
        const decisions =
          require('../services/business-checkout-decisions').createCheckoutDecisions(
            await BaseModel.getDb()
          );
        decisionOptions = { beforeCommit: await decisions.gate(context, user, payload) };
      }
      const result = decisionOptions
        ? await salesService.processSale(payload, '', processValue, context, decisionOptions)
        : await salesService.processSale(payload, '', processValue, context);

      if (!result || typeof result !== 'object') {
        return this.error(res, ERROR_MESSAGES.FAILED_TO_SAVE_SALE_UNEXPECTED, 500);
      }

      if (result.status !== true) {
        if (decisionOptions && result.decisionError) {
          return res
            .status(result.decisionError.status)
            .json({ error: { code: result.decisionError.code } });
        }
        if (billingTransactionId && /duplicate key|E11000/i.test(result.message || '')) {
          const existingSale = await findSaleByBillingTransaction(
            BaseModel.license || user.license || user.license_id,
            payload.billing_transaction_id
          );
          if (existingSale) {
            return this.success(
              res,
              duplicateSaleData(existingSale),
              'Sale already saved. Duplicate billing prevented.',
              200
            );
          }
        }
        // Mirror PHP controller behaviour: bubble up model message and data
        // when salesInsertUpdate fails.
        return this.error(res, result.message || ERROR_MESSAGES.SALES_NOT_ADDED, 400, result.data);
      }

      if (processValue === 'Add' && payload.versement_checkout) {
        const id = result.data?._id || result.data?.sales_id, number = result.data?.sale_number || '';
        const saleQuery = { $or: [
          ...(id && mongoose.Types.ObjectId.isValid(String(id)) ? [{ _id: new mongoose.Types.ObjectId(String(id)) }] : []),
          ...(number ? [{ sales_id: String(number) }] : []),
        ] };
        const savedSale = await req.db.collection('sales').findOne(saleQuery);
        if (!savedSale) throw new Error('Sale saved but Versement metadata needs reconciliation; retry the same checkout.');
        result.data.versement = await ensureVersementForSavedSale(req, savedSale);
      }

      const message =
        processValue === 'Hold'
          ? 'Sales has been successfully hold'
          : result.message || successMessage;

      const auditSaleId =
        result.data?.sale_number ||
        result.data?.sales_id ||
        result.data?.sale_id ||
        result.data?._id ||
        result.data?.id ||
        'new-sale';
      if (auditChanges.priceChanges.length) {
        await writeSaleAudit(
          req,
          'price_change',
          auditSaleId,
          'Item price changed during sale',
          auditChanges.priceChanges
        );
      }
      if (auditChanges.discounts.length) {
        await writeSaleAudit(
          req,
          'discount',
          auditSaleId,
          'Discount applied during sale',
          auditChanges.discounts
        );
      }

      // A held bill is not a completed sale, so it earns/redeems nothing yet.
      if (processValue !== 'Hold') {
        await this.applyLoyaltyEarn(req, result.data);
        await this.applyCoupon(req, result.data);
        await this.applyCashback(req, result.data);
      }

      return this.success(res, result.data, message, 200);
    } catch (error) {
      if (Number.isInteger(error.status) && typeof error.code === 'string')
        return res.status(error.status).json({ error: { code: error.code } });
      next(error);
    }
  }

  // Create a new sale
  async create(req, res, next) {
    return this.createOrHoldInternal(req, res, next, {
      processOverride: null,
      successMessage: SUCCESS_MESSAGES.SALE_ADDED,
    });
  }

  async update(req, res, next) {
    try {
      // Sale modification is available to every authenticated POS user.
      // The route is protected by JWT middleware and the sale is still scoped
      // to the authenticated user's license and branch below. Do not block
      // F1/F2 edits on a separate sales:write permission bit.
      if (!req.user || !(req.user._id || req.user.id)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED_UPDATE_SALES, 403);
      }

      const { id } = req.params;
      let payload = req.updateSalePayload;
      let normalizedItems = req.updateSaleItems;

      if (!payload) {
        payload = req.body;
        if (typeof payload === 'string') {
          payload = safeJsonParse(payload, null);
        }

        if (!payload || typeof payload !== 'object') {
          return this.error(res, ERROR_MESSAGES.INVALID_SALE_PAYLOAD, 400);
        }

        let rawItems = payload.items;
        if (typeof rawItems === 'string') {
          rawItems = safeJsonParse(rawItems, []);
        }

        normalizedItems = normalizeSaleItems(rawItems);

        if (!normalizedItems.length) {
          return this.error(res, ERROR_MESSAGES.AT_LEAST_ONE_VALID_SALE_ITEM_REQUIRED, 400);
        }
      }

      await this.ensureContext(req);
      const { branch_id, branch_name } = this.resolveBranchContext(req);
      const user = req.user || {};

      let context = {
        branchId: branch_id,
        branchName: branch_name,
        licenseId: BaseModel.license || user.license || user.license_id,
        userId: user._id,
        userName: user.username || user.name || 'System',
        deviceId: getRequestDeviceId(req),
        salesPrefix: 'INV',
        stockManagement: true,
        stockLogStatus: true,
        roundOff: true,
        branchSettings: {},
        branchState: '',
      };

      if (!branch_id) {
        return this.error(res, ERROR_MESSAGES.BRANCH_CONTEXT_REQUIRED_UPDATE, 400);
      }

      const SaleModel = this.model || Sale;
      // Verify the sale exists via the service helper to keep DB access
      // out of the controller layer while preserving the 404 behaviour.
      const existingSale = await salesService.getSaleById(id, { SaleModel });

      if (!existingSale) {
        return this.error(res, ERROR_MESSAGES.SALES_DETAILS_NOT_FOUND, 404);
      }

      const auditChanges = await collectSaleAuditChanges(payload, existingSale);

      if (this.discountNeedsApproval(req, payload, auditChanges)) {
        return this.error(res, ERROR_MESSAGES.DISCOUNT_NEEDS_APPROVAL, 403);
      }

      // Delegate Edit business logic to salesService.processSale (PHP
      // salesInsertUpdate parity for $process = 'Edit').
      // Enrich the context with branch-specific settings via the service
      context = await salesService.enrichSaleContext(context);

      const result = payload.paid_bill_correction
        ? await require('../services/paid-bill-edit').amend(req, payload, context)
        : await salesService.processSale(payload, id, 'Edit', context);

      if (!result || typeof result !== 'object') {
        return this.error(res, ERROR_MESSAGES.FAILED_TO_UPDATE_SALE_UNEXPECTED, 500);
      }

      if (result.status !== true) {
        return this.error(
          res,
          result.message || ERROR_MESSAGES.SALES_NOT_UPDATED,
          400,
          result.data
        );
      }

      if (auditChanges.priceChanges.length) {
        await writeSaleAudit(
          req,
          'price_change',
          existingSale.sales_id || id,
          'Item price changed while editing sale',
          auditChanges.priceChanges
        );
      }
      if (auditChanges.discounts.length) {
        await writeSaleAudit(
          req,
          'discount',
          existingSale.sales_id || id,
          'Discount changed while editing sale',
          auditChanges.discounts
        );
      }

      // Read back the committed Mongo document before acknowledging an edit.
      // The small savedAnswer returned by processSale is only a receipt
      // acknowledgement; returning it as though it were the sale made clients
      // keep displaying the pre-edit ticket. The authoritative response is the
      // persisted document read after .save().
      const persistedSale = await salesService.getSaleById(id, { SaleModel });
      if (!persistedSale) {
        return this.error(res, 'La vente modifiée est introuvable après enregistrement.', 500);
      }

      // PHP sales.php::edit() forwards the model message directly.
      return this.success(
        res,
        persistedSale,
        result.message || SUCCESS_MESSAGES.SALE_UPDATED,
        200
      );
    } catch (error) {
      // Paid-bill correction uses branch-access errors with a numeric status.
      // Return expected refusals to the till instead of masking them as a 500.
      const status = error.statusCode || error.status;
      if (Number.isInteger(status) && status >= 400 && status < 500) {
        return this.error(res, error.message, status);
      }
      next(error);
    }
  }

  // Durable, tenant-scoped edit journal. Do not depend only on embedded sale history.
  async modificationHistory(req, res) {
    try {
      if (!this.checkPermission('sales', 'read', req.user)) return this.error(res, ERROR_MESSAGES.UNAUTHORIZED_VIEW_SALES, 403);
      await this.ensureContext(req);
      const context = this.resolveBranchContext(req);
      const branchId = context?.branch_id;
      if (!branchId) return this.error(res, 'Branch context required', 400);
      const branchValues = [branchId, String(branchId)];
      const license = BaseModel.license || req.user?.license || req.user?.license_id;
      const licenseValues = license ? [license, String(license)] : [];
      const db = await BaseModel.getDb();
      const ledger = await db.collection('sale_edit_adjustments').find({
        branch_id: { $in: branchValues },
        ...(licenseValues.length ? { license: { $in: licenseValues } } : {}),
      }).sort({ created_at: -1, date: -1 }).limit(10000).toArray();
      const ids = [...new Set(ledger.map(row => String(row.sale_id || '')).filter(id => mongoose.Types.ObjectId.isValid(id)))];
      const sales = ids.length ? await db.collection('sales').find({
        _id: { $in: ids.map(id => new mongoose.Types.ObjectId(id)) },
        branch_id: { $in: branchValues },
        ...(licenseValues.length ? { license: { $in: licenseValues } } : {}),
      }).project({ sales_id: 1, sale_number: 1, customer_name: 1, cashier_name: 1, user_name: 1, date: 1, created_date: 1, sales_total: 1, total: 1 }).toArray() : [];
      const saleById = new Map(sales.map(sale => [String(sale._id), sale]));
      const rows = ledger.map(event => ({
        ...event,
        created_at: event.created_at || event.date || event.updated_at || null,
        sale: saleById.get(String(event.sale_id || '')) || {
          _id: event.sale_id || '', sales_id: event.sales_id || '',
          customer_name: event.customer_name || 'Client de passage',
        },
      }));
      const legacySales = await db.collection('sales').find({
        branch_id: { $in: branchValues },
        ...(licenseValues.length ? { license: { $in: licenseValues } } : {}),
        $or: [
          { edit_adjustment_history: { $exists: true, $ne: [] } },
          { last_edit_adjustment: { $exists: true, $ne: null } },
        ],
      }).project({ sales_id: 1, sale_number: 1, customer_name: 1, cashier_name: 1, user_name: 1, date: 1, created_date: 1, edit_adjustment_history: 1, last_edit_adjustment: 1 }).limit(10000).toArray();
      const seen = new Set(rows.map(row => String(row.sale_id || row.sale?._id || '') + '|' + new Date(row.created_at || 0).getTime()));
      for (const sale of legacySales) {
        const events = Array.isArray(sale.edit_adjustment_history) && sale.edit_adjustment_history.length
          ? sale.edit_adjustment_history : sale.last_edit_adjustment ? [sale.last_edit_adjustment] : [];
        for (const event of events) {
          const at = event.created_at || event.date || event.updated_at;
          const key = String(sale._id) + '|' + new Date(at || 0).getTime();
          if (seen.has(key)) continue;
          seen.add(key);
          rows.push({ ...event, sale_id: sale._id, sales_id: sale.sales_id || sale.sale_number || '', created_at: at || null, sale });
        }
      }
      rows.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
      return this.success(res, { list: rows, total: rows.length }, 'Modification history loaded', 200);
    } catch (error) {
      console.error('[Sales modification history] failed:', error);
      return this.error(res, error.message || 'Could not load modification history', 500);
    }
  }

  // Get all sales with filtering and pagination (legacy frontend-compatible)
  async getAll(req, res, next) {
    try {
      if (!this.checkPermission('sales', 'read', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED_VIEW_SALES, 403);
      }

      await this.ensureContext(req);

      const { page = 1, limit = 10, filters: rawFilters } = req.query;

      const numericLimit = Math.max(1, parseInt(limit, 10) || 10);
      const numericPage = Math.max(1, parseInt(page, 10) || 1);

      const SaleModel = this.model || Sale;

      // Parse legacy filters coming from the frontend (date range, sale_process, etc.)
      const parsedFilters = parseSalesFilters(rawFilters || {});

      // Apply session filtering to sales filters if user has permission
      const filteredSalesFilters = await sessionFilterUtil.applySessionFilterToSalesFilters(
        req,
        parsedFilters
      );

      // Apply branch scoping similar to PHP behaviour
      const { validBranchIds } = parseBranchIdsFromRequest(req);
      const filter = { ...filteredSalesFilters };
      // Customer profile history must match both legacy and V2 sale schemas.
      const customerIdFilter = req.query.customer_id || req.query.customerId;
      if (customerIdFilter) {
        const normalizedCustomerId = normalizeToMongooseId(customerIdFilter);
        if (normalizedCustomerId) {
          filter.$and = [
            ...(Array.isArray(filter.$and) ? filter.$and : []),
            {
              $or: [
                { customer: normalizedCustomerId },
                { customer_id: normalizedCustomerId },
                { customerId: normalizedCustomerId },
                { 'customer._id': normalizedCustomerId },
              ],
            },
          ];
        }
      }
      // F6 orders enter Sales History only after the full balance is settled.
      // Partial collections remain visible in the dedicated Versements ledger.
      filter.$nor = [
        ...(Array.isArray(filter.$nor) ? filter.$nor : []),
        { versement_checkout: { $exists: true }, versement_settled: { $ne: true } },
      ];
      if (validBranchIds.length) {
        // PHP sales list historically filters on branch_id; mirror that
        // here so we correctly match both legacy PHP documents (which
        // only had branch_id) and new Node sales (where branch_id is
        // synced from branch in the pre-save hook).
        filter.branch_id = { $in: validBranchIds };
      }

      // License scoping: in the PHP code, almost all sales queries
      // include the current license as part of the match filter. The
      // BaseModel.license value is set in ensureContext, so
      // enforce the same constraint here to avoid cross-license or
      // cross-branch bleed-through.
      if (BaseModel.license) {
        filter.license = BaseModel.license;
      }

      // Include only bills containing at least one one-off / Vente rapide line when requested.
      // This uses the same sales-read permission and branch/license scope as normal history.
      if (String(req.query.contains_quick_sale || '').toLowerCase() === 'true') {
        filter.$and = [...(Array.isArray(filter.$and) ? filter.$and : []), { $or: [
          ...['items', 'itemsale', 'sale_items', 'products', 'details', 'lines'].flatMap(path => [
            { [path + '.item_status']: { $in: ['instant', 'quick', 'quick_sale', 'fast_sale', 'vente_rapide', 'vente rapide'] } },
            { [path + '.status']: { $in: ['instant', 'quick', 'quick_sale', 'fast_sale', 'vente_rapide', 'vente rapide'] } },
            { [path + '.type']: { $in: ['instant', 'quick_sale', 'fast_sale', 'vente_rapide'] } },
            { [path + '.is_instant_item']: true }, { [path + '.is_quick_sale']: true },
            { [path + '.item_status']: { $regex: 'instant|quick|fast|rapide', $options: 'i' } },
          ]),
        ] }];
      }

      // By default, hide cancelled sales in history unless explicitly requested
      if (!Object.prototype.hasOwnProperty.call(filter, 'status')) {
        filter.status = { $ne: SALE_STATUS.CANCELLED };
      }

      // Sort the same sale timestamp shown in Sales History, including time of day.
      const options = {
        page: numericPage,
        limit: numericLimit,
        sortBy: 'date:desc,_id:desc',
      };

      /*
       * Sort, whitelisted (owner: highest bill, most items, date). Only
       * these names reach the query - a raw client-supplied field would
       * sort by anything on the document.
       */
      const SALE_SORTS = {
        recent: 'created_date:desc,_id:desc',
        date_desc: 'date:desc,_id:desc',
        date_asc: 'date:asc,_id:asc',
        updated_desc: 'updated_date:desc,_id:desc',
        total_desc: 'sales_total:desc,_id:desc',
        total_asc: 'sales_total:asc,_id:desc',
        items_desc: 'number_of_items:desc,_id:desc',
      };
      if (SALE_SORTS[req.query.sort]) {
        options.sortBy = SALE_SORTS[req.query.sort];
      }

      if (req.query.table_number || req.query.tables_only || req.query.serving_period) {
        const branchDoc = await salesService.getBranchById(BaseModel.currentBranch);
        if (!branchDoc || ![true, 'true', 'enable', 1, '1'].includes(branchDoc.table_options)) {
          return this.error(res, 'Restaurant filters require Restaurant to be enabled.', 400);
        }
        const periods = req.query.serving_period
          ? await salesService.getReportServingPeriods()
          : [];
        const clauses = require('../helpers/restaurant-history-filter').restaurantHistoryFilter(
          req.query,
          periods,
          branchDoc.time_zone || process.env.DEFAULT_TIMEZONE || 'UTC'
        );
        filter.$and = [...(filter.$and || []), ...clauses];
      }
      const provenance = require('../helpers/sales-history-provenance')(req.query);
      if (provenance.length) filter.$and = [...(filter.$and || []), ...provenance];
      const result = await salesService.listSales(filter, options, { SaleModel });

      const docs = Array.isArray(result?.results) ? result.results : [];
      const list = docs.map((doc) => formatSaleListEntry(doc)).filter(Boolean);

      const total = typeof result?.totalResults === 'number' ? result.totalResults : list.length;
      const totalPages =
        typeof result?.totalPages === 'number' && result.totalPages > 0
          ? result.totalPages
          : Math.max(1, Math.ceil(total / numericLimit));

      const payload = {
        list,
        current_page: result?.page || numericPage,
        per_page: result?.limit || numericLimit,
        total_pages: totalPages,
        total,
      };

      if (req.query.include_summary === 'true') {
        // Reuse the fully scoped and filtered history query, including session restrictions.
        payload.summary = await require('../services/sales-history-summary')(
          SaleModel,
          filter
        ).catch(() => null);
      }

      return this.success(res, payload, SUCCESS_MESSAGES.SALES_RETRIEVED, 200);
    } catch (error) {
      next(error);
    }
  }

  async counterKotPrint(req, res, next) {
    try {
      if (!this.checkPermission('sales', 'read', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED_VIEW_SALES, 403);
      }
      await this.ensureContext(req);
      const printing = require('../repositories/counter-kot-print.repository');
      const data = await printing.handle(req.params.id, req.body);
      return this.success(res, data);
    } catch (error) {
      if (error.status) return this.error(res, error.message, error.status);
      next(error);
    }
  }

  /** Resolve an exact scanned receipt code to its sale document ID. */
  async receiptLookup(req, res, next) {
    try {
      if (!this.checkPermission('sales', 'read', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED_VIEW_SALES, 403);
      }
      await this.ensureContext(req);
      const code = String(req.params.code || '').trim();
      if (!code || code.length > 128) return this.error(res, 'Enter a valid receipt barcode.', 400);
      const SaleModel = this.model || Sale;
      const criteria = [{ sales_id: code }, { invoice_number: code }];
      if (mongoose.Types.ObjectId.isValid(code)) criteria.push({ _id: new mongoose.Types.ObjectId(code) });
      const scope = BaseModel.license ? { license: BaseModel.license } : {};
      const sale = await SaleModel.findOne({ ...scope, $or: criteria })
        .select('_id sales_id invoice_number')
        .lean();
      if (!sale) return this.error(res, 'No sale matches this exact receipt barcode.', 404);
      return this.success(res, { id: String(sale._id), sales_id: sale.sales_id || '', invoice_number: sale.invoice_number || '' }, SUCCESS_MESSAGES.GET_SUCCESSFULLY);
    } catch (error) {
      next(error);
    }
  }

  async getOne(req, res, next) {
    try {
      if (!this.checkPermission('sales', 'read', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED_VIEW_SALES, 403);
      }

      const { id } = req.params;

      await this.ensureContext(req);

      const SaleModel = this.model || Sale;
      const result = await salesService.getLegacySaleDetails(id, { SaleModel });

      if (
        result &&
        typeof result === 'object' &&
        Object.prototype.hasOwnProperty.call(result, 'status')
      ) {
        if (result.status === true && result.data != null) {
          return this.success(res, result.data, SUCCESS_MESSAGES.GET_SUCCESSFULLY);
        }
        return this.error(res, ERROR_MESSAGES.SALES_DETAILS_NOT_FOUND, 404, result);
      }

      if (!result) {
        return this.error(res, ERROR_MESSAGES.SALES_DETAILS_NOT_FOUND, 404);
      }

      return this.success(res, result, SUCCESS_MESSAGES.GET_SUCCESSFULLY);
    } catch (error) {
      next(error);
    }
  }

  async delete(req, res, next) {
    try {
      if (String(req.user?.usertype || req.user?.role || '').toLowerCase() !== 'super_admin') {
        return this.error(res, 'Only super admins can hard delete sales', 403);
      }
      if (!this.checkPermission('sales', 'delete', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED_DELETE_SALES, 403);
      }

      // A sale delete is a void. If this user can't void on their own, require a
      // valid manager-approval token (minted by /authorizations/verify-pin|card).
      // Fails open for unconfigured users so existing tills are never blocked.
      if (!canPos(req.user, 'void_sale')) {
        const approved = isApprovedFor(
          req.body && req.body.approval_token,
          'void_sale',
          req.user && req.user._id
        );
        if (!approved) {
          return this.error(res, 'Voiding a sale needs manager approval', 403);
        }
      }

      // Ensure BaseModel branch / license / user context is set for
      // deleteSaleCollectionData side-effects (stock, wallet, logs, etc.).
      await this.ensureContext(req);

      const rawBody = req.body || {};

      const deleteSettings = await salesService.getBranchById(BaseModel.currentBranch);
      if (!deleteSettings || ![true, 'true'].includes(deleteSettings.allow_sale_hard_delete)) {
        return this.error(res, 'Hard delete of sales is disabled in Sales settings', 403);
      }
      if (![true, 'true'].includes(deleteSettings.module_recyclebin_enable)) {
        return this.error(res, 'Enable Recycle Bin before deleting sales', 403);
      }

      const extractIds = (body) => {
        if (!body) return [];

        // Most common case (current frontend): { data: ["<_id>", ...] }
        if (Array.isArray(body.data)) {
          return body.data;
        }

        // data might be a JSON stringified array
        if (typeof body.data === 'string') {
          const trimmed = body.data.trim();
          if (trimmed) {
            try {
              const parsed = JSON.parse(trimmed);
              if (Array.isArray(parsed)) return parsed;
            } catch {
              // fall through to legacy handling
            }
          }
        }

        // Legacy shapes: ids / sales_ids / sale_ids / selected_ids / selected
        const { ids, sales_ids, sale_ids, selected_ids, selected } = body;
        let rawIds = ids || sales_ids || sale_ids || selected_ids || selected;

        if (typeof rawIds === 'string') {
          const parsed = safeJsonParse(rawIds, null);
          if (Array.isArray(parsed)) {
            rawIds = parsed;
          } else {
            rawIds = rawIds
              .split(',')
              .map((value) => value.trim())
              .filter(Boolean);
          }
        } else if (rawIds && typeof rawIds === 'object' && !Array.isArray(rawIds)) {
          rawIds = Object.values(rawIds);
        }

        if (Array.isArray(rawIds)) {
          return rawIds;
        }

        // Fallback: body itself may be an array or an object like
        // { "0": "id1", "1": "id2" } - treat all string values as IDs.
        if (Array.isArray(body)) {
          return body;
        }

        const values = Object.values(body);
        if (values.length && values.every((v) => typeof v === 'string')) {
          return values;
        }

        return [];
      };

      const rawIds = extractIds(rawBody);

      const validIds = rawIds
        .map((value) => (value && value._id ? value._id : value))
        .map((value) => (value != null ? String(value).trim() : ''))
        .filter((value) => !!value && mongoose.Types.ObjectId.isValid(value));

      if (!validIds.length) {
        return this.error(res, ERROR_MESSAGES.NO_VALID_SALE_IDS_FOR_DELETE, 400);
      }

      const SaleModel = this.model || Sale;
      const deletedSales = await Promise.all(
        validIds.map((id) => salesService.getSaleById(id, { SaleModel }))
      );
      const result = await salesService.deleteSales(validIds, {
        SaleModel,
        requireRecycleBackup: true,
      });

      // Mirror PHP sales.php::delete behaviour, which calls
      // SalesModel::deleteSaleCollectionData and forwards its
      // status + data into response('success', 'Sales deleted successfully', $data, 200)
      // or response('error', 'Sales Not deleted', $data, 404).
      if (!result || typeof result !== 'object') {
        return this.error(res, ERROR_MESSAGES.SALES_NOT_DELETED, 500);
      }

      if (result.status === true) {
        await Promise.all(
          validIds.map((id, index) =>
            writeSaleAudit(req, 'delete', deletedSales[index]?.sales_id || id, 'Sale deleted', {
              sales_id: deletedSales[index]?.sales_id || '',
              total: deletedSales[index]?.sales_total || deletedSales[index]?.total || 0,
            })
          )
        );
        return this.success(res, result.data, SUCCESS_MESSAGES.SALES_DELETED, 200);
      }

      return this.error(res, ERROR_MESSAGES.SALES_NOT_DELETED, 404, result.data);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Legacy endpoint: GET /sales/getLatestSales
   * Returns the latest 6 sales for the current branch.
   */
  async getLatestSales(req, res) {
    try {
      // PHP controller uses sales write access for this endpoint
      // (Sales::getLatestSales) and returns
      //   response('success', 'Recent Sales Retrived', $data, 200)
      // or
      //   response('error', 'Recent Sales Not Retrived ', $data, 404).
      if (!this.checkPermission('sales', 'write', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      // Ensure BaseModel context (license, branch) is initialised
      await this.ensureContext(req);

      const SaleModel = this.model || Sale;

      // Resolve branch similar to PHP: use current branch / branch_id
      const branchId = resolveBranchId(req.user, req.session) || BaseModel.currentBranch;

      const latestSales = await salesService.getLatestSales(
        {
          branchId,
          licenseId: BaseModel.license,
          // type=hold: the sale screen's Parked tab - holds only, more rows.
          holdOnly: req.query?.type === 'hold',
        },
        { SaleModel }
      );

      // PHP model encodes the array as JSON string or returns 0
      const latestSaleJson = latestSales.length > 0 ? JSON.stringify(latestSales) : 0;

      return res.status(200).json({
        type: 'success',
        message: SUCCESS_MESSAGES.RECENT_SALES_RETRIEVED,
        data: latestSaleJson,
      });
    } catch (error) {
      console.error('Error in getLatestSales:', error);
      return res.status(500).json({
        type: 'error',
        message: ERROR_MESSAGES.RECENT_SALES_NOT_RETRIEVED,
        data: null,
      });
    }
  }

  async historyFilterOptions(req, res) {
    try {
      if (!this.checkPermission('sales', 'read', req.user))
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      const branchId = req.query.branch || resolveBranchId(req.user, req.session);
      await this.readServingPeriods(req, branchId); // validates branch access and tenant ownership
      const licenseId =
        req.tenantContext?.licenseId ||
        req.user?.license ||
        req.user?.license_id ||
        req.user?.licenseId;
      const pipeline = require('../helpers/sales-history-options')({
        branchId,
        licenseId,
        field: req.query.field,
        query: req.query.query || '',
      });
      const options = await currentConnection(mongoose.connection)
        .db.collection('sales')
        .aggregate(pipeline, { maxTimeMS: 5000 })
        .toArray();
      return this.success(res, options, 'Filter options loaded');
    } catch (error) {
      return this.error(res, error.message, error.statusCode || 500);
    }
  }

  async servingPeriodOptions(req, res) {
    try {
      if (
        !this.checkPermission('report', 'read', req.user) &&
        !this.checkPermission('sales', 'read', req.user)
      )
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      const branchId = req.query.branch || resolveBranchId(req.user, req.session);
      const data = await this.readServingPeriods(req, branchId);
      return this.success(res, data, 'Serving periods loaded');
    } catch (error) {
      return this.error(res, error.message, error.statusCode || 500);
    }
  }

  async readServingPeriods(req, branchId) {
    const fail = (message, statusCode = 400) => {
      throw Object.assign(new Error(message), { statusCode });
    };
    if (!mongoose.Types.ObjectId.isValid(String(branchId || '')))
      fail('Choose one branch to filter by serving period.');
    const licenseId =
      req.tenantContext?.licenseId ||
      req.user?.license ||
      req.user?.license_id ||
      req.user?.licenseId;
    const allowed = req.user?.branch_access;
    if (
      Array.isArray(allowed) &&
      allowed.length &&
      !allowed.some((b) => String(b.branch_id || b) === String(branchId))
    )
      fail('You do not have access to this branch.', 403);
    const branch = await salesService.getBranchById(branchId);
    if (!branch || !licenseId || String(branch.license) !== String(licenseId))
      fail('Branch not found.', 404);
    const restaurant_enabled = [true, 'true', 'enable', 1, '1'].includes(branch.table_options);
    const serving_periods = restaurant_enabled
      ? await salesService.getReportServingPeriods({ branchId, licenseId })
      : [];
    return {
      restaurant_enabled,
      serving_periods,
      timezone: branch.time_zone || process.env.DEFAULT_TIMEZONE || 'UTC',
    };
  }

  async reportServingMatch(req, branchIds) {
    if (!req.query.serving_period) return [];
    if (branchIds.length !== 1)
      throw Object.assign(new Error('Choose one branch to filter by serving period.'), {
        statusCode: 400,
      });
    const options = await this.readServingPeriods(req, branchIds[0]);
    if (!options.restaurant_enabled)
      throw Object.assign(new Error('Restaurant is not enabled for this branch.'), {
        statusCode: 400,
      });
    return require('../helpers/restaurant-history-filter').restaurantHistoryFilter(
      { serving_period: req.query.serving_period },
      options.serving_periods,
      options.timezone
    );
  }



  async cashierDaySummary(req, res) {
    const previousDayCloseFlag = req.cashierDayClose;
    req.cashierDayClose = true;
    try {
      return await this.dailySalesReports(req, res);
    } finally {
      if (previousDayCloseFlag === undefined) delete req.cashierDayClose;
      else req.cashierDayClose = previousDayCloseFlag;
    }
  }

  async cashierDayClose(req, res) {
    try {
      if (!(this.checkPermission('sales', 'read', req.user) || this.checkPermission('sales', 'write', req.user))) return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      await this.ensureContext(req);
      const body = req.body || {};
      const date = String(body.date || '');
      const counted = Number(body.counted_cash);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(counted) || counted < 0) return this.error(res, 'Enter a valid date and counted cash amount.', 400);
      const branchId = this.model?.branchId || req.user?.branch_id || body.branch;
      const licenseId = this.model?.licenseId || req.user?.license || req.user?.license_id;
      if (!branchId || !licenseId || !mongoose.Types.ObjectId.isValid(String(branchId))) return this.error(res, 'A valid active branch is required.', 400);
      const branchObjectId = new mongoose.Types.ObjectId(String(branchId));

      // Recalculate on the server at confirmation time. Never trust the
      // expected amount sent by the browser: sales, refunds or cash payouts
      // may have changed while the cashier was counting the drawer.
      let summaryResponse = null;
      const summaryReq = Object.create(req);
      Object.defineProperty(summaryReq, 'query', {
        value: { branch: String(branchId), starting_date: date, ending_date: date, type: 'VIEW' },
        enumerable: true,
        configurable: true,
      });
      summaryReq.cashierDayClose = true;
      const captureResponse = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(payload) { summaryResponse = payload; return this; },
      };
      await this.dailySalesReports(summaryReq, captureResponse);
      const expected = Number(summaryResponse && summaryResponse.data && summaryResponse.data.cash_expected);
      if (!summaryResponse || summaryResponse.type !== 'success' || !Number.isFinite(expected)) {
        return this.error(res, summaryResponse && summaryResponse.message || 'Could not calculate expected cash for this day.', captureResponse.statusCode || 500);
      }
      const difference = roundToTwo(counted - expected);
      const db = await BaseModel.getDb();
      const cashierId = String(req.user?._id || req.user?.id || req.user?.username || 'cashier');
      const record = { license: licenseId, branch_id: branchObjectId, date, cashier_id: cashierId,
        cashier_name: String(req.user?.name || req.user?.username || 'Cashier'), expected_cash: roundToTwo(expected),
        counted_cash: roundToTwo(counted), difference, closed_at: new Date(), created_by: cashierId };
      await db.collection('cashier_day_closures').insertOne(record);
      return this.success(res, { date, expected_cash: record.expected_cash, counted_cash: record.counted_cash, difference }, difference === 0 ? 'Day closed. Cash is exact.' : 'Day closed. Cash difference recorded.', 200);
    } catch (error) {
      if (error && error.code === 11000) return this.error(res, 'This cashier has already closed this day.', 409);
      console.error('Error in cashierDayClose:', error);
      return this.error(res, 'Could not save the day closure.', 500, error);
    }
  }

  async dailySalesReports(req, res) {
    try {
      // ---- Access check (null-safe) ----
      const hasReportAccess = req.cashierDayClose
        ? (this.checkPermission('sales', 'read', req.user) || this.checkPermission('sales', 'write', req.user))
        : this.checkPermission('report', 'read', req.user);

      if (!hasReportAccess) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      // ---- Read & sanitize inputs ----
      const { branch, type } = req.query;

      // Normalize type to allowlist
      const allowedTypes = ['VIEW', 'CSV', 'PDF'];
      let normalizedType = type ? type.toUpperCase().trim() : 'VIEW';
      if (!allowedTypes.includes(normalizedType)) {
        normalizedType = 'VIEW';
      }

      // ---- Verify branch exists ----
      const branchDoc = await salesService.getBranchById(branch);
      if (!branchDoc) {
        return this.error(res, ERROR_MESSAGES.BRANCH_NOT_FOUND, 404);
      }

      const restaurantEnabled = [true, 'true', 'enable', 1, '1'].includes(branchDoc.table_options);
      if (
        !restaurantEnabled &&
        (req.query.serving_period || req.query.start_time || req.query.end_time)
      )
        return this.error(res, 'Serving-period filters require Restaurant to be enabled.', 400);
      const servingPeriods = restaurantEnabled
        ? await salesService.getReportServingPeriods({
            branchId: branch,
            licenseId: BaseModel.license || req.user.license || req.user.license_id,
          })
        : [];
      const period = require('../helpers/daily-report-period').dailyReportPeriod(
        req.query,
        branchDoc.time_zone || process.env.DEFAULT_TIMEZONE || 'UTC',
        servingPeriods || []
      );
      const start = period.start,
        end = period.end;
      const filteredDateRange = await sessionFilterUtil.applySessionFilter(req, {
        start_date: start,
        end_date: end,
      });

      const SaleModel = this.model || Sale;
      const branchObjectId = new mongoose.Types.ObjectId(branch);

      // Use the same posted-sale rule as the dashboard and report exports.
      const match = {
        $and: [
          reportableSales(),
          period.match('date', filteredDateRange.start_date),
          { branch_id: branchObjectId },
          // F6 Versement sales are recognized only once the full balance is settled.
          { $or: [{ versement_checkout: { $exists: false } }, { versement_settled: true }] },
        ],
      };

      // Separate filters without sale_process restriction to catch ALL cancelled items
      const cancellationMatch = {
        $and: [period.match('date', filteredDateRange.start_date), { branch_id: branchObjectId }],
      };

      const { productAgg, paymentAgg, salesPayments, taxAgg, cancellationAgg } =
        await salesService.getDailySalesReportAggregates(
          { match, cancellationMatch },
          { SaleModel, timeZone: branchDoc.time_zone || process.env.DEFAULT_TIMEZONE || 'UTC' }
        );
      const adjustmentLicenseValue = BaseModel.license || req.user?.license || req.user?.license_id;
      const adjustmentLicenseValues = adjustmentLicenseValue ? [adjustmentLicenseValue, String(adjustmentLicenseValue)] : [];
      const adjustmentBranchValues = [branchObjectId, String(branchObjectId)];
      // sale_edit_adjustments is an operational ledger. Older records can have
      // created_at stored as an ISO string (or use date/updated_at), which a
      // Mongo Date-range predicate silently excludes. Read only this branch's
      // ledger rows, then normalize the event timestamp in JS so signed sales
      // and COGS deltas are never lost merely because the BSON date type differs.
      const editAdjustmentLedgerRows = await (await BaseModel.getDb()).collection('sale_edit_adjustments').find({
        branch_id: { $in: adjustmentBranchValues },
        ...(adjustmentLicenseValues.length ? { license: { $in: adjustmentLicenseValues } } : {}),
      }).toArray();
      const adjustmentPeriodStart = new Date(filteredDateRange.start_date).getTime();
      const adjustmentPeriodEnd = new Date(filteredDateRange.end_date).getTime();
      const editAdjustmentRows = editAdjustmentLedgerRows.filter(row => {
        const rawEventDate = row.created_at ?? row.date ?? row.updated_at;
        const eventTime = rawEventDate instanceof Date
          ? rawEventDate.getTime()
          : new Date(rawEventDate).getTime();
        return Number.isFinite(eventTime) &&
          eventTime >= adjustmentPeriodStart && eventTime < adjustmentPeriodEnd;
      });
      // Recover cash adjustments from the sale's durable receipt snapshot when
      // an older/partially migrated edit did not create its companion ledger row.
      // Prefer the ledger when present, but reconcile it with last_edit_adjustment
      // so a cash refund printed on the receipt cannot disappear from the close.
      // Resolve each edited ticket's original sale date and original tender.
      // This lets same-day edits be absorbed into the normal sales/cash totals,
      // while edits to older tickets appear as a signed modification difference.
      const ledgerSaleObjectIds = Array.from(new Set(editAdjustmentLedgerRows
        .map(row => String(row.sale_id || ''))
        .filter(id => mongoose.Types.ObjectId.isValid(id))))
        .map(id => new mongoose.Types.ObjectId(id));
      const salesWithEditMetadata = await (await BaseModel.getDb()).collection('sales').find({
        branch_id: { $in: adjustmentBranchValues },
        ...(adjustmentLicenseValues.length ? { license: { $in: adjustmentLicenseValues } } : {}),
        $or: [
          { last_edit_adjustment: { $exists: true, $ne: null } },
          ...(ledgerSaleObjectIds.length ? [{ _id: { $in: ledgerSaleObjectIds } }] : []),
        ],
      }).project({
        _id: 1, sales_id: 1, date: 1, created_date: 1, payment_mode: 1, payment_method: 1,
        payment_status: 1, payment_pending: 1, paid_amount: 1,
        sale_original_snapshot: 1, last_edit_adjustment: 1, edit_adjustment_history: 1,
      }).toArray();
      const adjustmentEventTime = value => {
        if (!value) return NaN;
        const time = value instanceof Date ? value.getTime() : new Date(value).getTime();
        return Number.isFinite(time) ? time : NaN;
      };
      const saleEditMetadata = new Map();
      for (const sale of salesWithEditMetadata) {
        const saleId = String(sale._id || '');
        const latestHistory = Array.isArray(sale.edit_adjustment_history) && sale.edit_adjustment_history.length
          ? sale.edit_adjustment_history[sale.edit_adjustment_history.length - 1] : null;
        const originalDate = sale.sale_original_snapshot?.date || sale.sale_original_snapshot?.created_date ||
          latestHistory?.sale_date || sale.last_edit_adjustment?.sale_date || sale.last_edit_adjustment?.original_sale_date ||
          sale.date || sale.created_date || null;
        const originalSnapshot = sale.sale_original_snapshot && typeof sale.sale_original_snapshot === 'object'
          ? { ...sale.sale_original_snapshot } : {};
        const legacyPaymentRepartition = sale.last_edit_adjustment || {};
        const legacyNewPaymentDetails = legacyPaymentRepartition.new_payment_details;
        const legacyPaymentRepartitionOnly = legacyNewPaymentDetails && typeof legacyNewPaymentDetails === 'object' &&
          !Array.isArray(legacyNewPaymentDetails) &&
          Math.abs((Number(legacyPaymentRepartition.new_total) || 0) - (Number(legacyPaymentRepartition.old_total) || 0)) < 0.01;
        if (legacyPaymentRepartitionOnly) {
          originalSnapshot.multi_payment = legacyNewPaymentDetails;
          originalSnapshot.payment_mode = Object.keys(legacyNewPaymentDetails).join(',') || sale.payment_mode || originalSnapshot.payment_mode;
          originalSnapshot.payment_status = sale.payment_status ?? originalSnapshot.payment_status;
          originalSnapshot.payment_pending = sale.payment_pending ?? originalSnapshot.payment_pending;
          originalSnapshot.paid_amount = sale.paid_amount ?? originalSnapshot.paid_amount;
        }
        // Compatibility normalization is read-only: legacy tickets are interpreted with the 2670 rules.
        // Older installations may have the original tender/status only on the
        // legacy last_edit_adjustment mirror. Read it as a compatibility source
        // without rewriting or mutating the historical sale document.
        const legacyEdit = sale.last_edit_adjustment || {};
        const originalTender = originalSnapshot.payment_mode || legacyEdit.original_payment_mode || sale.payment_mode || sale.payment_method || '';
        const originalPaymentStatus = originalSnapshot.payment_status || legacyEdit.original_payment_status || sale.payment_status || '';
        const originalPaymentPending = originalSnapshot.payment_pending ?? legacyEdit.original_payment_pending ?? sale.payment_pending ?? null;
        const originalPaidAmount = originalSnapshot.paid_amount ?? legacyEdit.original_paid_amount ?? sale.paid_amount ?? null;
        const lastEditDate = sale.last_edit_adjustment?.date || latestHistory?.created_at || latestHistory?.date || null;
        saleEditMetadata.set(saleId, {
          sale_date: originalDate,
          last_edit_date: lastEditDate,
          original_snapshot: originalSnapshot,
          original_payment_mode: originalTender,
          original_payment_status: originalPaymentStatus,
          original_payment_pending: originalPaymentPending,
          original_paid_amount: originalPaidAmount,
        });

        // Enrich every edit-ledger event for this ticket, not just the latest
        // receipt snapshot. Older edits on the same ticket need the same-day
        // classification too.
        for (const row of editAdjustmentRows) {
          if (String(row.sale_id || '') !== saleId) continue;
          row.sale_date = row.sale_date || originalDate;
          row.original_payment_mode = row.original_payment_mode || originalTender;
          row.original_payment_status = row.original_payment_status || originalPaymentStatus;
          row.original_payment_pending = row.original_payment_pending ?? originalPaymentPending;
          row.original_paid_amount = row.original_paid_amount ?? originalPaidAmount;
        }

        // Sales sync is the cross-installation authority. Rehydrate every
        // dated edit event from the synced sale history when the local
        // operational ledger row has not arrived on this till yet.
        for (const history of Array.isArray(sale.edit_adjustment_history) ? sale.edit_adjustment_history : []) {
          const historyDate = history.created_at ?? history.date;
          const historyTime = adjustmentEventTime(historyDate);
          if (!Number.isFinite(historyTime) || historyTime < adjustmentPeriodStart || historyTime >= adjustmentPeriodEnd) continue;
          const existingEvent = editAdjustmentRows.find(row =>
            String(row.sale_id || '') === saleId &&
            Math.abs(adjustmentEventTime(row.created_at ?? row.date ?? row.updated_at) - historyTime) < 1000
          );
          if (existingEvent) {
            existingEvent.payment_breakdown = existingEvent.payment_breakdown || history.payment_breakdown || history.payments || {};
            existingEvent.credit_amount = existingEvent.credit_amount ?? history.credit_amount ?? 0;
            existingEvent.is_payment_repartition_only = existingEvent.is_payment_repartition_only === true || history.is_payment_repartition_only === true;
            existingEvent.receivable_adjustment = existingEvent.receivable_adjustment ?? history.receivable_adjustment ?? 0;
            existingEvent.sale_date = existingEvent.sale_date || history.sale_date || originalDate;
            continue;
          }
          editAdjustmentRows.push({
            sale_id: saleId,
            sales_id: sale.sales_id || '',
            amount: Number(history.signed_amount ?? history.amount) || 0,
            signed_amount: Number(history.signed_amount ?? history.amount) || 0,
            old_total: history.old_total,
            new_total: history.new_total,
            payment_mode: history.payment_mode || history.method || 'Credit',
            payment_amount: Number(history.payment_amount) || 0,
            payment_breakdown: history.payment_breakdown || history.payments || {},
            credit_amount: Number(history.credit_amount) || 0,
            event_type: history.event_type || history.direction || 'balance_adjustment',
            is_refund: history.is_refund === true,
            is_same_day_edit: history.is_same_day_edit === true,
            is_payment_repartition_only: history.is_payment_repartition_only === true,
            receivable_adjustment: Number(history.receivable_adjustment) || 0,
            tender_deltas_signed: history.tender_deltas_signed === true,
            created_at: historyDate,
            sale_date: history.sale_date || originalDate,
            original_payment_mode: originalTender,
            original_payment_status: originalPaymentStatus,
            original_payment_pending: originalPaymentPending,
            original_paid_amount: originalPaidAmount,
            _synced_history_fallback: true,
          });
        }

        const edit = sale.last_edit_adjustment;
        if (!edit) continue;
        const eventTime = adjustmentEventTime(edit.date);
        if (!Number.isFinite(eventTime) || eventTime < adjustmentPeriodStart || eventTime >= adjustmentPeriodEnd) continue;
        const existingLedgerRow = editAdjustmentRows.find(row =>
          String(row.sale_id || '') === saleId &&
          Math.abs(adjustmentEventTime(row.created_at ?? row.date ?? row.updated_at) - eventTime) < 1000
        );
        const repartitionOnly = !!(edit.new_payment_details && typeof edit.new_payment_details === 'object' &&
          !Array.isArray(edit.new_payment_details) &&
          Math.abs((Number(edit.new_total) || 0) - (Number(edit.old_total) || 0)) < 0.01);
        const method = String(edit.method || existingLedgerRow?.payment_mode || 'Credit');
        const direction = String(edit.direction || existingLedgerRow?.event_type || '').toLowerCase();
        const storedPayment = Number(edit.payment_amount);
        const paymentMagnitude = Math.abs(Number.isFinite(storedPayment) && Math.abs(storedPayment) >= 0.01
          ? storedPayment : Number(edit.amount ?? edit.signed_amount) || 0);
        // Direction on the receipt is authoritative: refunds must never become
        // positive cash collections even if an older ledger mirror has a bad sign.
        const signedPayment = direction === 'refund' ? -paymentMagnitude
          : direction === 'collection' ? paymentMagnitude
            : Number.isFinite(storedPayment) ? storedPayment : 0;
        if (existingLedgerRow) {
          existingLedgerRow.payment_mode = method;
          existingLedgerRow.payment_amount = signedPayment;
          existingLedgerRow.payment_breakdown = existingLedgerRow.payment_breakdown || edit.payments || {};
          existingLedgerRow.tender_deltas_signed = existingLedgerRow.tender_deltas_signed === true || edit.tender_deltas_signed === true;
          existingLedgerRow.credit_amount = existingLedgerRow.credit_amount ?? edit.credit_amount ?? 0;
          existingLedgerRow.is_payment_repartition_only = repartitionOnly;
          existingLedgerRow.is_refund = direction === 'refund' || signedPayment < -0.01;
          if (!existingLedgerRow.created_at) existingLedgerRow.created_at = edit.date;
          existingLedgerRow.sale_date = existingLedgerRow.sale_date || originalDate;
          existingLedgerRow.original_payment_mode = existingLedgerRow.original_payment_mode || originalTender;
        } else {
          editAdjustmentRows.push({
            sale_id: saleId,
            sales_id: sale.sales_id || '',
            amount: Number(edit.signed_amount ?? edit.amount) || 0,
            payment_mode: method,
            payment_amount: signedPayment,
            payment_breakdown: edit.payments || {},
            tender_deltas_signed: edit.tender_deltas_signed === true,
            credit_amount: Number(edit.credit_amount) || 0,
            is_payment_repartition_only: repartitionOnly,
            is_refund: direction === 'refund' || signedPayment < -0.01,
            event_type: direction || 'balance_adjustment',
            created_at: edit.date,
            sale_date: originalDate,
            original_payment_mode: originalTender,
            original_payment_status: originalPaymentStatus,
            original_payment_pending: originalPaymentPending,
            original_paid_amount: originalPaidAmount,
            _receipt_adjustment_fallback: true,
          });
        }
      }
      const editPriceDelta = row => {
        const oldTotal = parseAuditNumber(row.old_total);
        const newTotal = parseAuditNumber(row.new_total);
        if (Number.isFinite(oldTotal) && Number.isFinite(newTotal)) {
          return roundToTwo(newTotal - oldTotal);
        }
        const rawAmount = row.signed_amount ?? row.amount;
        let amount = parseAuditNumber(rawAmount);
        if (!Number.isFinite(amount)) return NaN;
        const direction = String(row.direction || row.event_type || '').toLowerCase();
        if (direction === 'refund') amount = -Math.abs(amount);
        else if (direction === 'collection') amount = Math.abs(amount);
        return roundToTwo(amount);
      };
      const adjustmentTimeZone = branchDoc.time_zone || branchDoc.timezone || process.env.DEFAULT_TIMEZONE || 'Africa/Algiers';
      const sameCalendarDate = (left, right) => {
        const leftTime = adjustmentEventTime(left);
        const rightTime = adjustmentEventTime(right);
        return Number.isFinite(leftTime) && Number.isFinite(rightTime) &&
          formatDateForTimezone(new Date(leftTime), adjustmentTimeZone) ===
            formatDateForTimezone(new Date(rightTime), adjustmentTimeZone);
      };
      // Only a sale with a known calendar date strictly earlier than the
      // edit event can contribute to "Différences de modifications".
      // Missing/invalid sale dates must never be misclassified as old tickets.
      const calendarDayKey = value => {
        const timestamp = adjustmentEventTime(value);
        return Number.isFinite(timestamp)
          ? formatDateForTimezone(new Date(timestamp), adjustmentTimeZone)
          : '';
      };
      const isEarlierSaleEditRow = row => {
        // The service persists this classification using the branch timezone.
        // Honor it so a later timezone/date fallback cannot turn a same-day
        // replacement into a modification-day adjustment.
        if (row.is_same_day_edit === true) return false;
        const saleDay = calendarDayKey(
          row.sale_date ?? row.original_sale_date ?? row.original_date ?? row.date_of_sale
        );
        const editDay = calendarDayKey(row.created_at ?? row.date ?? row.updated_at);
        return Boolean(saleDay && editDay && saleDay < editDay);
      };
      // Same-day edits replace the original contribution. Only edits made to
      // tickets from a strictly earlier calendar day affect the adjustment.
      const editAdjustmentTotal = roundToTwo(editAdjustmentRows.reduce((sum, row) => {
        if (row.is_same_day_edit === true || !isEarlierSaleEditRow(row)) return sum;
        const amount = editPriceDelta(row);
        return sum + (Number.isFinite(amount) ? amount : 0);
      }, 0));
      const productDetails = productAgg.map((item) => {
        const subtotal = item.subtotal ?? 0;
        const totalAmount = item.totalAmount ?? 0;
        const totalQty = item.totalQty ?? 0;
        const totalCompanyPrice = item.totalCompanyPrice ?? 0;
        const taxRate = item._id?.tax_rate ?? 0;
        return {
          product_name: item._id?.name || item._id?.item_name || 'Unknown',
          product_sku: item._id?.sku || '',
          product_qty: totalQty,
          product_total: roundToTwo(totalAmount),
          product_subtotal: roundToTwo(subtotal),
          product_profit: roundToTwo(subtotal - totalCompanyPrice),
          product_cost: roundToTwo(totalCompanyPrice),
          product_discount: roundToTwo(item.totalDiscount ?? 0),
          product_tax: roundToTwo(item.totalTax ?? 0),
          unresolved_cost_lines: Number(item.unresolvedCost_lines ?? item.unresolvedCostLines ?? 0),
          estimated_cost_lines: Number(item.estimatedCostLines || 0),
          product_avg: roundToTwo(totalQty ? subtotal / totalQty : 0),
          tax_type: 'inclusive',
          tax_rate: taxRate,
        };
      });

      // salesPayments restores immutable original snapshots for later-day edits.
      // Use saved historical line costs, falling back only to the ticket's own
      // historical COGS total for legacy records without complete line snapshots.
      // Current Catalogue prices and return records are never used to recalculate COGS.
      const historicalCostSummary = accountingEngine.summarizeHistoricalSaleCosts(salesPayments);
      const unresolvedCostLines = historicalCostSummary.unresolvedLines;
      const estimatedCostLines = historicalCostSummary.estimatedSales;
      const salesWithoutItemLines = historicalCostSummary.salesWithoutItemLines;
      let costDataComplete = historicalCostSummary.complete;
      const costOfGoodsBase = historicalCostSummary.amount;
      // Return the best arithmetic total whenever every sold line has a
      // usable cost. Missing edit/return adjustments lower confidence but do
      // not erase the known base amount; the audit labels it as estimated.
      // Always expose the sum of known line costs. Unknown lines are
      // counted separately and keep cost_data_complete=false; this is a
      // partial estimate, never silently presented as a verified total.
      let costOfGoodsTotal = roundToTwo(costOfGoodsBase);
      let grossProfitTotal = roundToTwo(
        productDetails.reduce((sum, item) => sum + Number(item.product_profit || 0), 0)
      );

      // An edit to an older ticket must never replay its original payment
      // events on the edit date. Reconstruct its original payment record only
      // on the original sale day; on later days the signed tender deltas below
      // are the sole cash/electronic movements for that ticket.
      const paymentSummarySales = salesPayments.flatMap(saleDoc => {
        if (saleDoc.versement_checkout) return [];
        const storedMetadata = saleEditMetadata.get(String(saleDoc._id || ''));
        const snapshotOnSale = saleDoc.sale_original_snapshot && typeof saleDoc.sale_original_snapshot === 'object'
          ? saleDoc.sale_original_snapshot : {};
        // salesPayments already carries the immutable snapshot and edit marker.
        // Use them as a fallback if the side lookup did not return this sale
        // (for example, a legacy branch/license representation mismatch).
        const metadata = storedMetadata || (saleDoc.last_edit_adjustment || Object.keys(snapshotOnSale).length
          ? {
              sale_date: snapshotOnSale.date || snapshotOnSale.created_date ||
                saleDoc.last_edit_adjustment?.sale_date || saleDoc.last_edit_adjustment?.original_sale_date ||
                saleDoc.date || saleDoc.created_date,
              last_edit_date: saleDoc.last_edit_adjustment?.date || null,
              original_snapshot: {
                ...snapshotOnSale,
                multi_payment: snapshotOnSale.multi_payment ?? snapshotOnSale.payment_details ??
                  saleDoc.last_edit_adjustment?.old_payment_details ?? saleDoc.last_edit_adjustment?.original_payment_details,
                items: snapshotOnSale.items ?? saleDoc.last_edit_adjustment?.old_items,
              },
              original_payment_mode: snapshotOnSale.payment_mode || saleDoc.last_edit_adjustment?.original_payment_mode || saleDoc.payment_mode,
              original_payment_status: snapshotOnSale.payment_status || saleDoc.last_edit_adjustment?.original_payment_status || saleDoc.payment_status,
              original_payment_pending: snapshotOnSale.payment_pending ?? saleDoc.last_edit_adjustment?.original_payment_pending ?? saleDoc.payment_pending,
              original_paid_amount: snapshotOnSale.paid_amount ?? saleDoc.last_edit_adjustment?.original_paid_amount ?? saleDoc.paid_amount,
            }
          : null);
        if (!metadata) return [saleDoc];
        const originalTime = adjustmentEventTime(metadata.sale_date);
        const reportStart = new Date(filteredDateRange.start_date).getTime();
        const reportEnd = new Date(filteredDateRange.end_date).getTime();
        // The original payment belongs only to its original date. Do this
        // exclusion before relying on last_edit_adjustment metadata: a missing
        // or stale edit timestamp must never replay an old full tender today.
        if (Number.isFinite(originalTime) && originalTime < reportStart) return [];
        if (Number.isFinite(originalTime) && originalTime >= reportEnd) return [];
        const originalDay = calendarDayKey(metadata.sale_date);
        const lastEditDay = calendarDayKey(metadata.last_edit_date);
        // On the original sale day, use the immutable baseline only when the
        // edit was made on a strictly later calendar day. Same-day edits use
        // the current replacement sale exactly once.
        if (!originalDay || !lastEditDay || lastEditDay <= originalDay) return [saleDoc];
        const snapshot = metadata.original_snapshot || {};
        return [{
          ...saleDoc,
          ...snapshot,
          _id: saleDoc._id,
          date: metadata.sale_date,
          created_date: snapshot.created_date || metadata.sale_date,
          payments: Array.isArray(snapshot.payments) ? snapshot.payments : [],
          multi_payment: snapshot.multi_payment ?? snapshot.payment_details ?? snapshot.payment_breakdown,
          payment_details: snapshot.payment_details ?? snapshot.multi_payment ?? snapshot.payment_breakdown,
          payment_mode: snapshot.payment_mode || metadata.original_payment_mode,
          payment_status: snapshot.payment_status || metadata.original_payment_status,
          payment_pending: snapshot.payment_pending ?? metadata.original_payment_pending,
          paid_amount: snapshot.paid_amount ?? metadata.original_paid_amount,
        }];
      });
      const paymentEventSummary = accountingEngine.aggregateSalePaymentEvents(
        // F6 deposits and final settlements are classified from sale_versements only.
        paymentSummarySales,
        filteredDateRange.start_date, filteredDateRange.end_date
      );
      const editAdjustmentTenderRows = editAdjustmentRows.filter(row => isEarlierSaleEditRow(row) && row.is_payment_repartition_only !== true).flatMap(row => {
        const source = row.payment_breakdown || row.payments;
        const entries = source && typeof source === 'object' && !Array.isArray(source)
          ? Object.entries(source)
          : (Math.abs(Number(row.payment_amount) || 0) >= 0.01
            ? [[row.payment_mode || row.original_payment_mode || 'Cash', Math.abs(Number(row.payment_amount) || 0)]]
            : []);
        const priceDelta = editPriceDelta(row);
        const sign = Number.isFinite(priceDelta) && priceDelta < -0.009 ? -1 : 1;
        const hasSignedTenderDeltas = row.tender_deltas_signed === true || Boolean(source && typeof source === 'object' &&
          !Array.isArray(source) && Object.values(source).some(value => auditNumber(value) < -0.009));
        return entries.flatMap(([method, rawAmount]) => {
          const tender = accountingEngine.normalizeTenderName(method);
          const signedTenderAmount = auditNumber(rawAmount);
          const amount = Math.abs(signedTenderAmount);
          if (amount <= 0.009 || tender === 'Crédit' || tender === 'Credit') return [];
          return [{
            payment_mode: tender,
            sale_payment: roundToTwo(hasSignedTenderDeltas ? signedTenderAmount : sign * amount),
            date: row.created_at ?? row.date ?? row.updated_at,
            is_edit_adjustment: true,
            sale_id: row.sale_id,
            sales_id: row.sales_id || '',
          }];
        });
      });
      const paymentDetails = [...paymentEventSummary.details, ...editAdjustmentTenderRows];
      const editAdjustmentTenderComplete = editAdjustmentRows.every(row => {
        const source = row.payment_breakdown || row.payments;
        if (source && typeof source === 'object' && !Array.isArray(source)) {
          return Object.keys(source).every(method =>
            ['CASH', 'TPE', 'BARIDIMOB', 'CREDIT', 'CRÉDIT', 'AUTRE', 'LIVRAISON_ZR', 'LIVRAISON / COD'].includes(
              accountingEngine.normalizeTenderName(method).toUpperCase()
            )
          );
        }
        const mode = accountingEngine.normalizeTenderName(
          Math.abs(Number(row.payment_amount) || 0) >= 0.01
            ? row.payment_mode
            : (row.original_payment_mode || row.payment_mode)
        );
        return Math.abs(Number(row.amount) || 0) < 0.01 ||
          ['CASH', 'TPE', 'BaridiMob', 'Crédit', 'Autre', 'LIVRAISON_ZR', 'Livraison / COD'].includes(mode);
      });
      const paymentDataComplete = paymentEventSummary.complete && editAdjustmentTenderComplete;

      // Payment aggregation, dine/table and tax aggregations are provided
      // via salesService.getDailySalesReportAggregates above.

      const taxDetails = taxAgg.map((taxDoc) => {
        const taxRate = taxDoc._id?.tax_rate ?? 0;
        const taxName = taxDoc._id?.tax_name || `Tax${taxRate}%`;
        const taxType = taxDoc._id?.tax_type || 'inclusive';
        return {
          tax_name: taxName,
          tax_rate: taxRate,
          tax_type: taxType,
          total_tax: roundToTwo(taxDoc.tax_amount ?? 0),
        };
      });

      // Build dine_details
      const dineMap = new Map();
      salesPayments.forEach((saleDoc) => {
        const dineType = saleDoc.dine_type || null;
        if (dineType) {
          const existing = dineMap.get(dineType) || { count: 0, pax: 0, amount: 0 };
          existing.count += 1;
          existing.pax += Number(saleDoc.person_count) || 0;
          existing.amount += Number(saleDoc.sales_total || saleDoc.total) || 0;
          dineMap.set(dineType, existing);
        }
      });

      const dineDetails = Array.from(dineMap.entries()).map(([type, data]) => ({
        dine_type: type,
        dine_count: data.count,
        dine_pax: data.pax,
        dine_amount: roundToTwo(data.amount),
      }));

      // Build table_summary
      const tableMap = new Map();
      salesPayments.forEach((saleDoc) => {
        const tableNumber = saleDoc.table_number || '';
        if (tableNumber) {
          const existing = tableMap.get(tableNumber) || {
            table_id: '',
            table_number: tableNumber,
            name: tableNumber,
            total_amount: 0,
            total_qty: 0,
            table_pax: 0,
            payment_modes: new Set(),
            tax_amount: 0,
            amount_without_tax: 0,
            round_off_total: 0,
            payment_modes_with_amounts: [],
          };

          const saleTotal = Number(saleDoc.sales_total || saleDoc.total) || 0;
          existing.total_amount += saleTotal;
          existing.table_pax += Number(saleDoc.person_count) || 0;

          // Calculate quantities and tax
          if (Array.isArray(saleDoc.items)) {
            saleDoc.items.forEach((item) => {
              const qty = Number(item.quantity || item.item_quantity) || 0;
              const unitPrice = Number(item.unit_price || item.item_price) || 0;
              const taxAmount = Number(item.tax_amount) || 0;

              existing.total_qty += qty;
              existing.tax_amount += taxAmount;
              existing.amount_without_tax += qty * unitPrice;
            });
          }

          // Track payment modes
          if (saleDoc.multi_payment && typeof saleDoc.multi_payment === 'object') {
            for (const method of Object.keys(saleDoc.multi_payment)) {
              existing.payment_modes.add(method);
            }
          } else if (Array.isArray(saleDoc.payments) && saleDoc.payments.length) {
            saleDoc.payments.forEach((payment) => {
              const method = payment?.method || 'other';
              const displayMode =
                method === 'cash'
                  ? 'Cash'
                  : method === 'card'
                    ? 'Card'
                    : method === 'bank_transfer'
                      ? 'Bank Transfer'
                      : method === 'credit'
                        ? 'Credit'
                        : 'Other';
              existing.payment_modes.add(displayMode);
            });
          } else if (saleDoc.payment_mode) {
            existing.payment_modes.add(saleDoc.payment_mode);
          }

          tableMap.set(tableNumber, existing);
        }
      });

      const tableSummary = Array.from(tableMap.entries()).map(([tableNum, data]) => ({
        table_id: data.table_id,
        table_number: data.table_number,
        name: data.name,
        total_amount: roundToTwo(data.total_amount),
        total_qty: data.total_qty,
        table_pax: data.table_pax,
        payment_modes: Array.from(data.payment_modes),
        tax_amount: roundToTwo(data.tax_amount),
        amount_without_tax: roundToTwo(data.amount_without_tax),
        round_off_total: 0,
        payment_modes_with_amounts: Array.from(data.payment_modes).map(
          (mode) => `${mode} ₹ ${roundToTwo(data.total_amount).toFixed(2)}`
        ),
      }));

      // Build extra_discount
      let totalExtraDiscount = 0;
      let totalSaleExtraDiscount = 0;
      const discountByType = new Map();

      salesPayments.forEach((saleDoc) => {
        const extraDiscount = Number(saleDoc.extra_discount) || 0;
        const saleExtraDiscount = Number(saleDoc.sale_extra_discount) || 0;
        const discountType = saleDoc.extra_discount_type || 'price';

        if (extraDiscount > 0 || saleExtraDiscount > 0) {
          totalExtraDiscount += extraDiscount;
          totalSaleExtraDiscount += saleExtraDiscount;

          const existing = discountByType.get(discountType) || {
            type: discountType,
            extra_discount_total: 0,
            sale_extra_discount_total: 0,
            count_sales: 0,
          };

          existing.extra_discount_total += extraDiscount;
          existing.sale_extra_discount_total += saleExtraDiscount;
          existing.count_sales += 1;

          discountByType.set(discountType, existing);
        }
      });

      const extraDiscountByType = Array.from(discountByType.values()).map((data) => ({
        type: data.type,
        extra_discount_total: roundToTwo(data.extra_discount_total),
        sale_extra_discount_total: roundToTwo(data.sale_extra_discount_total),
        count_sales: data.count_sales,
      }));

      // The original ticket snapshot is the revenue baseline. Returns/refunds
      // and negative ticket edits are tracked separately and never reduce sales.
      // Ventes nettes is always Ventes brutes - Remises.
      const itemDiscountTotal = roundToTwo(productDetails.reduce((sum, item) => sum + auditNumber(item.product_discount), 0));
      // Sale service selects the current ticket for same-day replacements and
      // the immutable original snapshot for later-day modifications. Edit
      // deltas must never be added to Ventes brutes or Ventes nettes.
      const baseSalesNetTotal = roundToTwo(salesPayments.reduce((sum, saleDoc) => {
        const retainedTotal = saleDoc.sales_total ?? saleDoc.total ?? saleDoc.sale_original_total;
        const rawInvoiceBase = retainedTotal !== null && retainedTotal !== undefined && retainedTotal !== ''
          ? auditNumber(retainedTotal)
          : auditNumber(saleDoc.items_return_total ?? saleDoc.return_total);
        // Carrier fees are stored for the ZR bordereau and never enter sales.
        return sum + rawInvoiceBase;
      }, 0));
      const discountTotal = roundToTwo(itemDiscountTotal + totalSaleExtraDiscount);
      const grossSalesTotal = roundToTwo(baseSalesNetTotal + discountTotal);
      let salesNetTotal = roundToTwo(grossSalesTotal - discountTotal);
      grossProfitTotal = Number.isFinite(Number(salesNetTotal)) && Number.isFinite(Number(costOfGoodsTotal))
        ? roundToTwo(salesNetTotal - costOfGoodsTotal) : null;

      const timeZone = branchDoc.time_zone || process.env.DEFAULT_TIMEZONE || 'UTC';

      const branchDetails = {
        date: formatDateForTimezone(new Date(), timeZone),
        from_date: formatDateForTimezone(start, timeZone),
        to_date: formatDateForTimezone(new Date(end.getTime() - 1), timeZone),
        branch_name: branchDoc.branch_name,
        branch_address: branchDoc.store_address || '',
        branch_phone: branchDoc.store_telephone || '',
        branch_email: branchDoc.store_email || '',
        sales_type: normalizedType,
        period_label: period.label,
        restaurant_enabled: restaurantEnabled,
        serving_periods: servingPeriods || [],
      };

      // Debt collections are cash flow received during this report period.
      // Keep them separate from sales revenue so the original sale is never counted twice.
      const db = await BaseModel.getDb();
      const reportStart = new Date(filteredDateRange.start_date);
      const reportEnd = new Date(filteredDateRange.end_date);
      // These tenant filters are also used by the return-history query below.
      // Define them before the first query so the report never hits a TDZ ReferenceError.
      const licenseValue = BaseModel.license || req.user?.license || req.user?.license_id;
      const licenseValues = licenseValue ? [licenseValue, String(licenseValue)] : [];
      const branchValues = [branchObjectId, String(branchObjectId)];
      const returnSalesRows = await db.collection('sales').find({
        branch_id: branchObjectId, license: { $in: licenseValues },
        items_return: { $exists: true, $ne: [] },
      }).project({ _id: 1, sales_id: 1, sale_id: 1, items: 1, sale_original_snapshot: 1, items_return: 1 }).toArray();
      // Returns change sales/refund totals only. They never reduce or
      // recalculate merchandise cost: COGS remains the amount counted from
      // the sold quantities at the Catalogue Buying Price.
      const returnSummary = accountingEngine.summarizeSaleReturns(
        returnSalesRows, reportStart, reportEnd
      );
      const returnAdjustmentTotal = returnSummary.amount;
      let salesDataComplete = salesPayments.every(sale => {
        const total = sale.sales_total ?? sale.total;
        const snapshot = sale.sale_original_snapshot && typeof sale.sale_original_snapshot === 'object'
          ? sale.sale_original_snapshot : {};
        const original = snapshot.sales_total ?? snapshot.total ?? sale.sale_original_total;
        const revenueBase = original !== null && original !== undefined && original !== '' ? original : total;
        return revenueBase !== null && revenueBase !== undefined && revenueBase !== '' &&
          Number.isFinite(parseAuditNumber(revenueBase)) && parseAuditNumber(revenueBase) >= 0;
      });
      // Returns and negative edits remain separate movements. Neither may
      // reduce Ventes nettes; that value is derived only from gross less discounts.
      // COGS is independently calculated from current Catalogue company_price × qty.
      if (!costDataComplete) costOfGoodsTotal = null;
      // F6 is recognized as one complete sale on its final settlement day.
      // Earlier deposits remain in the versement ledger for customer balances,
      // but they must never create sales/cash turnover on their collection date.
      // On settlement day, attribute the whole sale total to the original and
      // final tender methods, while capping the recognized amount at the invoice
      // total so an overpayment can never inflate sales revenue.
      const versementEvents = await db.collection('sale_versements').find({
        // Fetch rows by either event date, but aggregateVersementPaymentEvents
        // recognizes them only when the full balance is settled and posts both
        // the initial tender and final tender to that settlement day.
        branch_id: { $in: branchValues },
        // Include cancelled ledgers too: their deposits were real cash events,
        // even though the cancelled order is not recognized as a sale.
        $or: [
          { initial_collected_at: { $gte: reportStart, $lt: reportEnd } },
          { initial_collected_at: { $exists: false }, created_at: { $gte: reportStart, $lt: reportEnd } },
          { 'settlement.settled_at': { $gte: reportStart, $lt: reportEnd } },
          { 'settlement.settled_at': { $exists: false }, settled_at: { $gte: reportStart, $lt: reportEnd } },
          { status: 'settling', settlement_started_at: { $gte: reportStart, $lt: reportEnd } },
        ],
      }).toArray();
      const versementSummary = accountingEngine.aggregateVersementPaymentEvents(
        versementEvents, reportStart, reportEnd
      );
      const versementDataComplete = versementSummary.complete;
      const versementPaymentDetails = versementSummary.details;
      const versementPaymentTotal = versementSummary.total;
      const versementCashTotal = versementSummary.cashTotal;
      const versementCollectionDetails = versementSummary.cashDetails;
      const refundRows = await db.collection('sales').aggregate([
        { $match: { branch_id: { $in: branchValues }, license: { $in: licenseValues } } },
        { $unwind: '$return_refund_transactions' },
        { $addFields: {
          reportRefundDate: { $convert: { input: { $ifNull: ['$return_refund_transactions.created_at', '$return_refund_transactions.return_date'] }, to: 'date', onError: null, onNull: null } },
          reportSaleDate: { $convert: { input: { $ifNull: ['$date', { $ifNull: ['$created_date', { $ifNull: ['$createdAt', '$created_at'] }] }] }, to: 'date', onError: null, onNull: null } },
          reportRefundAmount: { $convert: { input: '$return_refund_transactions.amount', to: 'double', onError: null, onNull: null } },
          reportRefundMethod: { $toLower: { $ifNull: ['$return_refund_transactions.refund_method', ''] } },
        } },
        { $addFields: {
          reportRefundDay: { $dateToString: { format: '%Y-%m-%d', date: '$reportRefundDate', timezone: branchDoc.time_zone || process.env.DEFAULT_TIMEZONE || 'UTC' } },
          reportSaleDay: { $cond: [{ $ne: ['$reportSaleDate', null] }, { $dateToString: { format: '%Y-%m-%d', date: '$reportSaleDate', timezone: branchDoc.time_zone || process.env.DEFAULT_TIMEZONE || 'UTC' } }, null] },
        } },
        { $match: { $expr: { $and: [
          { $gte: ['$reportRefundDate', new Date(filteredDateRange.start_date)] },
          { $lt: ['$reportRefundDate', new Date(filteredDateRange.end_date)] },
        ] } } },
        { $group: {
          _id: '$reportRefundMethod',
          amount: { $sum: { $ifNull: ['$reportRefundAmount', 0] } },
          cash_outflow_amount: { $sum: { $cond: [{ $or: [{ $eq: ['$reportSaleDay', null] }, { $lt: ['$reportSaleDay', '$reportRefundDay'] }] }, { $ifNull: ['$reportRefundAmount', 0] }, 0] } },
          invalidSaleDateCount: { $sum: { $cond: [{ $eq: ['$reportSaleDay', null] }, 1, 0] } },
          invalidAmountCount: { $sum: { $cond: [{ $or: [{ $eq: ['$reportRefundAmount', null] }, { $lt: ['$reportRefundAmount', 0] }] }, 1, 0] } },
        } },
      ]).toArray();
      const refundDataComplete = refundRows.every(row => Number(row.invalidAmountCount || 0) === 0 && Number(row.invalidSaleDateCount || 0) === 0 && accountingEngine.classifyRefundTender(row._id) !== 'UNKNOWN');
      // A return credited back to the customer's account reduces receivables;
      // it is not a physical cash/electronic refund and must not block drawer math.
      const creditReturnAdjustmentTotal = roundToTwo(refundRows.reduce((sum, row) =>
        sum + (accountingEngine.classifyRefundTender(row._id) === 'CREDIT' ? auditNumber(row.amount) : 0), 0));
      const refundLabels = { cash: 'CASH', tpe: 'TPE', card: 'TPE', bank_transfer: 'BaridiMob', baridimob: 'BaridiMob', '': 'Remboursement non classé' };
      refundRows.forEach((row) => {
        const amount = roundToTwo(row.amount || 0);
        if (amount > 0) {
          // Refunds are outflows, not fresh receipts. Keep them in the same
          // payment breakdown as a negative movement; the old call referenced
          // an undefined helper and threw a 500 whenever this day had a refund.
          paymentDetails.push({
            payment_mode: refundLabels[String(row._id || 'cash').toLowerCase()] || accountingEngine.normalizeTenderName(row._id || 'cash'),
            sale_payment: -amount,
            is_refund: true,
          });
        }
      });

      const debtPaymentRows = await db.collection('credit_payments').aggregate([
        { $match: {
          license: { $in: licenseValues },
          branch_id: { $in: branchValues },
        } },
        { $addFields: {
          reportCreditDate: { $convert: { input: { $ifNull: ['$received_at', { $ifNull: ['$created_at', '$date'] }] }, to: 'date', onError: null, onNull: null } },
          reportCreditAmount: { $convert: { input: '$amount', to: 'double', onError: null, onNull: null } },
          reportCreditMethod: { $ifNull: ['$method', '$payment_mode'] },
        } },
        { $match: { $expr: { $and: [
          { $gte: ['$reportCreditDate', new Date(filteredDateRange.start_date)] },
          { $lt: ['$reportCreditDate', new Date(filteredDateRange.end_date)] },
        ] } } },
        { $group: { _id: '$reportCreditMethod', amount: { $sum: { $ifNull: ['$reportCreditAmount', 0] } }, count: { $sum: 1 }, invalidAmountCount: { $sum: { $cond: [{ $or: [{ $eq: ['$reportCreditAmount', null] }, { $lt: ['$reportCreditAmount', 0] }] }, 1, 0] } } } },
        { $sort: { _id: 1 } },
      ]).toArray();
      const debtPaymentDetails = debtPaymentRows.map((row) => ({
        payment_mode: accountingEngine.normalizeTenderName(row._id || 'other'),
        amount: roundToTwo(row.amount || 0),
        count: Number(row.count) || 0,
      }));
      const debtPaymentTotal = roundToTwo(debtPaymentDetails.reduce((sum, row) => sum + row.amount, 0));
      const knownCashBookTenders = ['CASH', 'TPE', 'BaridiMob', 'Autre', 'Crédit'];
      const debtPaymentDataComplete = debtPaymentRows.every(row => !!row._id && Number(row.invalidAmountCount || 0) === 0 && knownCashBookTenders.includes(accountingEngine.normalizeTenderName(row._id)));

      // Debt created by bills in this report period. This is receivable,
      // not money collected, so it is separate from payment_details.
      const [ledgerRows, laterCreditPayments, laterEdits, allVersements, f6AndReturnSales] = await Promise.all([
        db.collection('transaction').find({ license: { $in: licenseValues }, branch_id: { $in: branchValues } }).toArray(),
        db.collection('credit_payments').find({
          license: { $in: licenseValues }, branch_id: { $in: branchValues },
          $or: [
            { received_at: { $gte: reportEnd } },
            { received_at: { $exists: false }, created_at: { $gte: reportEnd } },
            { received_at: { $exists: false }, created_at: { $exists: false }, date: { $gte: reportEnd } },
          ],
        }).project({ amount: 1, received_at: 1, created_at: 1, date: 1, allocations: 1 }).toArray(),
        // Reuse the already tenant-scoped full edit ledger. A Mongo date
        // predicate on created_at drops legacy ISO-string timestamps, which
        // would leave historical receivables unreconstructed after an F2 edit.
        Promise.resolve(editAdjustmentLedgerRows.map(row => ({
          ...row,
          created_at: row.created_at ?? row.date ?? row.updated_at,
        }))),
        db.collection('sale_versements').find({ branch_id: { $in: branchValues } }).toArray(),
        db.collection('sales').find({
          license: { $in: licenseValues }, branch_id: { $in: branchValues },
          $or: [{ versement_checkout: { $exists: true } }, { items_return: { $exists: true, $ne: [] } }],
        }).project({
          _id: 1, sales_id: 1, sale_id: 1, date: 1, created_date: 1, versement_checkout: 1,
          payment_pending: 1, sales_total: 1, total: 1, items_return: 1,
        }).toArray(),
      ]);
      const linkedSaleDates = {};
      // Debt ledger rows often predate the newer created_date field. Resolve
      // their original sale dates from the sale itself instead of marking the
      // entire historical receivables balance unavailable.
      const ledgerSaleKeys = [...new Set(ledgerRows
        .filter(row => !row.created_date && row.sale_id != null)
        .map(row => String(row.sale_id))
        .filter(Boolean))];
      if (ledgerSaleKeys.length) {
        const ledgerObjectIds = ledgerSaleKeys
          .filter(value => mongoose.Types.ObjectId.isValid(value))
          .map(value => new mongoose.Types.ObjectId(value));
        const ledgerSales = await db.collection('sales').find({
          license: { $in: licenseValues },
          branch_id: { $in: branchValues },
          $or: [
            { sales_id: { $in: ledgerSaleKeys } },
            { sale_id: { $in: ledgerSaleKeys } },
            ...(ledgerObjectIds.length ? [{ _id: { $in: ledgerObjectIds } }] : []),
          ],
        }).project({ _id: 1, sales_id: 1, sale_id: 1, date: 1, created_date: 1 }).toArray();
        for (const sale of ledgerSales) {
          const saleDate = sale.date || sale.created_date;
          if (!saleDate) continue;
          linkedSaleDates[String(sale._id)] = saleDate;
          if (sale.sales_id != null) linkedSaleDates[String(sale.sales_id)] = saleDate;
          if (sale.sale_id != null) linkedSaleDates[String(sale.sale_id)] = saleDate;
        }
      }
      const saleByObjectId = new Map();
      const saleByKey = new Map();
      for (const sale of f6AndReturnSales) {
        const saleDate = sale.date || sale.created_date;
        const key = String(sale.sales_id || sale.sale_id || sale._id || '');
        if (key && saleDate) linkedSaleDates[key] = saleDate;
        linkedSaleDates[String(sale._id)] = saleDate;
        saleByObjectId.set(String(sale._id), sale);
        if (key) saleByKey.set(key, sale);
      }
      const versementKeys = new Set(allVersements.map(v => String(v.sale_key || v.sale_id || '')));
      const linkedVersements = allVersements.map(v => {
        const linked = saleByObjectId.get(String(v.sale_object_id || '')) || saleByKey.get(String(v.sale_key || '')) || {};
        return { ...v, sale_date: linked.date || linked.created_date || null };
      });
      const orphanVersements = f6AndReturnSales.filter(sale =>
        sale.versement_checkout && !versementKeys.has(String(sale.sales_id || sale.sale_id || sale._id || ''))
      );
      const selectedF6AndReturnSales = f6AndReturnSales.filter(sale => {
        const date = sale.date || sale.created_date;
        const time = date ? new Date(date).getTime() : NaN;
        return Number.isFinite(time) && time >= reportStart.getTime() && time < reportEnd.getTime();
      });
      const futureReturnEvents = selectedF6AndReturnSales.flatMap(sale =>
        (Array.isArray(sale.items_return) ? sale.items_return : [])
          .filter(block => {
            const date = block?.returnArray?.returnDate || block?.return_date;
            return !date || !Number.isFinite(new Date(date).getTime()) || new Date(date) >= reportEnd;
          })
          .map(() => ({ sale_id: sale.sales_id || sale.sale_id || sale._id }))
      );
      const returnLedgerEvents = f6AndReturnSales.flatMap(sale =>
        (Array.isArray(sale.items_return) ? sale.items_return : []).map(block => {
          const record = block?.returnArray || block || {};
          return {
            sale_id: sale.sales_id || sale.sale_id || sale._id,
            date: record.returnDate || record.return_date || block?.return_date || null,
            amount: record.itemsTotalAmount ?? record.amount ?? block?.amount ?? null,
          };
        })
      );
      const outstandingResult = accountingEngine.reconstructOutstandingAsOf({
        transactions: ledgerRows,
        creditPayments: laterCreditPayments.map(row => ({ ...row, received_at: row.received_at || row.created_at || row.date })),
        editAdjustments: laterEdits,
        returns: returnLedgerEvents,
        versements: linkedVersements,
        orphanVersements,
        saleDates: linkedSaleDates,
        end: reportEnd,
        saleDateStart: reportStart,
        saleDateEnd: reportEnd,
      });
      // Credit-only outstanding balance: F6 deposits are reported separately.
      const creditOutstandingResult = accountingEngine.reconstructOutstandingAsOf({
        transactions: ledgerRows,
        creditPayments: laterCreditPayments.map(row => ({ ...row, received_at: row.received_at || row.created_at || row.date })),
        editAdjustments: laterEdits,
        returns: returnLedgerEvents,
        versements: linkedVersements,
        orphanVersements,
        saleDates: linkedSaleDates,
        end: reportEnd,
        saleDateStart: reportStart,
        saleDateEnd: reportEnd,
        includeVersements: false,
      });
      const outstandingAmount = creditOutstandingResult.amount;
      const returnHistoryComplete = selectedF6AndReturnSales.every(sale =>
        (Array.isArray(sale.items_return) ? sale.items_return : []).every(block => {
          const date = block?.returnArray?.returnDate || block?.return_date;
          const amount = block?.returnArray?.itemsTotalAmount ?? block?.amount;
          return !!date && Number.isFinite(new Date(date).getTime()) && amount !== null && amount !== undefined && amount !== '';
        })
      );
      const outstandingDataComplete = creditOutstandingResult.complete && futureReturnEvents.length === 0 && returnHistoryComplete;
      // Return-ledger completeness affects outstanding-credit reconstruction only.
      // It must never invalidate historical COGS or Ventes brutes − Remises.

      // The cash book stores money-in as type=credit and money-out as
      // type=debit. Only money-out is an operating expense. Normalize legacy
      // date strings and older created_date records before applying the day.
      const expenseRows = await db.collection('expenses').aggregate([
        { $match: {
          license: { $in: licenseValues },
          branch_id: { $in: branchValues },
          is_deleted: { $ne: true },
        } },
        {
          $addFields: {
            reportExpenseDate: {
              $convert: {
                input: { $ifNull: ['$date', { $ifNull: ['$created_date', '$updated_date'] }] },
                to: 'date', onError: null, onNull: null,
              },
            },
            reportExpenseAmount: {
              $convert: { input: '$amount', to: 'double', onError: 0, onNull: 0 },
            },
            reportExpenseType: { $toLower: { $ifNull: ['$type', 'debit'] } },
          },
        },
        {
          $match: {
            $expr: {
              $and: [
                { $gte: ['$reportExpenseDate', reportStart] },
                { $lt: ['$reportExpenseDate', reportEnd] },
                { $not: [{ $in: ['$reportExpenseType', ['credit', 'income', 'money in']] }] },
              ],
            },
          },
        },
        { $group: { _id: null, total: { $sum: '$reportExpenseAmount' }, count: { $sum: 1 } } },
      ]).toArray();
      const expensesTotal = roundToTwo(expenseRows.length ? expenseRows[0].total || 0 : 0);
      const expensesCount = expenseRows.length ? Number(expenseRows[0].count) || 0 : 0;
      const expenseTenderDocs = await db.collection('expenses').find({
        license: { $in: licenseValues }, branch_id: { $in: branchValues }, is_deleted: { $ne: true },
      }).project({ amount: 1, type: 1, date: 1, created_date: 1, updated_date: 1, payment_source: 1, payment_mode: 1, payment_method: 1, method: 1 }).toArray();
      const expenseDocsInDay = expenseTenderDocs.filter(row => {
        const date = new Date(row.date || row.created_date || row.updated_date);
        const type = String(row.type || 'debit').toLowerCase();
        return Number.isFinite(date.getTime()) && date >= reportStart && date < reportEnd &&
          !['credit','income','money in'].includes(type);
      });
      const cashTenderDefaults = require('../helpers/daily-cash-tender');
      const expenseTenderUnknown = expenseDocsInDay.some(row =>
        row.payment_source !== 'personal' &&
        auditNumber(row.amount) > 0 &&
        !knownCashBookTenders.includes(accountingEngine.normalizeTenderName(cashTenderDefaults.expenseTender(row)))
      );
      const cashExpenses = roundToTwo(expenseDocsInDay.reduce((sum, row) => {
        const method = cashTenderDefaults.expenseTender(row);
        return sum + (row.payment_source !== 'personal' && accountingEngine.isCashTender(method) ? auditNumber(row.amount) : 0);
      }, 0));
      // Completeness is a property of records that belong to this report day.
      // Undated legacy expenses cannot be assigned to an arbitrary day and must
      // not suppress profit for every later day; dated in-day expenses still
      // require a valid amount and tender classification.
      const expenseDataComplete = expenseDocsInDay.every(row =>
        row.amount !== null && row.amount !== undefined && row.amount !== '' && Number.isFinite(parseAuditNumber(row.amount)) && parseAuditNumber(row.amount) >= 0
      );

      const branchCount = await db.collection('branches').countDocuments({ license: { $in: licenseValues } });
      const hrBranchScope = branchCount === 1 ? {} : { branch_id: { $in: branchValues } };
      const legacyHrRows = branchCount > 1
        ? await db.collection('hr_transactions').find({
            license: { $in: licenseValues }, branch_id: { $exists: false },
            cancelled_at: { $exists: false }, is_cancelled: { $ne: true },
          }).project({ date: 1, amount: 1 }).toArray()
        : [];
      const unassignedHrInDay = legacyHrRows.filter(row => {
        const date = row.date ? new Date(row.date) : null;
        return date && Number.isFinite(date.getTime()) && date >= reportStart && date < reportEnd && auditNumber(row.amount) > 0;
      });
      const payrollBranchComplete = branchCount === 1 || (branchCount > 1 && unassignedHrInDay.length === 0);

      // HR salary payments are scoped to the selected branch on multi-branch licenses.
      const salaryPaymentRows = await db.collection('hr_transactions').aggregate([
        {
          $match: {
            license: { $in: licenseValues }, ...hrBranchScope,
            type: 'salary_payment',
            cancelled_at: { $exists: false },
            is_cancelled: { $ne: true },
          },
        },
        {
          $addFields: {
            reportSalaryDate: {
              $convert: { input: '$date', to: 'date', onError: null, onNull: null },
            },
            reportSalaryAmount: {
              $convert: { input: '$amount', to: 'double', onError: null, onNull: null },
            },
          },
        },
        {
          $match: {
            $expr: {
              $and: [
                { $gte: ['$reportSalaryDate', reportStart] },
                { $lt: ['$reportSalaryDate', reportEnd] },
              ],
            },
          },
        },
        {
          $group: {
            _id: { worker_name: '$worker_name', method: { $ifNull: ['$method', ''] }, notes: { $ifNull: ['$notes', ''] } },
            amount: { $sum: { $ifNull: ['$reportSalaryAmount', 0] } },
            count: { $sum: 1 },
            invalidAmountCount: { $sum: { $cond: [{ $or: [{ $eq: ['$reportSalaryAmount', null] }, { $lt: ['$reportSalaryAmount', 0] }] }, 1, 0] } },
          },
        },
        { $sort: { '_id.worker_name': 1 } },
      ]).toArray();
      const salaryPaymentDetails = salaryPaymentRows.map((row) => ({
        worker_name: String(row._id?.worker_name || 'Employé'),
        method: cashTenderDefaults.payrollTender(row._id?.method),
        notes: String(row._id?.notes || ''),
        amount: roundToTwo(row.amount || 0),
        count: Number(row.count) || 0,
        invalid_amount_count: Number(row.invalidAmountCount) || 0,
      }));
      const salaryPaymentsTotal = roundToTwo(
        salaryPaymentDetails.reduce((sum, row) => sum + row.amount, 0)
      );
      const salaryAdvanceRows = await db.collection('hr_transactions').aggregate([
        { $match: { license: { $in: licenseValues }, ...hrBranchScope, type: 'advance', cancelled_at: { $exists: false }, is_cancelled: { $ne: true } } },
        { $addFields: {
          reportAdvanceDate: { $convert: { input: '$date', to: 'date', onError: null, onNull: null } },
          reportAdvanceAmount: { $convert: { input: '$amount', to: 'double', onError: null, onNull: null } },
        } },
        { $match: { $expr: { $and: [
          { $gte: ['$reportAdvanceDate', reportStart] },
          { $lt: ['$reportAdvanceDate', reportEnd] },
        ] } } },
        { $group: {
          _id: { worker_name: '$worker_name', method: { $ifNull: ['$method', ''] }, notes: { $ifNull: ['$notes', ''] } },
          amount: { $sum: { $ifNull: ['$reportAdvanceAmount', 0] } }, count: { $sum: 1 },
          invalidAmountCount: { $sum: { $cond: [{ $or: [{ $eq: ['$reportAdvanceAmount', null] }, { $lt: ['$reportAdvanceAmount', 0] }] }, 1, 0] } },
        } },
        { $sort: { '_id.worker_name': 1 } },
      ]).toArray();
      const salaryAdvanceDetails = salaryAdvanceRows.map((row) => ({
        worker_name: String(row._id?.worker_name || 'Employé'),
        method: cashTenderDefaults.payrollTender(row._id?.method),
        notes: String(row._id?.notes || ''),
        amount: roundToTwo(row.amount || 0),
        count: Number(row.count) || 0,
        invalid_amount_count: Number(row.invalidAmountCount) || 0,
      }));
      const salaryAdvancesTotal = roundToTwo(salaryAdvanceDetails.reduce((sum, row) => sum + row.amount, 0));

      const salaryPrimeRows = await db.collection('hr_transactions').aggregate([
        { $match: {
          license: { $in: licenseValues }, ...hrBranchScope,
          type: { $in: ['prime_weekly', 'prime_monthly'] },
          cancelled_at: { $exists: false },
          is_cancelled: { $ne: true },
        } },
        { $addFields: {
          reportPrimeDate: { $convert: { input: '$date', to: 'date', onError: null, onNull: null } },
          reportPrimeAmount: { $convert: { input: '$amount', to: 'double', onError: null, onNull: null } },
        } },
        { $match: { $expr: { $and: [
          { $gte: ['$reportPrimeDate', reportStart] },
          { $lt: ['$reportPrimeDate', reportEnd] },
        ] } } },
        { $group: {
          _id: { worker_name: '$worker_name', type: '$type', method: { $ifNull: ['$method', ''] }, notes: { $ifNull: ['$notes', ''] } },
          amount: { $sum: { $ifNull: ['$reportPrimeAmount', 0] } }, count: { $sum: 1 },
          invalidAmountCount: { $sum: { $cond: [{ $or: [{ $eq: ['$reportPrimeAmount', null] }, { $lt: ['$reportPrimeAmount', 0] }] }, 1, 0] } },
        } },
        { $sort: { '_id.worker_name': 1, '_id.type': 1 } },
      ]).toArray();
      const salaryPrimeDetails = salaryPrimeRows.map((row) => ({
        worker_name: String(row._id?.worker_name || 'Employé'),
        type: String(row._id?.type || 'prime_weekly'),
        method: cashTenderDefaults.payrollTender(row._id?.method),
        notes: String(row._id?.notes || ''),
        amount: roundToTwo(row.amount || 0),
        count: Number(row.count) || 0,
        invalid_amount_count: Number(row.invalidAmountCount) || 0,
      }));
      const salaryPrimesTotal = roundToTwo(salaryPrimeDetails.reduce((sum, row) => sum + row.amount, 0));
      const payrollAmountDataComplete = [...salaryPaymentRows, ...salaryAdvanceRows, ...salaryPrimeRows].every(row => Number(row.invalidAmountCount || 0) === 0);
      const payrollComplete = payrollBranchComplete && payrollAmountDataComplete;
      const dailyAccounting = accountingEngine.calculateDailyClose({
        salesTotal: Number.isFinite(Number(salesNetTotal)) ? salesNetTotal : null,
        costOfGoodsTotal,
        costDataComplete,
        expensesTotal,
        expensesComplete: expenseDataComplete,
        salaryPaymentsTotal,
        salaryAdvancesTotal,
        salaryPrimesTotal,
        payrollComplete,
        cashDataComplete: false,
      });
      grossProfitTotal = dailyAccounting.grossProfitTotal;
      const netProfitTotal = dailyAccounting.netProfitTotal;

      const salesCount = salesPayments.length;
      const isCashTender = accountingEngine.isCashTender;

      // A ZR COD payout becomes physical cash only after the parcel is marked ENCAISSE.
      const deliveryPayoutRows = await db.collection('zr_delivery_payouts').aggregate([
        { $match: {
          license: BaseModel.license || req.user.license || req.user.license_id,
          branch_id: branchObjectId,
          paid_at: { $gte: new Date(filteredDateRange.start_date), $lt: new Date(filteredDateRange.end_date) },
        } },
        { $group: { _id: null, amount: { $sum: '$amount' } } },
      ]).toArray();
      const deliveryPayoutCash = roundToTwo(deliveryPayoutRows.length ? deliveryPayoutRows[0].amount || 0 : 0);
      // Sale-price edits are not return-refund transactions. Keep true returns
      // in their own refund totals and account for sale edits separately below.
      const refundCashUnknown = refundRows.some(row =>
        auditNumber(row.amount) > 0 && accountingEngine.classifyRefundTender(row._id) === 'UNKNOWN'
      );
      const completeRefundData = refundDataComplete;
      const cashRefunds = roundToTwo(
        refundRows.reduce((sum, row) => sum + (accountingEngine.isCashTender(row._id) ? auditNumber(row.cash_outflow_amount) : 0), 0)
      );
      const debtCashCollections = roundToTwo(debtPaymentDetails.reduce((sum, row) => sum + (accountingEngine.isCashTender(row.payment_mode) ? auditNumber(row.amount) : 0), 0));
      const isDeliveryCodTender = method => /livraison|(?:^|[\s/])cod(?:$|[\s/])|zr\s*express/i.test(String(method || '').trim());
      const deliveryCodSalesTotal = roundToTwo(salesPayments.filter(saleDoc =>
        isDeliveryCodTender(saleDoc.payment_mode || saleDoc.payment_method) || String(saleDoc.delivery_provider || '').toUpperCase() === 'ZR_EXPRESS'
      ).reduce((sum, saleDoc) => {
        const rawCodSale = saleDoc.sale_original_total !== null && saleDoc.sale_original_total !== undefined && saleDoc.sale_original_total !== ''
          ? auditNumber(saleDoc.sale_original_total)
          : auditNumber(saleDoc.sales_total ?? saleDoc.total);
        return sum + rawCodSale;
      }, 0));
      const cashSalesGross = roundToTwo(paymentDetails.filter(row => !row.is_refund && !row.is_edit_adjustment && !isDeliveryCodTender(row.payment_mode)).reduce((sum, row) => {
        const method = String(row.payment_mode || '').trim();
        return sum + (accountingEngine.isCashTender(method) ? auditNumber(row.sale_payment) : 0);
      }, 0));
      // A payment-only repartition rewrites the original-day snapshot. It is
      // not a cash movement on the day the cashier performed the repartition.
      const editCashMovements = editAdjustmentRows.filter(row => row.is_payment_repartition_only !== true).map(row => {
        const storedPayment = Number(row.payment_amount);
        const breakdown = row.payment_breakdown || row.payments;
        const hasBreakdown = breakdown && typeof breakdown === 'object' && !Array.isArray(breakdown);
        const cashBreakdownValues = hasBreakdown
          ? Object.entries(breakdown).filter(([method]) => accountingEngine.isCashTender(method)).map(([, amount]) => auditNumber(amount))
          : [];
        const cashAmount = cashBreakdownValues.reduce((sum, amount) => sum + amount, 0);
        const hasSignedCashDelta = cashBreakdownValues.some(amount => amount < -0.009);
        const hasExplicitPayment = Number.isFinite(storedPayment) && Math.abs(storedPayment) >= 0.01;
        const explicitCreditAmount = Math.max(0, auditNumber(row.credit_amount ?? row.edit_adjustment_credit_amount ?? 0));
        const rowTender = accountingEngine.normalizeTenderName(row.payment_mode || row.method || '');
        const hasCreditBreakdown = hasBreakdown && Object.entries(breakdown).some(([method, amount]) =>
          ['CREDIT', 'CRÉDIT'].includes(accountingEngine.normalizeTenderName(method).toUpperCase()) &&
          Math.abs(auditNumber(amount)) > 0.009
        );
        const isExplicitCreditOnly = explicitCreditAmount > 0.009 ||
          ['CREDIT', 'CRÉDIT'].includes(rowTender.toUpperCase()) ||
          (hasCreditBreakdown && Math.abs(cashAmount) <= 0.009);
        const tender = hasBreakdown
          ? (Math.abs(cashAmount) > 0.009 ? 'CASH' : hasCreditBreakdown ? 'Crédit' : accountingEngine.normalizeTenderName(row.payment_mode || row.original_payment_mode))
          : (isExplicitCreditOnly ? 'Crédit' : accountingEngine.normalizeTenderName(
              hasExplicitPayment ? row.payment_mode : (row.original_payment_mode || row.payment_mode)
            ));
        let signedAmount = 0;
        if (hasBreakdown) {
          const priceDelta = editPriceDelta(row);
          const directionSign = Number.isFinite(priceDelta) && Math.abs(priceDelta) >= 0.01
            ? Math.sign(priceDelta)
            : (row.is_refund === true || String(row.event_type || '').toLowerCase() === 'refund' ? -1 : 1);
          signedAmount = accountingEngine.signedCashModificationAmount({
            paymentAmount: storedPayment, cashBreakdownAmount: cashAmount, priceDelta,
            tenderDeltasSigned: row.tender_deltas_signed === true || hasSignedCashDelta,
            isRefund: row.is_refund === true, eventType: row.event_type,
          });
        } else if (isExplicitCreditOnly) {
          signedAmount = 0;
        } else if (hasExplicitPayment) {
          const priceDelta = editPriceDelta(row);
          const directionSign = Number.isFinite(priceDelta) && Math.abs(priceDelta) >= 0.01
            ? Math.sign(priceDelta)
            : (row.is_refund === true || String(row.event_type || '').toLowerCase() === 'refund'
              ? -1 : String(row.event_type || '').toLowerCase() === 'collection' ? 1 : Math.sign(storedPayment));
          signedAmount = accountingEngine.signedCashModificationAmount({
            paymentAmount: storedPayment, priceDelta,
            isRefund: row.is_refund === true, eventType: row.event_type,
          });
        } else {
          const originalPaidAmount = Number(row.original_paid_amount);
          const originalPending = Number(row.original_payment_pending);
          const originalWasPaid = String(row.original_payment_status || '').toLowerCase() === 'paid' ||
            (Number.isFinite(originalPaidAmount) && originalPaidAmount > 0 &&
              Number.isFinite(originalPending) && originalPending <= 0.01);
          if (tender === 'CASH' && !isExplicitCreditOnly && originalWasPaid) {
            const rawDelta = editPriceDelta(row);
            signedAmount = Number.isFinite(rawDelta) ? rawDelta : 0;
          }
        }
        const earlierSale = row.is_same_day_edit === true ? false : isEarlierSaleEditRow(row);
        const sameDay = sameCalendarDate(
          row.sale_date ?? row.original_sale_date ?? row.original_date ?? row.date_of_sale,
          row.created_at ?? row.date ?? row.updated_at
        );
        return { row, tender, amount: roundToTwo(signedAmount), sameDay, earlierSale };
      });
      const knownEditCashMovements = editCashMovements.filter(event => event.tender === 'CASH');
      const editCashDifferenceTotal = roundToTwo(
        knownEditCashMovements.filter(event => event.earlierSale).reduce((sum, event) => sum + event.amount, 0)
      );
      const sameDayEditCashTotal = roundToTwo(
        knownEditCashMovements.filter(event => event.sameDay).reduce((sum, event) => sum + event.amount, 0)
      );
      // Same-day edits are already represented by the replacement sale's
      // current payment events. Only earlier-sale adjustments are added once.
      const allEditCashTotal = editCashDifferenceTotal;
      const cashSalesTotal = cashSalesGross;
      const electronicRefunds = roundToTwo(
        refundRows.reduce((sum, row) => sum + (['TPE', 'BaridiMob'].includes(accountingEngine.normalizeTenderName(row._id)) ? auditNumber(row.amount) : 0), 0)
      );
      const totalRefundsSigned = roundToTwo(
        -refundRows.reduce((sum, row) => sum + (accountingEngine.classifyRefundTender(row._id) === 'CREDIT' ? 0 : auditNumber(row.amount)), 0)
      );
      // Returns are reported separately through cash_returns_total. Do not
      // inject them into debt_payment_details, which is reserved for actual
      // customer credit collections.
      const advanceCash = roundToTwo(salaryAdvanceDetails.reduce((sum, row) => sum + (accountingEngine.isCashTender(row.method) ? auditNumber(row.amount) : 0), 0));
      const primeCash = roundToTwo(salaryPrimeDetails.reduce((sum, row) => sum + (accountingEngine.isCashTender(row.method) ? auditNumber(row.amount) : 0), 0));
      const cashRegisterSessions = await db.collection('cashregister').find({
        license: { $in: licenseValues }, branch_id: { $in: branchValues },
      }).project({ _id: 1, register_id: 1, register_opendate: 1, register_closedate: 1, opening_float: 1, cashInOutDetail: 1 }).toArray();
      const registerCash = accountingEngine.summarizeCashRegisterSessions(cashRegisterSessions, reportStart, reportEnd);
      const cashDataComplete = paymentDataComplete && debtPaymentDataComplete && versementDataComplete && expenseDataComplete && refundDataComplete && !expenseTenderUnknown && !refundCashUnknown;
      const cashAccounting = accountingEngine.calculateDailyClose({
        salesTotal: salesNetTotal, costOfGoodsTotal, costDataComplete, expensesTotal,
        salaryPaymentsTotal, salaryAdvancesTotal, salaryPrimesTotal, cashDataComplete,
        cash: {
          // Fold the signed earlier-sale F2 delta into the cash-sales input exactly once.
          // Negative edits reduce expected cash; positive edits increase it.
          cashSales: roundToTwo(cashSalesGross + editCashDifferenceTotal), cashSaleModifications: 0,
          cashVersements: versementCashTotal, cashCreditCollections: debtCashCollections,
          cashExpenses, cashAdvances: advanceCash, cashBonuses: primeCash, cashRefunds,
        },
      });

      // ---- Build response data ----
      const responseData = {
        branch_details: branchDetails,
        product_details: productDetails,
        payment_details: paymentDetails,
        debt_payment_details: debtPaymentDetails,
        payment_data_complete: paymentDataComplete,
        debt_payment_data_complete: debtPaymentDataComplete,
        versement_data_complete: versementDataComplete,
        debt_payment_total: debtPaymentTotal,
        sales_cash_total: cashSalesTotal,
        sales_cash_gross_total: cashSalesTotal,
        sale_edit_cash_difference_total: editCashDifferenceTotal,
        delivery_cod_sales_total: deliveryCodSalesTotal,
        cash_refunds_total: completeRefundData ? cashRefunds : null,
        electronic_refunds_total: completeRefundData ? electronicRefunds : null,
        cash_returns_total: completeRefundData ? totalRefundsSigned : null,
        credit_return_adjustment_total: completeRefundData ? creditReturnAdjustmentTotal : null,
        refund_data_complete: completeRefundData,
        credit_cash_collections_total: debtCashCollections,
        versement_payment_details: versementPaymentDetails,
        versement_payment_total: versementPaymentTotal,
        versement_encaissement_total: versementPaymentTotal,
        versement_cash_collected_total: versementCashTotal,
        versement_collection_details: versementCollectionDetails,
        delivery_payout_cash_total: deliveryPayoutCash,
        versement_settlement_cash_total: versementCashTotal,
        cash_expected: cashAccounting.cashExpected,
        cash_opening_balance: registerCash.openingBalance,
        cash_other_movements_net_outflow: registerCash.otherCashOutflows,
        cash_data_complete: cashAccounting.cashDataComplete,
        cash_data_warnings: [

          ...(expenseTenderUnknown ? ['One or more expenses have no reliable payment method.'] : []),
          ...(refundCashUnknown ? ['One or more refunds have no reliable payment method.'] : []),
          ...(!completeRefundData ? ['One or more refund amounts or tender methods are invalid or missing.'] : []),
          ...(!paymentDataComplete ? ['One or more sale payment events have no reliable date, method or amount.'] : []),
          ...(!debtPaymentDataComplete ? ['One or more debt collections have no reliable payment method.'] : []),
          ...(!versementDataComplete ? ['One or more Versement payments have no reliable payment method.'] : []),
        ],
        sales_count: salesCount,
        gross_sales_total: salesDataComplete ? grossSalesTotal : null,
        sales_total: salesDataComplete ? salesNetTotal : null,
        net_sales: salesDataComplete ? salesNetTotal : null,
        sales_data_complete: salesDataComplete,
        sale_edit_adjustment_total: editAdjustmentTotal,
        return_adjustment_total: returnAdjustmentTotal,
        returned_items_count: returnSummary.itemsCount,
        return_transactions_count: returnSummary.count,
        discount_total: discountTotal,
        cost_of_goods_total: costOfGoodsTotal,
        cost_data_complete: costDataComplete,
        cost_data_estimated: estimatedCostLines > 0 || unresolvedCostLines > 0 || salesWithoutItemLines > 0,
        estimated_cost_lines: estimatedCostLines,
        unresolved_cost_lines: unresolvedCostLines,
        sales_without_item_lines: salesWithoutItemLines,
        cost_data_warnings: [
          ...(estimatedCostLines ? [`${estimatedCostLines} legacy sale(s) used their stored historical ticket cost because line-level cost snapshots were absent.`] : []),
          ...(unresolvedCostLines ? [`${unresolvedCostLines} sale line(s) have no historical cost snapshot or historical ticket-level fallback.`] : []),
          ...(salesWithoutItemLines ? [`${salesWithoutItemLines} sale(s) have neither persisted item lines nor a historical ticket-level cost.`] : []),
          
        ],
        profit_data_complete: dailyAccounting.profitDataComplete,
        gross_profit_total: grossProfitTotal,
        net_profit_total: netProfitTotal,
        expenses_total: expensesTotal,
        expenses_count: expensesCount,
        salary_payments_total: salaryPaymentsTotal,
        salary_payment_details: salaryPaymentDetails,
        salary_advances_total: salaryAdvancesTotal,
        salary_advance_details: salaryAdvanceDetails,
        salary_primes_total: salaryPrimesTotal,
        salary_prime_details: salaryPrimeDetails,
        outstanding_amount: Number.isFinite(Number(outstandingAmount)) ? roundToTwo(outstandingAmount) : null,
        outstanding_data_complete: outstandingDataComplete,
        outstanding_unresolved_records: creditOutstandingResult.unresolved + futureReturnEvents.length,
        outstanding_data_warnings: [
          ...(creditOutstandingResult.unresolved ? ['Some credit records cannot be dated or linked reliably.'] : []),
          ...(futureReturnEvents.length ? ['Later or undated returns prevent exact historical credit reconstruction.'] : []),
        ],
        dine_details: dineDetails,
        tax_details: taxDetails,
        extra_discount: {
          total_extra_discount: roundToTwo(totalExtraDiscount),
          total_sale_extra_discount: roundToTwo(totalSaleExtraDiscount),
          by_type: extraDiscountByType,
        },
        table_summary: tableSummary,
        cancellation_summary: [],
      };

      responseData.calculation_audit = {
        period: {
          date: branchDetails.from_date,
          start: filteredDateRange.start_date,
          end_exclusive: filteredDateRange.end_date,
          timezone: branchDoc.time_zone || process.env.DEFAULT_TIMEZONE || 'UTC',
          branch_id: String(branchObjectId),
        },
        calculations: [
          { key: 'gross_sales_total', label: 'Ventes brutes', formula: 'Montant retenu selon la date de modification : remplacement le même jour, instantané d’origine pour les modifications ultérieures, + remises.', result: grossSalesTotal, rows: salesCount, sources: ['sales.sale_original_snapshot', 'sales.sales_total', 'sales.total'], complete: salesDataComplete, warnings: salesDataComplete ? [] : ['Les montants bruts des ventes sont incomplets.'] },
          { key: 'discount_total', label: 'Remises accordées', formula: 'Remises de lignes + remises panier / coupon enregistrées.', result: discountTotal, sources: ['sales.items', 'sales.extra_discount', 'sales.sale_extra_discount'], complete: salesDataComplete, warnings: salesDataComplete ? [] : ['Les remises historiques sont incomplètes.'] },
          { key: 'sales_total', label: 'Ventes nettes', formula: 'Ventes brutes − remises. Les modifications d’une vente antérieure ne changent jamais ce total.', result: salesNetTotal, rows: salesCount, sources: ['sales.sale_original_snapshot', 'sales.sales_total', 'sales.items'], complete: salesDataComplete, warnings: salesDataComplete ? [] : ['Les montants des ventes ou remises sont incomplets.'] },
          { key: 'sales_count', label: 'Nombre de ventes', formula: 'Nombre de tickets de vente comptabilisés dans la période.', result: salesCount, sources: ['sales'], complete: true, warnings: [] },
          { key: 'expenses_total', label: 'Dépenses', formula: 'Somme des dépenses de type débit sur la période, hors entrées de fonds.', result: expensesTotal, components: { count: expensesCount }, sources: ['expenses.amount', 'expenses.type', 'expenses.date'], complete: expenseDataComplete, warnings: expenseDataComplete ? [] : ['Une dépense possède un montant invalide.'] },
          { key: 'salary_payments_total', label: 'Paiements salaires', formula: 'Somme des transactions RH de type salary_payment sur la période.', result: salaryPaymentsTotal, components: salaryPaymentDetails, sources: ['hr_transactions[type=salary_payment]'], complete: payrollComplete, warnings: payrollComplete ? [] : ['Des transactions RH ne sont pas rattachées à cette agence ou un montant RH est invalide.'] },
          { key: 'salary_advances_total', label: 'Acomptes employés', formula: 'Somme des transactions RH de type advance sur la période.', result: salaryAdvancesTotal, components: salaryAdvanceDetails, sources: ['hr_transactions[type=advance]'], complete: payrollComplete, warnings: payrollComplete ? [] : ['Des acomptes RH ne sont pas rattachés à cette agence ou un montant RH est invalide.'] },
          { key: 'salary_primes_total', label: 'Primes employés', formula: 'Somme des transactions RH prime_weekly et prime_monthly sur la période.', result: salaryPrimesTotal, components: salaryPrimeDetails, sources: ['hr_transactions[type=prime_weekly|prime_monthly]'], complete: payrollComplete, warnings: payrollComplete ? [] : ['Des primes RH ne sont pas rattachées à cette agence ou un montant RH est invalide.'] },
          { key: 'cost_of_goods_total', label: 'Coût des marchandises', formula: 'Somme des coûts d’achat historiques enregistrés sur les lignes vendues (company_price_total), avec fallback sur le total historique du ticket ancien. Les prix Catalogue actuels et les retours ne recalculent jamais ce coût.', result: costOfGoodsTotal, components: { historical_sale_line_cost: costOfGoodsBase, unresolved_lines: unresolvedCostLines, sales_without_item_lines: salesWithoutItemLines, legacy_ticket_cost_fallbacks: estimatedCostLines }, sources: ['sales.items.company_price_total', 'sales.total_companyprice'], complete: costDataComplete, warnings: responseData.cost_data_warnings },
          { key: 'gross_profit_total', label: 'Bénéfice brut', formula: 'Ventes − coût des marchandises.', result: grossProfitTotal, components: { sales: salesNetTotal, cost_of_goods: costOfGoodsTotal }, sources: ['sales.items.company_price_total (coût historique enregistré)', 'sales.items.item_quantity'], complete: salesDataComplete && costDataComplete, warnings: responseData.cost_data_warnings },
          { key: 'net_profit_total', label: 'Bénéfice net', formula: 'Bénéfice brut − dépenses − salaires − acomptes − primes.', result: netProfitTotal, components: { gross_profit: grossProfitTotal, expenses: expensesTotal, salaries: salaryPaymentsTotal, advances: salaryAdvancesTotal, bonuses: salaryPrimesTotal }, sources: ['expenses', 'hr_transactions'], complete: dailyAccounting.profitDataComplete, warnings: [...(!expenseDataComplete ? ['Montant d’une dépense invalide.'] : []), ...(!payrollComplete ? ['Certaines opérations RH ne sont pas rattachées à cette agence.'] : [])] },
          { key: 'cash_sales', label: 'Ventes réglées en espèces', formula: 'Somme des paiements de vente classés CASH, hors Livraison / COD.', result: cashSalesTotal, components: { sale_payments: paymentDetails.filter(row => accountingEngine.isCashTender(row.payment_mode)), same_day_sale_modifications: knownEditCashMovements.filter(event => event.sameDay) }, sources: ['sales.payments', 'sales.multi_payment', 'sale_edit_adjustments.amount'], complete: paymentDataComplete && !refundCashUnknown, warnings: paymentDataComplete ? [] : ['La répartition espèces peut être partielle.'] },
          { key: 'sale_edit_cash_difference_total', label: 'Différences de modification', formula: 'Somme signée des modifications CASH de tickets dont la date de vente est strictement antérieure à la date de modification. Les modifications du même jour ne créent aucun ajustement.', result: editCashDifferenceTotal, components: knownEditCashMovements.filter(event => event.earlierSale), sources: ['sale_edit_adjustments.amount', 'sale_edit_adjustments.payment_amount', 'sale_edit_adjustments.created_at'], complete: paymentDataComplete, warnings: paymentDataComplete ? [] : ['Une modification possède un mode ou montant de règlement non fiable.'] },
          { key: 'cash_refunds_total', label: 'Remboursements espèces', formula: 'Remboursements de retours réglés en espèces, déduits une seule fois du tiroir.', result: refundDataComplete ? cashRefunds : null, sources: ['sales.return_refund_transactions'], complete: refundDataComplete && !refundCashUnknown, warnings: refundDataComplete && !refundCashUnknown ? [] : ['Un remboursement possède un montant ou un mode de paiement non fiable.'] },
          { key: 'electronic_refunds_total', label: 'Remboursements TPE / BaridiMob', formula: 'Remboursements de retours versés par les moyens électroniques.', result: refundDataComplete ? electronicRefunds : null, sources: ['sales.return_refund_transactions'], complete: refundDataComplete && !refundCashUnknown, warnings: refundDataComplete && !refundCashUnknown ? [] : ['Un remboursement possède un montant ou un mode de paiement non fiable.'] },
          { key: 'delivery_cod_sales_total', label: 'Livraison / COD (hors caisse)', formula: 'Paiements de vente Livraison / COD ; exclus des espèces attendues.', result: deliveryCodSalesTotal, sources: ['sales.payments', 'sales.multi_payment', 'sales.payment_mode'], complete: paymentDataComplete, warnings: paymentDataComplete ? [] : ['La répartition COD peut être partielle.'] },
          { key: 'tpe_sales', label: 'Ventes réglées par TPE', formula: 'Somme des paiements de vente classés TPE.', result: roundToTwo(paymentDetails.filter(row => accountingEngine.normalizeTenderName(row.payment_mode) === 'TPE').reduce((sum, row) => sum + auditNumber(row.sale_payment), 0)), components: paymentDetails.filter(row => accountingEngine.normalizeTenderName(row.payment_mode) === 'TPE'), sources: ['sales.payments', 'sales.multi_payment'], complete: paymentDataComplete, warnings: paymentDataComplete ? [] : ['La répartition TPE peut être partielle.'] },
          { key: 'baridimob_sales', label: 'Ventes réglées par BaridiMob', formula: 'Somme des paiements de vente classés BaridiMob.', result: roundToTwo(paymentDetails.filter(row => accountingEngine.normalizeTenderName(row.payment_mode) === 'BaridiMob').reduce((sum, row) => sum + auditNumber(row.sale_payment), 0)), components: paymentDetails.filter(row => accountingEngine.normalizeTenderName(row.payment_mode) === 'BaridiMob'), sources: ['sales.payments', 'sales.multi_payment'], complete: paymentDataComplete, warnings: paymentDataComplete ? [] : ['La répartition BaridiMob peut être partielle.'] },
          { key: 'delivery_payout_cash_total', label: 'Livraison ZR encaissée', formula: 'Somme des versements COD marqués encaissés pendant la période.', result: deliveryPayoutCash, sources: ['zr_delivery_payouts.amount', 'zr_delivery_payouts.paid_at'], complete: true, warnings: [] },
          { key: 'payment_details', label: 'Répartition des paiements de vente', formula: 'Somme des événements de paiement de chaque vente, classés par mode.', result: paymentDetails.reduce((sum, row) => sum + auditNumber(row.sale_payment), 0), components: paymentDetails, sources: ['sales.payments', 'sales.multi_payment', 'sales.payment_mode'], complete: paymentDataComplete, warnings: paymentDataComplete ? [] : ['Un événement de paiement n’a pas de date, de mode ou de montant fiable.'] },
          { key: 'versement_encaissement_total', label: 'Encaissement des versements', formula: 'Pour chaque commande F6 réglée intégralement pendant la journée : acompte(s) déjà reçu(s) + dernier solde payé. Le montant complet apparaît une seule fois, uniquement à la date du règlement final.', result: versementPaymentTotal, components: versementPaymentDetails, sources: ['sale_versements.initial_recorded_amount', 'sale_versements.settlement.amount', 'sale_versements.settlement.settled_at'], complete: versementDataComplete, warnings: versementDataComplete ? [] : ['Un règlement Versement ne possède pas de date, montant ou mode fiable.'] },
          { key: 'cash_returns_total', label: 'Retours', formula: 'Somme des remboursements de la période, affichée en négatif. Un retour sur une vente du même jour est déjà intégré au net de cette vente et ne doit pas être déduit une seconde fois du tiroir.', result: totalRefundsSigned, sources: ['sales.return_refund_transactions'], complete: !refundCashUnknown, warnings: refundCashUnknown ? ['Un remboursement ne possède pas de mode de paiement fiable.'] : [] },
          { key: 'credit_return_adjustment_total', label: 'Réduction crédit / avoir', formula: 'Somme des retours imputés au compte client sous forme d’avoir ; aucun mouvement physique de caisse.', result: refundDataComplete ? creditReturnAdjustmentTotal : null, sources: ['sales.return_refund_transactions[refund_method=credit|avoir]'], complete: refundDataComplete, warnings: refundDataComplete ? [] : ['Un retour possède un montant ou un mode de règlement non fiable.'] },
          { key: 'debt_payment_total', label: 'Encaissements de crédits', formula: 'Somme des règlements de dettes clients reçus pendant la période.', result: debtPaymentTotal, components: debtPaymentDetails, sources: ['credit_payments', 'customer debt ledger'], complete: debtPaymentDataComplete, warnings: debtPaymentDataComplete ? [] : ['Un encaissement de crédit ne possède pas de mode de paiement fiable.'] },
          { key: 'outstanding_amount', label: 'Crédit restant à encaisser', formula: 'Solde restant des ventes et versements créés à la date sélectionnée, à la clôture de cette date ; les encaissements, modifications et retours postérieurs sont réintégrés.', result: outstandingDataComplete ? roundToTwo(outstandingAmount) : null, components: { unresolved_records: creditOutstandingResult.unresolved + futureReturnEvents.length, versements_excluded: linkedVersements.length + orphanVersements.length, selected_sale_date_only: true, versements_excluded_from_credit: true }, sources: ['customer debt ledger', 'credit_payments', 'sale_edit_adjustments', 'sales.items_return', 'versements', 'sales'], complete: outstandingDataComplete, warnings: responseData.outstanding_data_warnings },
          { key: 'cash_expected', label: 'Espèces nettes attendues en caisse', formula: 'Ventes CASH + différences signées des modifications F2 en espèces + encaissements des dettes CASH + versements CASH encaissés le jour de leur règlement − dépenses CASH − primes CASH − acomptes CASH − retours remboursés en espèces. Le fond de caisse, les salaires, les mouvements manuels, le TPE, BaridiMob et Livraison / COD sont exclus.', result: cashAccounting.cashExpected, components: { cash_sales: cashSalesTotal, cash_sale_modifications: editCashDifferenceTotal, cash_versements: versementCashTotal, cash_credit_collections: debtCashCollections, cash_expenses: cashExpenses, cash_advances: advanceCash, cash_bonuses: primeCash, cash_refunds: cashRefunds, excluded_delivery_cod_sales: deliveryCodSalesTotal, excluded_zr_delivery_payouts: deliveryPayoutCash, opening_balance_reported_separately: registerCash.openingBalance, other_cash_movements_reported_separately: registerCash.otherCashOutflows }, sources: ['sales.payments', 'sale_edit_adjustments', 'versements', 'credit_payments', 'expenses', 'hr_transactions'], complete: cashAccounting.cashDataComplete, warnings: responseData.cash_data_warnings },
        ],
        consistency_checks: [
          { label: 'Ventes nettes = ventes brutes − remises', expected: roundToTwo(grossSalesTotal - discountTotal), actual: salesNetTotal, passed: Math.abs(roundToTwo(grossSalesTotal - discountTotal) - salesNetTotal) <= 0.01 },
          { label: 'Bénéfice brut = ventes − coût', expected: salesNetTotal !== null && costOfGoodsTotal !== null ? roundToTwo(salesNetTotal - costOfGoodsTotal) : null, actual: grossProfitTotal, passed: salesNetTotal !== null && costOfGoodsTotal !== null && grossProfitTotal !== null ? Math.abs(roundToTwo(salesNetTotal - costOfGoodsTotal) - grossProfitTotal) <= 0.01 : null },
          { label: 'Bénéfice net = bénéfice brut − charges', expected: grossProfitTotal !== null ? roundToTwo(grossProfitTotal - expensesTotal - salaryPaymentsTotal - salaryAdvancesTotal - salaryPrimesTotal) : null, actual: netProfitTotal, passed: grossProfitTotal !== null && netProfitTotal !== null ? Math.abs(roundToTwo(grossProfitTotal - expensesTotal - salaryPaymentsTotal - salaryAdvancesTotal - salaryPrimesTotal) - netProfitTotal) <= 0.01 : null },
          { label: 'Coût marchandises = Buying Price DA × quantités vendues, sans déduction des retours', expected: costDataComplete ? costOfGoodsBase : null, actual: costOfGoodsTotal, passed: costDataComplete && costOfGoodsTotal !== null ? Math.abs(costOfGoodsBase - costOfGoodsTotal) <= 0.01 : null },
          { label: 'Paiements de versement = détail des règlements', expected: roundToTwo(versementPaymentDetails.reduce((sum, row) => sum + auditNumber(row.amount), 0)), actual: versementPaymentTotal, passed: Math.abs(roundToTwo(versementPaymentDetails.reduce((sum, row) => sum + auditNumber(row.amount), 0)) - versementPaymentTotal) <= 0.01 },
          { label: 'Encaissements crédits = détail des règlements', expected: roundToTwo(debtPaymentDetails.reduce((sum, row) => sum + auditNumber(row.amount), 0)), actual: debtPaymentTotal, passed: Math.abs(roundToTwo(debtPaymentDetails.reduce((sum, row) => sum + auditNumber(row.amount), 0)) - debtPaymentTotal) <= 0.01 },
          { label: 'Espèces attendues = ventes cash + différences F2 + encaissements + versements cash − dépenses − primes − acomptes − retours', expected: roundToTwo(cashSalesGross + editCashDifferenceTotal + debtCashCollections + versementCashTotal - cashExpenses - primeCash - advanceCash - cashRefunds), actual: cashAccounting.cashExpected, passed: cashAccounting.cashExpected !== null ? Math.abs(roundToTwo(cashSalesGross + editCashDifferenceTotal + debtCashCollections + versementCashTotal - cashExpenses - primeCash - advanceCash - cashRefunds) - cashAccounting.cashExpected) <= 0.01 : null },
        ],
      };

      const cancellationSummary = cancellationAgg.map((row) => ({
        table_number: row._id?.table_number || '',
        item_name: row._id?.item_name || '',
        cancel_count: roundToTwo(row.cancel_count ?? 0),
        cancel_amount: roundToTwo(row.cancel_amount ?? 0),
      }));

      responseData.cancellation_summary = cancellationSummary;

      if (req.cashierDayClose) {
        const closeAudit = {
          ...responseData.calculation_audit,
          calculations: responseData.calculation_audit.calculations.map(row => ({
            ...row,
            // Do not expose employee identities in the cashier-facing audit.
            ...( ['salary_payments_total','salary_advances_total','salary_primes_total'].includes(row.key) && Array.isArray(row.components)
              ? { components: { entries: row.components.length, total: row.result } }
              : {} ),
          })),
        };
        const closeData = {
          date: branchDetails.from_date,
          currency: 'DA',
          sales_count: responseData.sales_count,
          sales_total: responseData.sales_total,
          sales_data_complete: responseData.sales_data_complete,
          cost_of_goods_total: responseData.cost_of_goods_total,
          cost_data_complete: responseData.cost_data_complete,
          cost_data_estimated: responseData.cost_data_estimated,
          estimated_cost_lines: responseData.estimated_cost_lines,
          unresolved_cost_lines: responseData.unresolved_cost_lines,
          sales_without_item_lines: responseData.sales_without_item_lines,
          cost_data_warnings: responseData.cost_data_warnings,
          gross_profit_total: responseData.gross_profit_total,
          net_profit_total: responseData.net_profit_total,
          profit_data_complete: responseData.profit_data_complete,
          expenses_total: responseData.expenses_total,
          cash_returns_total: responseData.cash_returns_total,
          credit_return_adjustment_total: responseData.credit_return_adjustment_total,
          cash_refunds_total: responseData.cash_refunds_total,
          electronic_refunds_total: responseData.electronic_refunds_total,
          refund_data_complete: responseData.refund_data_complete,
          salary_payments_total: responseData.salary_payments_total,
          salary_advances_total: responseData.salary_advances_total,
          salary_primes_total: responseData.salary_primes_total,
          payment_details: responseData.payment_details,
          payment_data_complete: responseData.payment_data_complete,
          debt_payment_details: responseData.debt_payment_details,
          debt_payment_total: responseData.debt_payment_total,
          debt_payment_data_complete: responseData.debt_payment_data_complete,
          versement_encaissement_total: responseData.versement_payment_total,
          versement_data_complete: responseData.versement_data_complete,
          delivery_payout_cash_total: responseData.delivery_payout_cash_total,
          outstanding_amount: responseData.outstanding_amount,
          outstanding_data_complete: responseData.outstanding_data_complete,
          outstanding_data_warnings: responseData.outstanding_data_warnings,
          cash_expected: responseData.cash_expected,
          cash_data_complete: responseData.cash_data_complete,
          cash_data_warnings: responseData.cash_data_warnings,
          calculation_audit: closeAudit,
        };
        return this.success(res, closeData, 'Cash expected and daily calculation details loaded', 200);
      }

      // ---- Return success response ----
      return this.success(res, responseData, SUCCESS_MESSAGES.GET_SUCCESSFULLY_LOWER, 200);
    } catch (error) {
      // Last-resort safety net
      console.error('Error generating daily sales report:', error);
      return this.error(
        res,
        error.statusCode === 400 ? error.message : ERROR_MESSAGES.SERVER_ERROR,
        error.statusCode || 500,
        error.message
      );
    }
  }

  /**
   * PHP: returnProductDetails()
   * Get return product details for a single sale (used by return report sidebar)
   */
  async returnProductDetails(req, res) {
    try {
      const limit = parseInt(req.query.limit, 10) > 0 ? parseInt(req.query.limit, 10) : 5;
      const page = parseInt(req.query.page, 10) > 0 ? parseInt(req.query.page, 10) : 1;
      const options = { limit, page };

      // Handle both 'branch' and 'branch[]' query params
      const branches = req.query['branch[]'] || req.query.branch || [];
      const data = {
        branchid: Array.isArray(branches) ? branches : [branches],
        sales_id: req.query.sales_id,
      };

      const userAccess = req.user?.access?.report?.read;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      const SaleModel = this.model || Sale;
      const result = await salesService.returnProductReportPage(data, options, {
        SaleModel,
      });

      if (result.status === true) {
        const { status: _ignoredStatus, ...payload } = result;
        return this.success(res, payload, SUCCESS_MESSAGES.GET_SUCCESSFULLY, 200);
      }

      return this.error(res, ERROR_MESSAGES.SALES_DETAILS_NOT_FOUND, 404);
    } catch (error) {
      console.error('Error in SalesController.returnProductDetails:', error);
      return this.error(res, error.message || ERROR_MESSAGES.SALES_DETAILS_NOT_FOUND, 500);
    }
  }

  /**
   * PHP: returnProductViewPage()
   * Get detailed view data for a specific return (used by Return Reports modal)
   */
  async returnProductView(req, res) {
    try {
      // Permissions: same as other report endpoints
      const hasReportAccess = this.checkPermission('report', 'read', req.user);
      if (!hasReportAccess) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      await this.ensureContext(req);

      const id = req.query.id || req.body?.id || null;
      if (!id) {
        return this.error(res, 'Return id is required', 400);
      }

      const SaleModel = this.model || Sale;
      const result = await salesService.returnProductViewPage(id, { SaleModel });

      if (result && result.status === true) {
        // Frontend expects data to be the raw productValues array
        return this.success(res, result.data, result.message || SUCCESS_MESSAGES.GET_SUCCESSFULLY);
      }

      return this.error(
        res,
        (result && result.message) || ERROR_MESSAGES.SALES_DETAILS_NOT_FOUND,
        404,
        result && result.data
      );
    } catch (error) {
      console.error('Error in SalesController.returnProductView:', error);
      return this.error(res, error.message || ERROR_MESSAGES.SALES_DETAILS_NOT_FOUND, 500);
    }
  }

  /**
   * Daily Sales Report PDF Generation
   * GET /sales/dailyReportPdf
   */
  async dailyReportPdf(req, res) {
    try {
      // ---- Access check (null-safe) ----
      const hasReportAccess = this.checkPermission('report', 'read', req.user);

      if (!hasReportAccess) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      // ---- Read & sanitize inputs ----
      const { branch, type } = req.query;

      // Validate before database access; resolve actual windows in the shop timezone below.
      require('../helpers/daily-report-period').dailyReportPeriod(
        { ...req.query, serving_period: undefined },
        'UTC'
      );
      const branchDoc = await salesService.getBranchById(branch);
      if (!branchDoc) return this.error(res, ERROR_MESSAGES.BRANCH_NOT_FOUND, 404);
      const restaurantEnabled = [true, 'true', 'enable', 1, '1'].includes(branchDoc.table_options);
      if (
        !restaurantEnabled &&
        (req.query.serving_period || req.query.start_time || req.query.end_time)
      )
        return this.error(res, 'Serving-period filters require Restaurant to be enabled.', 400);
      const servingPeriods = restaurantEnabled
        ? await salesService.getReportServingPeriods({
            branchId: branch,
            licenseId: BaseModel.license || req.user.license || req.user.license_id,
          })
        : [];
      const period = require('../helpers/daily-report-period').dailyReportPeriod(
        req.query,
        branchDoc.time_zone || process.env.DEFAULT_TIMEZONE || 'UTC',
        servingPeriods || []
      );
      const start = period.start,
        end = period.end;
      const filteredDateRange = await sessionFilterUtil.applySessionFilter(req, {
        start_date: start,
        end_date: end,
      });

      const SaleModel = this.model || Sale;
      const branchObjectId = new mongoose.Types.ObjectId(branch);
      const match = {
        $and: [
          reportableSales(),
          {
            $or: [{ branch: branchObjectId }, { branch_id: branchObjectId }],
          },
          period.match('date', filteredDateRange.start_date),
          { $or: [{ versement_checkout: { $exists: false } }, { versement_settled: true }] },
        ],
        status: { $ne: SALE_STATUS.CANCELLED },
      };

      const { productAgg, paymentAgg, taxAgg, extraDiscountSummary } =
        await salesService.getDailyReportPdfAggregates({ match }, { SaleModel });

      const timeZone = branchDoc.time_zone || process.env.DEFAULT_TIMEZONE || 'UTC';

      // Get currency symbol from branch settings. Some legacy data contains
      // mojibake for the rupee sign, so normalize it before writing the PDF.
      const normalizeCurrency = (value) => {
        const raw = (value || '₹').toString().trim();
        if (!raw || raw === 'â‚¹' || raw === 'â¹') return '₹';
        return raw;
      };
      const currency = normalizeCurrency(branchDoc.currency_type || branchDoc.currency_symbol);

      // Generate PDF using pdfkit
      const PDFDocument = require('pdfkit');
      const doc = new PDFDocument({
        margin: 40,
        size: 'A4',
      });

      // Try to register DejaVuSansCondensed so phone/email icons match PHP
      let hasDejavu = false;
      if (fs.existsSync(dejavuSansCondensedPath)) {
        try {
          doc.registerFont('DejaVuSansCondensed', dejavuSansCondensedPath);
          hasDejavu = true;
        } catch (e) {
          console.log('DejaVuSansCondensed font load failed:', e.message);
        }
      } else {
        console.log(
          'DejaVuSansCondensed font not found, using Helvetica fallback:',
          dejavuSansCondensedPath
        );
      }

      let currencyFont = 'Helvetica';
      let currencyBoldFont = 'Helvetica-Bold';
      if (reportUnicodeFontPath && fs.existsSync(reportUnicodeFontPath)) {
        try {
          doc.registerFont('ReportCurrency', reportUnicodeFontPath);
          currencyFont = 'ReportCurrency';
        } catch (e) {
          console.log('Report currency font load failed:', e.message);
        }
      }
      if (reportUnicodeBoldFontPath && fs.existsSync(reportUnicodeBoldFontPath)) {
        try {
          doc.registerFont('ReportCurrencyBold', reportUnicodeBoldFontPath);
          currencyBoldFont = 'ReportCurrencyBold';
        } catch (e) {
          console.log('Report currency bold font load failed:', e.message);
        }
      }

      const formatMoney = (value) => `${currency} ${(Number(value) || 0).toFixed(2)}`;
      const writeMoney = (value, x, y, options = {}, isBold = false) => {
        doc.font(isBold ? currencyBoldFont : currencyFont).text(formatMoney(value), x, y, {
          align: 'right',
          lineBreak: false,
          ...options,
        });
      };

      // Set response headers for PDF
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename=daily-sales-report-${Date.now()}.pdf`
      );

      // Pipe PDF to response
      doc.pipe(res);

      // Pre-resolve logo paths used in header/footer
      const defaultStoreLogo = path.join(__dirname, '../img/store.png');
      const defaultPosnicLogo = path.join(__dirname, '../img/posnicicon.png');
      // Footer branding: the white-label brand logo when this install has one,
      // so a shop's daily report never carries our mark; posnic only as a last
      // resort for an unbranded install.
      const footerBrandLogo = require('../helpers/brand').brandLogoPath() || defaultPosnicLogo;

      // Match the logo resolution behaviour used by the shared
      // pdfGenerator utilities so branch logos load reliably for
      // values such as "uploads/branches/logo.png", full URLs, or
      // absolute filesystem paths. When anything goes wrong we fall
      // back to the bundled store.png.
      const resolveBranchLogoPath = () => {
        let branchImagePath = defaultStoreLogo;

        if (branchDoc && typeof branchDoc.logo === 'string') {
          const rawLogo = branchDoc.logo.trim();

          if (rawLogo && rawLogo !== 'store.png') {
            if (rawLogo.startsWith('http://') || rawLogo.startsWith('https://')) {
              branchImagePath = rawLogo;
            } else if (path.isAbsolute(rawLogo)) {
              branchImagePath = rawLogo;
            } else {
              // Relative path such as "uploads/branches/logo.png" -
              // resolve from ApiV2/src to keep parity with other PDFs.
              branchImagePath = path.join(__dirname, '..', rawLogo);
            }
          }
        }

        return branchImagePath;
      };

      let currentPageNumber = 1;

      const drawHeader = () => {
        // Layout similar to PHP header: 3 columns inside [50, 50 + 515]
        const contentLeft = 50;
        const contentWidth = 515;

        const leftWidth = 180; // ~30%
        const middleWidth = 200; // ~40%
        const rightWidth = contentWidth - leftWidth - middleWidth; // rest

        const leftX = contentLeft;
        const middleX = leftX + leftWidth;
        const rightX = middleX + middleWidth;

        // Branch name and address block (left column)
        doc
          .fontSize(16)
          .font('Helvetica-Bold')
          .text(branchDoc.branch_name, leftX, 50, { width: leftWidth });
        doc
          .fontSize(9)
          .font('Helvetica')
          .text(branchDoc.store_address || 'nagapattinam', leftX, 70, {
            width: leftWidth,
          });

        const phoneFont = hasDejavu ? 'DejaVuSansCondensed' : 'Helvetica';
        doc
          .fontSize(9)
          .font(phoneFont)
          .text(`\u260E ${branchDoc.store_telephone || '+919999999999'}`, leftX, 85, {
            width: leftWidth,
          });

        const emailFont = hasDejavu ? 'DejaVuSansCondensed' : 'Helvetica';
        doc
          .fontSize(9)
          .font(emailFont)
          .text(`\u0040 ${branchDoc.store_email || 'example@gmail.com'}`, leftX, 100, {
            width: leftWidth,
          });

        // Date range in the middle column (center-aligned)
        doc
          .fontSize(9)
          .font('Helvetica')
          .text(`From date : ${formatDateForTimezone(start, timeZone)}`, middleX, 50, {
            width: middleWidth,
            align: 'center',
          });
        doc.text(
          `To date : ${formatDateForTimezone(new Date(end.getTime() - 1), timeZone)}`,
          middleX,
          65,
          {
            width: middleWidth,
            align: 'center',
          }
        );

        doc
          .font(emailFont)
          .fontSize(8)
          .text(period.label, middleX, 80, { width: middleWidth, align: 'center' });

        // Branch shop icon/logo on the right column (top-right). Use a
        // slightly smaller icon and drop it a little below the top margin so
        // it matches the clean spacing of the legacy PHP PDF and never looks
        // cropped against the page edge.
        const branchImagePath = resolveBranchLogoPath();
        try {
          const logoSize = 40;
          const logoX = contentLeft + contentWidth - logoSize; // right edge
          const logoY = 45;
          doc.image(branchImagePath, logoX, logoY, {
            width: logoSize,
            height: logoSize,
          });
        } catch (err) {
          // Fallback to default store logo if the branch-specific logo fails
          try {
            const logoSize = 40;
            const logoX = contentLeft + contentWidth - logoSize;
            const logoY = 45;
            doc.image(defaultStoreLogo, logoX, logoY, {
              width: logoSize,
              height: logoSize,
            });
          } catch (fallbackErr) {
            // Suppress logo errors entirely to avoid breaking the PDF
          }
        }

        // Title and report date in the right half (middle + right columns),
        // aligned to the right so the text does not wrap awkwardly.
        const titleAreaX = middleX;
        const titleAreaWidth = middleWidth + rightWidth;
        const titleY = 80;

        doc
          .fontSize(14)
          .font('Helvetica-Bold')
          .text(`${type || 'This Year'} Sale Report`, titleAreaX, titleY, {
            width: titleAreaWidth,
            align: 'right',
          });

        doc
          .fontSize(9)
          .font('Helvetica')
          .text(
            `Date: ${new Date().toLocaleString('en-US', {
              month: '2-digit',
              day: '2-digit',
              year: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
              hour12: true,
            })}`,
            titleAreaX,
            titleY + 18,
            {
              width: titleAreaWidth,
              align: 'right',
            }
          );
      };

      const drawFooter = () => {
        const page = doc.page || {};
        const pageWidth = page.width || 595.28; // A4 default width
        const pageHeight = page.height || 841.89;
        const margins = page.margins || { left: 40, right: 40, bottom: 40 };

        const contentBottomY = pageHeight - margins.bottom;
        const footerHeight = 24; // total vertical space reserved for footer
        const footerTopY = contentBottomY - footerHeight;
        const footerLineY = footerTopY;
        const footerContentY = footerTopY + 6;

        // Horizontal line above footer
        doc
          .moveTo(margins.left, footerLineY)
          .lineTo(pageWidth - margins.right, footerLineY)
          .stroke();

        try {
          doc.image(footerBrandLogo, margins.left, footerContentY, {
            width: 35,
            height: 15,
          });
        } catch (err) {
          // Fallback to text when logo image is not available
          doc
            .fontSize(10)
            .font('Helvetica')
            .fillColor('#0066CC')
            /*
             * The brand this installation goes by, never the product name.
             *
             * This is a receipt the shop hands to its own customers, so a
             * white-labelled install printing "Posnic" here is the most visible
             * leak there is - worse than an error message, because it leaves
             * the building. Blank when there is no brand: an empty space is
             * right for every brand, and a wrong name is right for none.
             */
            .text(require('../helpers/brand').brandName(), margins.left, footerContentY + 2, {
              lineBreak: false,
            });
        }

        // Page number on the right side, same line as logo
        doc
          .fontSize(9)
          .font('Helvetica')
          .fillColor('#000000')
          .text(`Page ${currentPageNumber}`, pageWidth - margins.right - 80, footerContentY + 2, {
            width: 80,
            align: 'right',
            lineBreak: false,
          });
      };

      // Draw the initial header on the first page
      drawHeader();

      // -------------------------------------------------------------------
      // Items table
      // -------------------------------------------------------------------
      const tableLeft = 40;
      const tableWidth = 515;
      const tableTop = 214;
      const headerHeight = 24;
      const rowHeight = 24;
      const colWidths = [30, 138, 58, 38, 62, 68, 54, 67];
      const cellPad = 5;
      let xPos = tableLeft;

      const getContentMaxY = () => {
        const page = doc.page || {};
        const pageHeight = page.height || 841.89;
        const margins = page.margins || { bottom: 40 };
        return pageHeight - margins.bottom - 48;
      };

      const cleanCellText = (value, maxChars) => {
        const text = (value || '')
          .toString()
          .replace(/[\r\n\t]+/g, ' ')
          .trim();
        return text.length > maxChars ? `${text.slice(0, maxChars - 3)}...` : text;
      };

      const drawItemsHeader = () => {
        doc
          .fontSize(12)
          .font('Helvetica-Bold')
          .fillColor('#1f2937')
          .text('Items Sold', tableLeft, tableTop - 24, { width: tableWidth });

        const columns = [
          ['#', 'center'],
          ['Item', 'left'],
          ['SKU', 'left'],
          ['Qty', 'center'],
          ['Price', 'right'],
          ['Discount', 'right'],
          ['Tax', 'right'],
          ['Amount', 'right'],
        ];

        let headerX = tableLeft;
        doc.rect(tableLeft, tableTop, tableWidth, headerHeight).fillAndStroke('#e8eef7', '#7f8ea3');
        doc.fontSize(8).font('Helvetica-Bold').fillColor('#111827');
        columns.forEach(([label, align], idx) => {
          doc.text(label, headerX + cellPad, tableTop + 8, {
            width: colWidths[idx] - cellPad * 2,
            align,
            lineBreak: false,
          });
          headerX += colWidths[idx];
        });
      };

      drawItemsHeader();

      // Helper to format quantity
      const formatQty = (value) => {
        const num = Number(value) || 0;
        return Number.isInteger(num) ? num.toString() : num.toFixed(2);
      };

      // Item rows
      let yPos = tableTop + headerHeight;
      let totalQty = 0;
      let totalUnitPrice = 0;
      let totalDiscount = 0;
      let totalTax = 0;
      let totalAmount = 0;

      productAgg.forEach((item, index) => {
        if (yPos + rowHeight > getContentMaxY()) {
          drawFooter();
          doc.addPage();
          currentPageNumber += 1;
          drawHeader();
          drawItemsHeader();
          yPos = tableTop + headerHeight;
        }

        xPos = tableLeft;
        const qty = item.totalQty || 0;
        const unitPrice = item.unitPrice || 0;
        const discount = item.totalDiscount || 0;
        const tax = item.totalTax || 0;
        const amount = item.totalAmount || 0;

        totalQty += qty;
        totalUnitPrice += unitPrice;
        totalDiscount += discount;
        totalTax += tax;
        totalAmount += amount;

        const rowFill = index % 2 === 0 ? '#ffffff' : '#f8fafc';
        doc.rect(tableLeft, yPos, tableWidth, rowHeight).fillAndStroke(rowFill, '#d8dee8');
        doc.fontSize(8).font('Helvetica').fillColor('#111827');
        doc.text(String(index + 1), xPos + cellPad, yPos + 8, {
          width: colWidths[0] - cellPad * 2,
          align: 'center',
          lineBreak: false,
        });
        xPos += colWidths[0];

        // Description: single line, truncated
        const rawName = (item._id.name || 'Unknown').toString();
        const maxNameChars = 30;
        const displayName =
          rawName.length > maxNameChars ? `${rawName.slice(0, maxNameChars - 1)}…` : rawName;
        doc.text(cleanCellText(rawName, 26), xPos + cellPad, yPos + 8, {
          width: colWidths[1] - cellPad * 2,
          lineBreak: false,
        });
        xPos += colWidths[1];

        // SKU: sanitized single line, truncated
        const rawSku = (item._id.sku || '').toString();
        const sanitizedSku = rawSku.replace(/[\r\n\t]+/g, ' ').trim();
        const maxSkuChars = 12;
        const displaySku =
          sanitizedSku.length > maxSkuChars
            ? `${sanitizedSku.slice(0, maxSkuChars - 1)}…`
            : sanitizedSku;
        doc.text(cleanCellText(rawSku, 12), xPos + cellPad, yPos + 8, {
          width: colWidths[2] - cellPad * 2,
          lineBreak: false,
        });
        xPos += colWidths[2];

        // QTY, PRICE, DISCOUNT, TAX, AMOUNT
        doc.text(formatQty(qty), xPos + cellPad, yPos + 8, {
          width: colWidths[3] - cellPad * 2,
          align: 'center',
          lineBreak: false,
        });
        xPos += colWidths[3];

        writeMoney(unitPrice, xPos + cellPad, yPos + 8, { width: colWidths[4] - cellPad * 2 });
        xPos += colWidths[4];

        writeMoney(discount, xPos + cellPad, yPos + 8, { width: colWidths[5] - cellPad * 2 });
        xPos += colWidths[5];

        writeMoney(tax, xPos + cellPad, yPos + 8, { width: colWidths[6] - cellPad * 2 });
        xPos += colWidths[6];

        writeMoney(amount, xPos + cellPad, yPos + 8, { width: colWidths[7] - cellPad * 2 });

        yPos += rowHeight;
      });

      // Totals row
      if (yPos + rowHeight > getContentMaxY()) {
        drawFooter();
        doc.addPage();
        currentPageNumber += 1;
        drawHeader();
        drawItemsHeader();
        yPos = tableTop + headerHeight;
      }

      xPos = tableLeft;
      doc.fontSize(8).font('Helvetica-Bold');
      doc.rect(tableLeft, yPos, tableWidth, rowHeight).fillAndStroke('#e8eef7', '#7f8ea3');
      doc.fillColor('#111827').text('Total', xPos + cellPad, yPos + 8, {
        width: colWidths[0] + colWidths[1] + colWidths[2],
        align: 'center',
        lineBreak: false,
      });
      xPos += colWidths[0] + colWidths[1] + colWidths[2];
      doc.text(formatQty(totalQty), xPos + cellPad, yPos + 8, {
        width: colWidths[3] - cellPad * 2,
        align: 'center',
        lineBreak: false,
      });
      xPos += colWidths[3];
      writeMoney(
        totalUnitPrice,
        xPos + cellPad,
        yPos + 8,
        { width: colWidths[4] - cellPad * 2 },
        true
      );
      xPos += colWidths[4];
      writeMoney(
        totalDiscount,
        xPos + cellPad,
        yPos + 8,
        { width: colWidths[5] - cellPad * 2 },
        true
      );
      xPos += colWidths[5];
      writeMoney(totalTax, xPos + cellPad, yPos + 8, { width: colWidths[6] - cellPad * 2 }, true);
      xPos += colWidths[6];
      writeMoney(
        totalAmount,
        xPos + cellPad,
        yPos + 8,
        { width: colWidths[7] - cellPad * 2 },
        true
      );

      // Determine if we actually have any summary content to show. If there
      // is no Extra Discount, Tender Type, or Tax Type data, we keep the
      // report to the items pages only and avoid adding an extra blank page.
      const totalSaleExtraDiscount =
        extraDiscountSummary && typeof extraDiscountSummary.total_sale_extra_discount === 'number'
          ? extraDiscountSummary.total_sale_extra_discount
          : 0;

      const hasTenderRows = Array.isArray(paymentAgg) && paymentAgg.length > 0;
      const hasTaxRows = Array.isArray(taxAgg) && taxAgg.length > 0;
      const hasSummarySections = totalSaleExtraDiscount > 0 || hasTenderRows || hasTaxRows;

      // After finishing the items table, either finalize the current page
      // (when there is no summary content) or start a dedicated summary page
      // that begins below the header area.
      if (!hasSummarySections) {
        drawFooter();
        doc.end();
        return;
      }

      drawFooter();
      doc.addPage();
      currentPageNumber += 1;
      drawHeader();
      yPos = 200; // start summaries below the header + title row

      // -------------------------------------------------------------------
      // Extra Discount (only when there is a non-zero total)
      // -------------------------------------------------------------------

      if (totalSaleExtraDiscount > 0) {
        yPos += 20;
        doc.fontSize(11).font('Helvetica-Bold').text('Extra Discount', 50, yPos);

        yPos += 20;
        const extraTableTop = yPos;

        doc.fontSize(9);
        doc.rect(50, extraTableTop, 515, 20).fillAndStroke('#e0e0e0', '#000');
        doc.fillColor('#000').text('Extra Discount', 55, extraTableTop + 5, {
          width: 360,
          lineBreak: false,
        });
        doc.text('Amount', 425, extraTableTop + 5, {
          width: 130,
          align: 'right',
          lineBreak: false,
        });

        yPos = extraTableTop + 20;
        doc.font('Helvetica');

        // For now mirror the legacy PDF: single row with total extra discount
        doc.rect(50, yPos, 515, 20).stroke();
        doc.text('Amount Discount', 55, yPos + 5, {
          width: 360,
          lineBreak: false,
        });
        writeMoney(totalSaleExtraDiscount, 425, yPos + 5, { width: 130 });

        yPos += 20;
        doc.font('Helvetica-Bold');
        doc.rect(50, yPos, 515, 20).fillAndStroke('#f0f0f0', '#000');
        doc.fillColor('#000').text('Total', 55, yPos + 5, {
          width: 360,
          lineBreak: false,
        });
        writeMoney(totalSaleExtraDiscount, 425, yPos + 5, { width: 130 }, true);

        yPos += 40; // space before Tender Type section
      }

      const summaryRowHeight = 20;

      const getSummaryContentMaxY = () => {
        const page = doc.page || {};
        const pageHeight = page.height || 841.89;
        const margins = page.margins || {
          top: 40,
          bottom: 40,
          left: 40,
          right: 40,
        };

        // Reserve vertical space for the footer plus a little breathing room
        // so that summary rows never push the implicit text cursor beyond the
        // bottom margin (which would cause pdfkit to auto-start new pages).
        const footerReserve = 40;
        return pageHeight - margins.bottom - footerReserve;
      };

      const renderTenderHeader = () => {
        doc.fontSize(11).font('Helvetica-Bold').text('Tender Type', 50, yPos);
        yPos += 20;
        const tenderTableTop = yPos;

        doc.fontSize(9);
        doc.rect(50, tenderTableTop, 515, 20).fillAndStroke('#e0e0e0', '#000');
        doc.fillColor('#000').text('S.No.', 55, tenderTableTop + 5, {
          width: 60,
          align: 'center',
          lineBreak: false,
        });
        doc.text('TENDER TYPE', 120, tenderTableTop + 5, {
          width: 300,
          lineBreak: false,
        });
        doc.text('AMOUNT', 425, tenderTableTop + 5, {
          width: 130,
          align: 'right',
          lineBreak: false,
        });

        yPos = tenderTableTop + 20;
        doc.font('Helvetica');
      };

      // -------------------------------------------------------------------
      // Tender Type
      // -------------------------------------------------------------------
      if (hasTenderRows) {
        yPos += 50;
        renderTenderHeader();

        let tenderTotal = 0;
        paymentAgg.forEach((payment, index) => {
          // When the next row would collide with the reserved footer space,
          // finish the current page and continue the Tender table on a fresh
          // page with a repeated header.
          if (yPos + summaryRowHeight > getSummaryContentMaxY()) {
            drawFooter();
            doc.addPage();
            currentPageNumber += 1;
            drawHeader();
            yPos = 200;
            renderTenderHeader();
          }

          const amount = payment.total || 0;
          tenderTotal += amount;

          doc.rect(50, yPos, 515, 20).stroke();
          doc.text(String(index + 1), 55, yPos + 5, {
            width: 60,
            align: 'center',
            lineBreak: false,
          });

          const tenderRaw = (payment._id || 'Cash').toString();
          const maxTenderChars = 25;
          const tenderName =
            tenderRaw.length > maxTenderChars
              ? `${tenderRaw.slice(0, maxTenderChars - 1)}…`
              : tenderRaw;
          doc.text(tenderName, 120, yPos + 5, {
            width: 300,
            lineBreak: false,
          });

          writeMoney(amount, 425, yPos + 5, { width: 130 });

          yPos += summaryRowHeight;
        });

        doc.font('Helvetica-Bold');
        doc.rect(50, yPos, 515, 20).fillAndStroke('#f0f0f0', '#000');
        doc.fillColor('#000').text('Total', 120, yPos + 5, {
          width: 300,
          align: 'center',
          lineBreak: false,
        });
        writeMoney(tenderTotal, 425, yPos + 5, { width: 130 }, true);
      }

      const renderTaxHeader = () => {
        yPos += 50;
        doc.fontSize(11).font('Helvetica-Bold').text('Tax Type', 50, yPos);

        yPos += 20;
        const taxTableTop = yPos;

        doc.fontSize(9);
        doc.rect(50, taxTableTop, 515, 20).fillAndStroke('#e0e0e0', '#000');
        doc.fillColor('#000').text('S.No.', 55, taxTableTop + 5, {
          width: 60,
          align: 'center',
          lineBreak: false,
        });
        doc.text('TAX TYPE', 120, taxTableTop + 5, {
          width: 300,
          lineBreak: false,
        });
        doc.text('AMOUNT', 425, taxTableTop + 5, {
          width: 130,
          align: 'right',
          lineBreak: false,
        });

        yPos = taxTableTop + 20;
        doc.font('Helvetica');
      };

      // -------------------------------------------------------------------
      // Tax Type
      // -------------------------------------------------------------------
      if (hasTaxRows) {
        renderTaxHeader();

        let taxTotal = 0;
        taxAgg.forEach((tax, index) => {
          // Similar to Tender Type, ensure that each Tax row fits comfortably
          // above the footer. If not, move to a new page and redraw the
          // section header so the table looks continuous.
          if (yPos + summaryRowHeight > getSummaryContentMaxY()) {
            drawFooter();
            doc.addPage();
            currentPageNumber += 1;
            drawHeader();
            yPos = 200;
            renderTaxHeader();
          }

          const amount = tax.tax_amount || 0;
          taxTotal += amount;
          const taxName = tax._id?.tax_name || `Tax${tax._id?.tax_rate || 0}%`;

          doc.rect(50, yPos, 515, 20).stroke();
          doc.text(String(index + 1), 55, yPos + 5, {
            width: 60,
            align: 'center',
            lineBreak: false,
          });

          const rawTaxName = taxName.toString();
          const maxTaxChars = 25;
          const displayTaxName =
            rawTaxName.length > maxTaxChars
              ? `${rawTaxName.slice(0, maxTaxChars - 1)}…`
              : rawTaxName;
          doc.text(displayTaxName, 120, yPos + 5, {
            width: 300,
            lineBreak: false,
          });

          writeMoney(amount, 425, yPos + 5, { width: 130 });

          yPos += summaryRowHeight;
        });

        doc.font('Helvetica-Bold');
        doc.rect(50, yPos, 515, 20).fillAndStroke('#f0f0f0', '#000');
        doc.fillColor('#000').text('Total', 120, yPos + 5, {
          width: 300,
          align: 'center',
          lineBreak: false,
        });
        writeMoney(taxTotal, 425, yPos + 5, { width: 130 }, true);
      }

      // Finalize PDF with footer on the last page
      drawFooter();
      doc.end();
    } catch (error) {
      console.error('Error generating daily sales PDF:', error);

      if (!res.headersSent) {
        return this.error(
          res,
          error.statusCode === 400 ? error.message : ERROR_MESSAGES.SERVER_ERROR,
          error.statusCode || 500,
          error.message
        );
      }
    }
  }

  /**
   * Legacy endpoint: GET /sales/salesReports
   * Returns paginated sales summary filtered by branch and date range.
   */
  async salesGraphicalReports(req, res) {
    try {
      if (!this.checkPermission('report', 'read', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      const parseBranchValue = (value) => {
        if (!value && value !== 0) {
          return [];
        }
        if (Array.isArray(value)) {
          return value.flatMap((entry) => parseBranchValue(entry));
        }
        if (typeof value === 'object') {
          const candidates = [value.branch_id, value.branchId, value._id, value.id, value.$oid];
          return candidates.filter(Boolean).map((entry) => String(entry));
        }
        if (typeof value === 'string') {
          const trimmed = value.trim();
          if (!trimmed) {
            return [];
          }
          if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || trimmed.includes(',')) {
            try {
              const parsed = JSON.parse(trimmed);
              if (Array.isArray(parsed)) {
                return parsed.flatMap((entry) => parseBranchValue(entry));
              }
            } catch {
              return trimmed
                .split(',')
                .map((entry) => entry.trim())
                .filter(Boolean);
            }
          }
          return [trimmed];
        }
        return [String(value)];
      };

      const branchInputs = [
        req.query.branch,
        req.query['branch[]'],
        req.query.branch_id,
        req.query.branchId,
      ];

      let branchIds = branchInputs
        .flatMap((value) => parseBranchValue(value))
        .filter((value) => typeof value === 'string' && value.trim());

      if (!branchIds.length) {
        const fallbackBranch = resolveBranchId(req.user, req.session);
        if (fallbackBranch) {
          branchIds = [String(fallbackBranch)];
        }
      }

      const uniqueBranchIds = [...new Set(branchIds.map((id) => id.trim()).filter(Boolean))];

      if (!uniqueBranchIds.length) {
        return this.error(res, ERROR_MESSAGES.AT_LEAST_ONE_BRANCH_ID_REQUIRED, 400);
      }

      const validBranchIds = uniqueBranchIds
        .filter((id) => mongoose.Types.ObjectId.isValid(id))
        .map((id) => new mongoose.Types.ObjectId(id));

      if (!validBranchIds.length) {
        return this.error(res, ERROR_MESSAGES.NO_VALID_BRANCH_IDS_PROVIDED, 400);
      }

      const startDate = normalizeRangeDate(req.query.starting_date);
      const endDate = normalizeRangeDate(req.query.ending_date, {
        endOfDay: true,
      });

      // Initialize match variable outside the if block
      const match = {
        branch_id: { $in: validBranchIds },
        ...reportableSales(),
        status: { $ne: SALE_STATUS.CANCELLED },
      };

      // Apply session filtering if user has permission (same as salesSummaryReports)
      if (startDate || endDate) {
        const originalDateRange = {
          start_date: startDate || new Date(0),
          end_date: endDate || new Date(),
        };

        const filteredDateRange = await sessionFilterUtil.applySessionFilter(
          req,
          originalDateRange
        );

        // Use filtered dates
        const filteredStartDate = filteredDateRange.start_date;
        const filteredEndDate = filteredDateRange.end_date;

        if (filteredStartDate || filteredEndDate) {
          match.date = {};
          if (filteredStartDate) {
            match.date.$gte = filteredStartDate;
          }
          if (filteredEndDate) {
            match.date.$lte = filteredEndDate;
          }
          if (!match.date.$gte && !match.date.$lte) {
            delete match.date;
          }
        }
      }

      const SaleModel = this.model || Sale;

      const chartData = await salesService.getSalesGraphicalReportData(
        { match, validBranchIds },
        { SaleModel }
      );

      return this.success(
        res,
        chartData,
        chartData.length
          ? 'Graphical report generated successfully'
          : 'No sales data found for the selected range'
      );
    } catch (error) {
      console.error('Error generating sales graphical report:', error);
      return this.error(res, 'Failed to generate sales graphical report', 500, error.message);
    }
  }

  /**
   * Legacy endpoint: GET /sales/salesSummaryReports
   * Returns aggregate totals for the selected branches/date range.
   */
  async salesSummaryReports(req, res) {
    try {
      const role = (req.user?.usertype || req.user?.role || '').toLowerCase();
      const hasPermission =
        req.user?.access?.report?.read === true ||
        ['super_admin', 'admin', 'manager', 'api'].includes(role);

      if (!hasPermission) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      const startingDate = req.query.starting_date ? parseSaleDate(req.query.starting_date) : null;
      const endingDate = req.query.ending_date ? parseSaleDate(req.query.ending_date) : null;

      let uniqueBranchIds;
      let validBranchIds;

      if (
        req.salesSummaryBranchContext &&
        Array.isArray(req.salesSummaryBranchContext.uniqueBranchIds) &&
        Array.isArray(req.salesSummaryBranchContext.validBranchIds)
      ) {
        ({ uniqueBranchIds, validBranchIds } = req.salesSummaryBranchContext);
      } else {
        ({ uniqueBranchIds, validBranchIds } = parseBranchIdsFromRequest(req));

        if (!uniqueBranchIds.length) {
          return this.error(res, ERROR_MESSAGES.AT_LEAST_ONE_BRANCH_ID_REQUIRED, 400);
        }

        if (!validBranchIds.length) {
          return this.error(res, ERROR_MESSAGES.NO_VALID_BRANCH_IDS_PROVIDED, 400);
        }
      }

      // Convert branch IDs to ObjectId for MongoDB matching
      const { ObjectId } = require('mongodb');
      const branchObjectIds = validBranchIds.map((id) =>
        typeof id === 'string' ? new ObjectId(id) : id
      );

      const match = {
        branch_id: { $in: branchObjectIds },
        ...reportableSales([...GRAPH_ALLOWED_SALE_PROCESSES, 'FullReturn']),
      };

      // Apply session filtering if user has permission and dates are provided
      if (startingDate || endingDate) {
        const originalDateRange = {
          start_date: startingDate || new Date(0),
          end_date: endingDate || new Date(),
        };

        const filteredDateRange = await sessionFilterUtil.applySessionFilter(
          req,
          originalDateRange
        );

        match.date = {};

        if (filteredDateRange.start_date && !Number.isNaN(filteredDateRange.start_date.valueOf())) {
          match.date.$gte = filteredDateRange.start_date;
        }
        if (filteredDateRange.end_date && !Number.isNaN(filteredDateRange.end_date.valueOf())) {
          const end = new Date(filteredDateRange.end_date);
          end.setHours(23, 59, 59, 999);
          match.date.$lte = end;
        }
        if (!Object.keys(match.date).length) {
          delete match.date;
        }
      }

      match.$and = [
        ...(match.$and || []),
        ...(await this.reportServingMatch(req, branchObjectIds)),
      ];

      const SaleModel = this.model || Sale;

      const result = await salesService.getSalesSummaryReportsData(
        { match, branchObjectIds },
        { SaleModel }
      );

      return this.success(res, result, 'Sales summary report retrieved successfully');
    } catch (error) {
      if (error.statusCode) return this.error(res, error.message, error.statusCode);
      console.error('Error in salesSummaryReports:', error);
      return this.error(res, 'Failed to load sales summary report. Please try again later.', 500);
    }
  }

  async salesReports(req, res) {
    try {
      // Permission check matching PHP controller line 445
      const role = (req.user?.usertype || req.user?.role || '').toLowerCase();

      const hasPermission =
        req.user?.access?.report?.read === true ||
        ['super_admin', 'admin', 'manager', 'api'].includes(role);

      if (!hasPermission) {
        return res.status(403).json({
          type: 'error',
          message: ERROR_MESSAGES.UNAUTHORIZED,
          data: null,
        });
      }

      const { ObjectId } = require('mongodb');

      // Parse query params matching PHP controller lines 439-444
      const limit = parseInt(req.query.limit, 10) > 0 ? parseInt(req.query.limit, 10) : 5;
      const page = parseInt(req.query.page, 10) > 0 ? parseInt(req.query.page, 10) : 1;

      let branchObjectIds;
      let startDate;
      let endDate;

      if (req.salesReportsFilters && Array.isArray(req.salesReportsFilters.branchObjectIds)) {
        branchObjectIds = req.salesReportsFilters.branchObjectIds;
        startDate = req.salesReportsFilters.startDate;
        endDate = req.salesReportsFilters.endDate;

        // Apply session filtering if user has permission (same as salesSummaryReports)
        if (startDate || endDate) {
          const originalDateRange = {
            start_date: startDate,
            end_date: endDate,
          };

          const filteredDateRange = await sessionFilterUtil.applySessionFilter(
            req,
            originalDateRange
          );

          // Use filtered dates
          startDate = filteredDateRange.start_date;
          endDate = filteredDateRange.end_date;
        }
      } else {
        // Parse branch IDs (can be single string or array)
        let branchIds = req.query.branch || req.query.branchid;

        if (!branchIds) {
          return res.status(400).json({
            type: 'error',
            message: 'Branch ID is required',
            data: null,
          });
        }

        // Convert to array if single string
        if (!Array.isArray(branchIds)) {
          branchIds = [branchIds];
        }

        // Convert to ObjectIds
        branchObjectIds = branchIds
          .filter((id) => id && ObjectId.isValid(id))
          .map((id) => new ObjectId(id));

        if (!branchObjectIds.length) {
          return res.status(400).json({
            type: 'error',
            message: ERROR_MESSAGES.NO_VALID_BRANCH_IDS_PROVIDED,
            data: null,
          });
        }

        // Parse dates matching PHP model lines 1054-1055
        const startingDate = req.query.starting_date;
        const endingDate = req.query.ending_date;

        if (!startingDate || !endingDate) {
          return res.status(400).json({
            type: 'error',
            message: 'Date range is required',
            data: null,
          });
        }

        // Create date range (assuming dates come as 'YYYY-MM-DD' from frontend)
        startDate = new Date(startingDate);
        startDate.setHours(0, 0, 0, 0);

        endDate = new Date(endingDate);
        endDate.setHours(23, 59, 59, 999);

        // Apply session filtering if user has permission (same as salesSummaryReports)

        const originalDateRange = {
          start_date: startDate,
          end_date: endDate,
        };

        const filteredDateRange = await sessionFilterUtil.applySessionFilter(
          req,
          originalDateRange
        );

        // Use filtered dates
        const oldStartDate = startDate;
        const oldEndDate = endDate;
        startDate = filteredDateRange.start_date;
        endDate = filteredDateRange.end_date;
      }

      // Build filter matching PHP model lines 1062-1068
      const match = {
        $and: [
          { branch_id: { $in: branchObjectIds } },
          reportableSales(),
          // Pending F6 tickets are not sales yet; settle() stamps date with the full-settlement time.
          { $or: [{ versement_checkout: { $exists: false } }, { versement_settled: true }] },
          {
            date: { $gte: startDate, $lte: endDate },
            license: new ObjectId(req.user.license || req.user.licenseId),
          },
        ],
      };

      /*
       * The branch whose report this is, for its date order and its clock.
       *
       * Read once here rather than per row. A failure to find it is not worth
       * failing the report over - the defaults are the ones nearly every shop
       * would have chosen anyway.
       */
      let branch = null;
      try {
        branch = await currentConnection(mongoose.connection)
          .db.collection('branches')
          .findOne(
            { _id: branchObjectIds[0] },
            { projection: { client_dateformat: 1, time_zone: 1 } }
          );
      } catch (err) {
        console.warn('Sales report: could not read branch date settings:', err.message);
      }

      match.$and = [
        ...(match.$and || []),
        ...(await this.reportServingMatch(req, branchObjectIds)),
      ];

      const SaleModel = this.model || Sale;
      const responseData = await salesService.getSalesReportsData(
        { match, page, limit, branch },
        { SaleModel }
      );

      // Return PHP-compatible response structure
      return res.status(200).json({
        type: 'success',
        message: SUCCESS_MESSAGES.GENERIC_SUCCESS_LOWER,
        data: responseData,
      });
    } catch (error) {
      if (error.statusCode) return this.error(res, error.message, error.statusCode);
      console.error('Error in salesReports:', error);
      return res.status(500).json({
        type: 'error',
        message: error.message || 'Failed to generate sales report',
        data: null,
      });
    }
  }

  async instantSalesReports(req, res) {
    try {
      const role = (req.user?.usertype || req.user?.role || '').toLowerCase();
      const hasPermission =
        req.user?.access?.report?.read === true ||
        ['super_admin', 'admin', 'manager', 'api'].includes(role);

      if (!hasPermission) {
        return this.error(res, 'Unauthorized', 403);
      }

      let limit;
      let page;

      if (req.reportParams && typeof req.reportParams.limit === 'number') {
        ({ limit, page } = req.reportParams);
      } else {
        const limitCandidate = parseInt(req.query.limit, 10);
        const pageCandidate = parseInt(req.query.page, 10);

        limit = limitCandidate > 0 ? limitCandidate : 5;
        page = pageCandidate > 0 ? pageCandidate : 1;
      }

      const { branchIds, error: branchError } = this.extractBranchObjectIds(req);
      if (branchError) {
        return this.error(res, branchError, 400);
      }

      const dateFilter = {};

      if (req.reportParams && (req.reportParams.startDate || req.reportParams.endDate)) {
        // Apply session filtering if user has permission and dates are provided
        if (req.reportParams.startDate || req.reportParams.endDate) {
          const originalDateRange = {
            start_date: req.reportParams.startDate || new Date(0),
            end_date: req.reportParams.endDate || new Date(),
          };

          const filteredDateRange = await sessionFilterUtil.applySessionFilter(
            req,
            originalDateRange
          );

          // Use filtered dates
          if (filteredDateRange.start_date) {
            dateFilter.$gte = filteredDateRange.start_date;
          }
          if (filteredDateRange.end_date) {
            dateFilter.$lte = filteredDateRange.end_date;
          }
        } else {
          if (req.reportParams.startDate) {
            dateFilter.$gte = req.reportParams.startDate;
          }
          if (req.reportParams.endDate) {
            dateFilter.$lte = req.reportParams.endDate;
          }
        }
      } else {
        const startDate = parseSaleDate(req.query.starting_date);
        const endDate = parseSaleDate(req.query.ending_date);

        // Apply session filtering if user has permission and dates are provided
        if (startDate || endDate) {
          const originalDateRange = {
            start_date: startDate || new Date(0),
            end_date: endDate || new Date(),
          };

          const filteredDateRange = await sessionFilterUtil.applySessionFilter(
            req,
            originalDateRange
          );

          // Use filtered dates
          if (filteredDateRange.start_date) {
            const start = new Date(filteredDateRange.start_date);
            start.setHours(0, 0, 0, 0);
            dateFilter.$gte = start;
          }
          if (filteredDateRange.end_date) {
            const end = new Date(filteredDateRange.end_date);
            end.setHours(23, 59, 59, 999);
            dateFilter.$lte = end;
          }
        } else {
          if (startDate && !Number.isNaN(startDate.valueOf())) {
            const start = new Date(startDate);
            start.setHours(0, 0, 0, 0);
            dateFilter.$gte = start;
          }
          if (endDate && !Number.isNaN(endDate.valueOf())) {
            const end = new Date(endDate);
            end.setHours(23, 59, 59, 999);
            dateFilter.$lte = end;
          }
        }
      }

      // PHP uses ONLY 'date' field - NOT createdAt or other fields
      // Match PHP sales_model.php:2312-2322
      const matchConditions = [
        { branch_id: { $in: branchIds } },
        { 'items.item_status': 'instant' }, // Exact match, not regex
        { ...reportableSales(['Add', 'Edit', 'PartialReturn', 'Partial']) },
      ];

      if (Object.keys(dateFilter).length) {
        matchConditions.push({ date: dateFilter }); // ONLY date field
      }

      const match = { $and: matchConditions };

      match.$and = [...(match.$and || []), ...(await this.reportServingMatch(req, branchIds))];

      const SaleModel = this.model || Sale;
      const timeZone = resolveTimeZonePreference(req.user);
      console.log('🕐 instantSalesReports - Resolved timezone:', timeZone);
      console.log('🕐 instantSalesReports - User timezone sources:', {
        preferences_time_zone: req.user?.preferences?.time_zone,
        user_time_zone: req.user?.time_zone,
        user_timezone: req.user?.timezone,
        env_timezone: process.env.APP_TIMEZONE,
      });
      const { itemsList, total } = await salesService.getInstantSalesReportsData(
        { match, page, limit },
        { SaleModel }
      );

      // Map to match PHP response format (sales_model.php:2366-2386)
      // PHP line 2368: isset($doc->string_date) ? $doc->string_date : formatDate($doc->date)
      const list = itemsList.map((doc) => {
        const formattedDate = doc.string_date || formatDate(doc.date);

        return {
          _id: doc._id ? String(doc._id) : '',
          sales_id: doc.sales_id || '',
          date: formattedDate,
          item_name: doc.item_name || '',
          customer_name: doc.customer_name || '',
          user_name: doc.user_name || '',
          item_quantity: doc.item_quantity || 0,
          total_qty: doc.item_quantity || 0, // PHP maps item_quantity to total_qty
          total_amount: doc.total_amount || 0,
        };
      });

      return this.success(
        res,
        {
          total,
          total_pages: Math.ceil(total / limit) || 0,
          current_page: page,
          per_page: limit,
          list,
        },
        'Instant sales report retrieved successfully'
      );
    } catch (error) {
      if (error.statusCode) return this.error(res, error.message, error.statusCode);
      console.error('Error in instantSalesReports:', error);
      return this.error(res, 'Unable to load instant sales report. Please try again later.', 500, {
        error: error.message,
      });
    }
  }

  async instantSaleDetails(req, res) {
    try {
      const role = (req.user?.usertype || req.user?.role || '').toLowerCase();
      const hasPermission =
        req.user?.access?.report?.read === true ||
        ['super_admin', 'admin', 'manager', 'api'].includes(role);

      if (!hasPermission) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      const limitCandidate = parseInt(req.query.limit, 10);
      const pageCandidate = parseInt(req.query.page, 10);

      const limit = limitCandidate > 0 ? limitCandidate : 5;
      const page = pageCandidate > 0 ? pageCandidate : 1;

      const instantId = req.query.instant_id || req.query.sale_id || req.query.id;

      const { branchIds, error: branchError } = this.extractBranchObjectIds(req);
      if (branchError) {
        return this.error(res, branchError, 400);
      }

      const SaleModel = this.model || Sale;
      const sale = await salesService.getSaleById(instantId, { SaleModel });

      if (!sale) {
        return this.error(res, ERROR_MESSAGES.SALE_NOT_FOUND, 404);
      }

      const saleBranchCandidate =
        (sale.branch && (sale.branch._id || sale.branch.id)) || sale.branch;
      const saleBranchId =
        saleBranchCandidate && saleBranchCandidate.toString
          ? saleBranchCandidate.toString()
          : saleBranchCandidate
            ? String(saleBranchCandidate)
            : null;

      if (
        saleBranchId &&
        branchIds.length &&
        !branchIds.some((branchId) => branchId.toString() === saleBranchId)
      ) {
        return this.error(res, ERROR_MESSAGES.SALE_NOT_FOUND_FOR_SELECTED_BRANCH, 404);
      }

      const { instantItems } = calculateInstantMetrics(sale.items || []);
      const sortedItems = [...instantItems].sort((a, b) => {
        const amountA = numberOrZero(
          a?.total ?? a?.total_amount ?? a?.line_total ?? a?.items_total ?? 0,
          0
        );
        const amountB = numberOrZero(
          b?.total ?? b?.total_amount ?? b?.line_total ?? b?.items_total ?? 0,
          0
        );
        return amountB - amountA;
      });

      const total = sortedItems.length;
      const perPage = limit;
      const totalPages = perPage ? Math.ceil(total / perPage) : 0;
      const startIndex = (page - 1) * perPage;
      const pagedItems =
        perPage > 0 ? sortedItems.slice(startIndex, startIndex + perPage) : sortedItems;

      const saleIdentifier =
        sale.sales_id ||
        sale.invoice_number ||
        sale.alternative_id ||
        (sale._id && sale._id.toString ? sale._id.toString() : '');

      const list = pagedItems.map((item) => {
        const amount = roundToTwo(
          numberOrZero(
            item?.total ?? item?.total_amount ?? item?.line_total ?? item?.items_total ?? 0,
            0
          )
        );
        const quantity = numberOrZero(
          item?.quantity ?? item?.item_quantity ?? item?.qty ?? item?.count ?? 0,
          0
        );
        const itemIdCandidate =
          (item.item && (item.item._id || item.item.id)) ||
          item.item ||
          item.item_id ||
          item._id ||
          null;
        const itemId =
          itemIdCandidate && itemIdCandidate.toString
            ? itemIdCandidate.toString()
            : itemIdCandidate;

        return {
          _id: itemId,
          name: item.name || item.item_name || item.description || '',
          sales_id: saleIdentifier,
          total_amount: amount,
          item_quantity: quantity,
        };
      });

      return this.success(
        res,
        {
          total,
          current_page: page,
          total_pages: totalPages,
          per_page: perPage,
          list,
        },
        'Instant sale details retrieved successfully'
      );
    } catch (error) {
      console.error('Error in instantSaleDetails:', error);
      return this.error(res, 'Unable to load instant sale details. Please try again later.', 500, {
        error: error.message,
      });
    }
  }

  /*
   * Tax summary by rate (T3): the generic filing report - totals per rate
   * class over a period. Same date/branch discipline as the item report;
   * sums stored per-line values, never recomputes.
   */
  async taxSummaryReportTable(req, res) {
    try {
      if (!this.checkPermission('report', 'read', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }
      const dateFilter = {};
      const startDate = normalizeRangeDate(req.query.starting_date);
      const endDate = normalizeRangeDate(req.query.ending_date, { endOfDay: true });
      if (startDate || endDate) {
        const filtered = await sessionFilterUtil.applySessionFilter(req, {
          start_date: startDate || new Date(0),
          end_date: endDate || new Date(),
        });
        if (filtered.start_date) dateFilter.$gte = filtered.start_date;
        if (filtered.end_date) dateFilter.$lte = filtered.end_date;
      }
      const { branchIds, error: branchError } = this.extractBranchObjectIds(req);
      if (branchError) return this.error(res, branchError, 400);
      const matchConditions = [{ branch_id: { $in: branchIds } }, reportableSales()];
      if (Object.keys(dateFilter).length) matchConditions.push({ updated_date: dateFilter });

      const { rows } = await salesService.getTaxSummaryReportData(
        { match: { $and: matchConditions } },
        { SaleModel: this.model || Sale }
      );
      const list = rows.map((r) => ({
        rate: roundToTwo(r.rate || 0),
        tax_name: r.tax_name || '',
        net: roundToTwo(r.net || 0),
        tax: roundToTwo(r.tax || 0),
        gross: roundToTwo(r.gross || 0),
        lines: r.lines || 0,
      }));
      const totals = list.reduce(
        (acc, r) => ({
          net: roundToTwo(acc.net + r.net),
          tax: roundToTwo(acc.tax + r.tax),
          gross: roundToTwo(acc.gross + r.gross),
        }),
        { net: 0, tax: 0, gross: 0 }
      );

      /*
       * THE INPUT SIDE. Owner: "for GST we need to know how we already paid
       * tax while purchase. so that we know exactly how much need to pay."
       * That is the standard GST position (GSTR-3B shape): tax COLLECTED on
       * outward supplies, minus the INPUT TAX CREDIT already paid to
       * suppliers on inward supplies, is what the period actually owes.
       * Purchases have carried per-line tax and tax_percentage since the
       * receiving form gained exclusive tax - it was recorded and never
       * accounted. Failure here degrades to an absent block, never a dead
       * sales summary.
       */
      const purchases = { list: [], totals: { net: 0, tax: 0, gross: 0 } };
      try {
        const num = (expr) => ({
          $convert: { input: expr, to: 'double', onError: 0, onNull: 0 },
        });
        const rMatch = {
          branch_id: { $in: branchIds },
          del_status: { $nin: [1, '1', true] },
        };
        if (Object.keys(dateFilter).length) rMatch.date = dateFilter;
        const rrows = await req.db
          .collection('receivings')
          .aggregate([
            { $match: rMatch },
            { $unwind: '$items' },
            {
              $group: {
                _id: num('$items.tax_percentage'),
                tax: { $sum: num('$items.tax') },
                net: {
                  $sum: {
                    $multiply: [num('$items.item_price'), num('$items.item_quantity')],
                  },
                },
                lines: { $sum: 1 },
              },
            },
            { $sort: { _id: 1 } },
          ])
          .toArray();
        purchases.list = rrows.map((r) => ({
          rate: roundToTwo(r._id || 0),
          net: roundToTwo(r.net || 0),
          tax: roundToTwo(r.tax || 0),
          gross: roundToTwo((r.net || 0) + (r.tax || 0)),
          lines: r.lines || 0,
        }));
        purchases.totals = purchases.list.reduce(
          (acc, r) => ({
            net: roundToTwo(acc.net + r.net),
            tax: roundToTwo(acc.tax + r.tax),
            gross: roundToTwo(acc.gross + r.gross),
          }),
          { net: 0, tax: 0, gross: 0 }
        );
      } catch (purchErr) {
        console.error('taxSummary: purchase side skipped:', purchErr.message);
      }

      /* The position, stated the way it is owed. A period where credit
         exceeds output does not go negative - the excess carries forward,
         which is how GST actually works. */
      const gst = {
        output_tax: totals.tax,
        input_tax_credit: purchases.totals.tax,
        net_payable: roundToTwo(Math.max(0, totals.tax - purchases.totals.tax)),
        credit_carry_forward: roundToTwo(Math.max(0, purchases.totals.tax - totals.tax)),
      };

      return this.success(
        res,
        { list, totals, purchases, gst },
        'Tax summary retrieved successfully'
      );
    } catch (error) {
      console.error('Error in taxSummaryReportTable:', error);
      return this.error(res, 'Unable to load the tax summary. Please try again later.', 500, {
        error: error.message,
      });
    }
  }

  async itemSalesReportTable(req, res) {
    try {
      if (!this.checkPermission('report', 'read', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      let limit;
      let page;
      let skip;
      const dateFilter = {};

      if (req.reportParams && typeof req.reportParams.limit === 'number') {
        ({ limit, page, skip } = req.reportParams);
        const { startDate, endDate } = req.reportParams;

        // Apply session filtering if user has permission and dates are provided
        if (startDate || endDate) {
          const originalDateRange = {
            start_date: startDate || new Date(0),
            end_date: endDate || new Date(),
          };

          const filteredDateRange = await sessionFilterUtil.applySessionFilter(
            req,
            originalDateRange
          );

          // Use filtered dates
          const filteredStartDate = filteredDateRange.start_date;
          const filteredEndDate = filteredDateRange.end_date;

          if (filteredStartDate) {
            dateFilter.$gte = filteredStartDate;
          }
          if (filteredEndDate) {
            dateFilter.$lte = filteredEndDate;
          }
        } else {
          if (startDate) {
            dateFilter.$gte = startDate;
          }
          if (endDate) {
            dateFilter.$lte = endDate;
          }
        }
      } else {
        const limitCandidate = parseInt(req.query.limit, 10);
        const pageCandidate = parseInt(req.query.page, 10);
        limit = limitCandidate > 0 ? limitCandidate : 5;
        page = pageCandidate > 0 ? pageCandidate : 1;
        skip = (page - 1) * limit;

        const startDate = normalizeRangeDate(req.query.starting_date);
        const endDate = normalizeRangeDate(req.query.ending_date, {
          endOfDay: true,
        });

        // Apply session filtering if user has permission and dates are provided
        if (startDate || endDate) {
          const originalDateRange = {
            start_date: startDate || new Date(0),
            end_date: endDate || new Date(),
          };

          const filteredDateRange = await sessionFilterUtil.applySessionFilter(
            req,
            originalDateRange
          );

          // Use filtered dates
          const filteredStartDate = filteredDateRange.start_date;
          const filteredEndDate = filteredDateRange.end_date;

          if (filteredStartDate) {
            dateFilter.$gte = filteredStartDate;
          }
          if (filteredEndDate) {
            dateFilter.$lte = filteredEndDate;
          }
        } else {
          if (startDate) {
            dateFilter.$gte = startDate;
          }
          if (endDate) {
            dateFilter.$lte = endDate;
          }
        }
      }

      const { branchIds, error: branchError } = this.extractBranchObjectIds(req);
      if (branchError) {
        return this.error(res, branchError, 400);
      }

      // PHP uses ONLY branch_id and updated_date - sales_model.php:3867-3874
      const matchConditions = [{ branch_id: { $in: branchIds } }, reportableSales()];

      // PHP uses ONLY updated_date field (line 3871)
      if (Object.keys(dateFilter).length) {
        matchConditions.push({ updated_date: dateFilter });
      }

      const match = { $and: matchConditions };

      const SaleModel = this.model || Sale;

      // Family view (V1 tail): optional and off by default; the export
      // path never sends it, so exports stay per-item per the invariant.
      const groupByFamily = req.query.group_by_family === 'true';

      const { total, list: rawList } = await salesService.getItemSalesReportTableData(
        { match, skip, limit, groupByFamily },
        { SaleModel }
      );

      const formatId = (value) => {
        if (!value && value !== 0) {
          return null;
        }
        if (typeof value === 'string') {
          return value;
        }
        if (value && typeof value === 'object' && value.toString) {
          return value.toString();
        }
        return String(value);
      };

      const list = rawList.map((entry) => ({
        _id: formatId(entry.item_id || entry._id || null),
        name: entry.name || '',
        total_amount: roundToTwo(entry.total_amount || 0),
        sales_avg: roundToTwo(entry.sales_avg || 0),
        sales_count: entry.sales_count || 0,
        item_quantity: roundToTwo(entry.item_quantity || 0),
        sales_profit: roundToTwo(entry.sales_profit || 0),
        ...(groupByFamily ? { family_members: entry.family_members || 1 } : {}),
      }));

      return this.success(
        res,
        {
          total,
          total_pages: Math.ceil(total / limit) || 0,
          current_page: page,
          per_page: limit,
          list,
        },
        'Item sales report retrieved successfully'
      );
    } catch (error) {
      console.error('Error in itemSalesReportTable:', error);
      return this.error(res, 'Unable to load item sales report. Please try again later.', 500, {
        error: error.message,
      });
    }
  }

  async categorySalesReportTable(req, res) {
    try {
      if (!this.checkPermission('report', 'read', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      let limit;
      let page;
      let skip;
      const dateFilter = {};

      if (req.reportParams && typeof req.reportParams.limit === 'number') {
        ({ limit, page, skip } = req.reportParams);
        const { startDate, endDate } = req.reportParams;

        // Apply session filtering if user has permission and dates are provided
        if (startDate || endDate) {
          const originalDateRange = {
            start_date: startDate || new Date(0),
            end_date: endDate || new Date(),
          };

          const filteredDateRange = await sessionFilterUtil.applySessionFilter(
            req,
            originalDateRange
          );

          // Use filtered dates
          const filteredStartDate = filteredDateRange.start_date;
          const filteredEndDate = filteredDateRange.end_date;

          if (filteredStartDate) {
            dateFilter.$gte = filteredStartDate;
          }
          if (filteredEndDate) {
            dateFilter.$lte = filteredEndDate;
          }
        } else {
          if (startDate) {
            dateFilter.$gte = startDate;
          }
          if (endDate) {
            dateFilter.$lte = endDate;
          }
        }
      } else {
        const limitCandidate = parseInt(req.query.limit, 10);
        const pageCandidate = parseInt(req.query.page, 10);
        limit = limitCandidate > 0 ? limitCandidate : 5;
        page = pageCandidate > 0 ? pageCandidate : 1;
        skip = (page - 1) * limit;

        const startDate = normalizeRangeDate(req.query.starting_date);
        const endDate = normalizeRangeDate(req.query.ending_date, {
          endOfDay: true,
        });

        // Apply session filtering if user has permission and dates are provided
        if (startDate || endDate) {
          const originalDateRange = {
            start_date: startDate || new Date(0),
            end_date: endDate || new Date(),
          };

          const filteredDateRange = await sessionFilterUtil.applySessionFilter(
            req,
            originalDateRange
          );

          // Use filtered dates
          const filteredStartDate = filteredDateRange.start_date;
          const filteredEndDate = filteredDateRange.end_date;

          if (filteredStartDate) {
            dateFilter.$gte = filteredStartDate;
          }
          if (filteredEndDate) {
            dateFilter.$lte = filteredEndDate;
          }
        } else {
          if (startDate) {
            dateFilter.$gte = startDate;
          }
          if (endDate) {
            dateFilter.$lte = endDate;
          }
        }
      }

      const { branchIds, error: branchError } = this.extractBranchObjectIds(req);
      if (branchError) {
        return this.error(res, branchError, 400);
      }

      const matchConditions = [
        {
          $or: [
            { branch: { $in: branchIds } },
            { branch_id: { $in: branchIds } },
            { branchId: { $in: branchIds } },
            { 'branch._id': { $in: branchIds } },
          ],
        },
        reportableSales(),
        { status: { $ne: SALE_STATUS.CANCELLED } },
      ];

      if (Object.keys(dateFilter).length) {
        matchConditions.push({
          $or: [
            { updatedAt: dateFilter },
            { createdAt: dateFilter },
            { updated_date: dateFilter },
            { date: dateFilter },
          ],
        });
      }

      const requestedCategoryIdInput = normalizeToMongooseId(
        req.query.field_input || req.query.category_id || req.query.categoryId
      );
      const requestedCategoryId =
        requestedCategoryIdInput && requestedCategoryIdInput.toString
          ? requestedCategoryIdInput.toString()
          : null;

      const SaleModel = this.model || Sale;

      const match = { $and: matchConditions };

      const { total, list: rawList } = await salesService.getCategorySalesReportTableData(
        { match, skip, limit, requestedCategoryId },
        { SaleModel }
      );

      const list = rawList.map((entry) => ({
        category_id: entry.category_id || null,
        name: entry.category_name || '',
        total_amount: roundToTwo(entry.total_amount || 0),
        sales_avg: roundToTwo(entry.sales_avg || 0),
        sales_count: entry.sales_count || 0,
        item_quantity: roundToTwo(entry.item_quantity || 0),
        sales_profit: roundToTwo(entry.sales_profit || 0),
      }));

      return this.success(
        res,
        {
          total,
          total_pages: Math.ceil(total / limit) || 0,
          current_page: page,
          per_page: limit,
          list,
        },
        'Category sales report retrieved successfully'
      );
    } catch (error) {
      console.error('Error in categorySalesReportTable:', error);
      return this.error(res, 'Unable to load category sales report. Please try again later.', 500, {
        error: error.message,
      });
    }
  }

  async supplierSalesReportTable(req, res) {
    try {
      if (!this.checkPermission('report', 'read', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      let limit;
      let page;
      let skip;
      const dateFilter = {};

      if (req.reportParams && typeof req.reportParams.limit === 'number') {
        ({ limit, page, skip } = req.reportParams);
        const { startDate, endDate } = req.reportParams;

        // Apply session filtering if user has permission and dates are provided
        if (startDate || endDate) {
          const originalDateRange = {
            start_date: startDate || new Date(0),
            end_date: endDate || new Date(),
          };

          const filteredDateRange = await sessionFilterUtil.applySessionFilter(
            req,
            originalDateRange
          );

          // Use filtered dates
          const filteredStartDate = filteredDateRange.start_date;
          const filteredEndDate = filteredDateRange.end_date;

          if (filteredStartDate) {
            dateFilter.$gte = filteredStartDate;
          }
          if (filteredEndDate) {
            dateFilter.$lte = filteredEndDate;
          }
        } else {
          if (startDate) {
            dateFilter.$gte = startDate;
          }
          if (endDate) {
            dateFilter.$lte = endDate;
          }
        }
      } else {
        const limitCandidate = parseInt(req.query.limit, 10);
        const pageCandidate = parseInt(req.query.page, 10);
        limit = limitCandidate > 0 ? limitCandidate : 5;
        page = pageCandidate > 0 ? pageCandidate : 1;
        skip = (page - 1) * limit;

        const normalizeRangeDate = (value, { endOfDay = false } = {}) => {
          if (!value) return null;
          const parsed = parseSaleDate(value);
          if (!parsed) return null;
          const normalized = new Date(parsed);
          normalized.setHours(0, 0, 0, 0);
          if (endOfDay) {
            normalized.setHours(23, 59, 59, 999);
          }
          return normalized;
        };

        const startDate = normalizeRangeDate(req.query.starting_date);
        const endDate = normalizeRangeDate(req.query.ending_date, {
          endOfDay: true,
        });

        // Apply session filtering if user has permission and dates are provided
        if (startDate || endDate) {
          const originalDateRange = {
            start_date: startDate || new Date(0),
            end_date: endDate || new Date(),
          };

          const filteredDateRange = await sessionFilterUtil.applySessionFilter(
            req,
            originalDateRange
          );

          // Use filtered dates
          const filteredStartDate = filteredDateRange.start_date;
          const filteredEndDate = filteredDateRange.end_date;

          if (filteredStartDate) {
            dateFilter.$gte = filteredStartDate;
          }
          if (filteredEndDate) {
            dateFilter.$lte = filteredEndDate;
          }
        } else {
          if (startDate) {
            dateFilter.$gte = startDate;
          }
          if (endDate) {
            dateFilter.$lte = endDate;
          }
        }
      }

      const { branchIds, error: branchError } = this.extractBranchObjectIds(req);
      if (branchError) {
        return this.error(res, branchError, 400);
      }

      const matchConditions = [{ branch_id: { $in: branchIds } }, reportableSales()];

      if (Object.keys(dateFilter).length) {
        matchConditions.push({ updated_date: dateFilter });
      }

      const licenseId = req.user?.license || req.user?.licenseId;
      if (licenseId) {
        matchConditions.push({
          license: mongoose.Types.ObjectId.isValid(String(licenseId))
            ? new mongoose.Types.ObjectId(String(licenseId))
            : licenseId,
        });
      }

      const requestedSupplierIdInput = normalizeToMongooseId(
        req.query.field_input || req.query.supplier_id || req.query.supplierId
      );
      const requestedSupplierId =
        requestedSupplierIdInput && requestedSupplierIdInput.toString
          ? requestedSupplierIdInput.toString()
          : null;

      const match = matchConditions.length > 1 ? { $and: matchConditions } : matchConditions[0];

      const SaleModel = this.model || Sale;

      const { total, list: rawList } = await salesService.getSupplierSalesReportTableData(
        { match, skip, limit, requestedSupplierId },
        { SaleModel }
      );

      const list = rawList.map((entry) => ({
        supplier_id: entry.supplier_id || null,
        name: entry.supplier_name || '',
        total_amount: roundToTwo(entry.total_amount || 0),
        sales_avg: roundToTwo(entry.sales_avg || 0),
        sales_count: entry.sales_count || 0,
        item_quantity: roundToTwo(entry.item_quantity || 0),
        sales_profit: roundToTwo(entry.sales_profit || 0),
      }));

      return this.success(
        res,
        {
          total,
          total_pages: Math.ceil(total / limit) || 0,
          current_page: page,
          per_page: limit,
          list,
        },
        'Supplier sales report retrieved successfully'
      );
    } catch (error) {
      console.error('Error in supplierSalesReportTable:', error);
      return this.error(res, 'Unable to load supplier sales report. Please try again later.', 500, {
        error: error.message,
      });
    }
  }

  async customerSalesReportTable(req, res) {
    try {
      if (!this.checkPermission('report', 'read', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      let limit;
      let page;
      let skip;
      const dateFilter = {};

      if (req.reportParams && typeof req.reportParams.limit === 'number') {
        ({ limit, page, skip } = req.reportParams);
        const { startDate, endDate } = req.reportParams;

        // Apply session filtering if user has permission and dates are provided
        if (startDate || endDate) {
          const originalDateRange = {
            start_date: startDate || new Date(0),
            end_date: endDate || new Date(),
          };

          const filteredDateRange = await sessionFilterUtil.applySessionFilter(
            req,
            originalDateRange
          );

          // Use filtered dates
          const filteredStartDate = filteredDateRange.start_date;
          const filteredEndDate = filteredDateRange.end_date;

          if (filteredStartDate) {
            dateFilter.$gte = filteredStartDate;
          }
          if (filteredEndDate) {
            dateFilter.$lte = filteredEndDate;
          }
        } else {
          if (startDate) {
            dateFilter.$gte = startDate;
          }
          if (endDate) {
            dateFilter.$lte = endDate;
          }
        }
      } else {
        const limitCandidate = parseInt(req.query.limit, 10);
        const pageCandidate = parseInt(req.query.page, 10);
        limit = limitCandidate > 0 ? limitCandidate : 5;
        page = pageCandidate > 0 ? pageCandidate : 1;
        skip = (page - 1) * limit;

        const normalizeRangeDate = (value, { endOfDay = false } = {}) => {
          if (!value) return null;
          const parsed = parseSaleDate(value);
          if (!parsed) return null;
          const normalized = new Date(parsed);
          normalized.setHours(0, 0, 0, 0);
          if (endOfDay) {
            normalized.setHours(23, 59, 59, 999);
          }
          return normalized;
        };

        const startDate = normalizeRangeDate(req.query.starting_date);
        const endDate = normalizeRangeDate(req.query.ending_date, {
          endOfDay: true,
        });

        // Apply session filtering if user has permission and dates are provided
        if (startDate || endDate) {
          const originalDateRange = {
            start_date: startDate || new Date(0),
            end_date: endDate || new Date(),
          };

          const filteredDateRange = await sessionFilterUtil.applySessionFilter(
            req,
            originalDateRange
          );

          // Use filtered dates
          const filteredStartDate = filteredDateRange.start_date;
          const filteredEndDate = filteredDateRange.end_date;

          if (filteredStartDate) {
            dateFilter.$gte = filteredStartDate;
          }
          if (filteredEndDate) {
            dateFilter.$lte = filteredEndDate;
          }
        } else {
          if (startDate) {
            dateFilter.$gte = startDate;
          }
          if (endDate) {
            dateFilter.$lte = endDate;
          }
        }
      }

      const { branchIds, error: branchError } = this.extractBranchObjectIds(req);
      if (branchError) {
        return this.error(res, branchError, 400);
      }

      const matchConditions = [
        {
          $or: [
            { branch: { $in: branchIds } },
            { branch_id: { $in: branchIds } },
            { branchId: { $in: branchIds } },
            { 'branch._id': { $in: branchIds } },
          ],
        },
        reportableSales(),
        { status: { $ne: SALE_STATUS.CANCELLED } },
      ];

      if (Object.keys(dateFilter).length) {
        matchConditions.push({
          $or: [
            { updatedAt: dateFilter },
            { createdAt: dateFilter },
            { updated_date: dateFilter },
            { date: dateFilter },
          ],
        });
      }

      const requestedCustomerId = normalizeToMongooseId(
        req.query.field_input || req.query.customer_id
      );
      if (requestedCustomerId) {
        matchConditions.push({
          $or: [
            { customer: requestedCustomerId },
            { customer_id: requestedCustomerId },
            { customerId: requestedCustomerId },
            { 'customer._id': requestedCustomerId },
          ],
        });
      }

      const match = matchConditions.length > 1 ? { $and: matchConditions } : matchConditions[0];

      const SaleModel = this.model || Sale;

      const { total, list: rawList } = await salesService.getCustomerSalesReportTableData(
        { match, skip, limit },
        { SaleModel }
      );

      const formatId = (value) => {
        if (!value && value !== 0) {
          return null;
        }
        if (typeof value === 'string') {
          return value;
        }
        if (value && typeof value === 'object' && value.toString) {
          return value.toString();
        }
        return String(value);
      };

      const list = rawList.map((entry) => ({
        customer_id: formatId(entry._id?.customer_id || null),
        customer_name: entry._id?.customer_name || '',
        customer_phone: entry._id?.customer_phone || '',
        sales_payment: roundToTwo(entry.sales_payment || 0),
        refund_payment: roundToTwo(entry.refund_payment || 0),
        sales_count: entry.sales_count || 0,
        sales_avg: roundToTwo(entry.sales_avg || 0),
      }));

      return this.success(
        res,
        {
          total,
          total_pages: Math.ceil(total / limit) || 0,
          current_page: page,
          per_page: limit,
          list,
        },
        'Customer sales report retrieved successfully'
      );
    } catch (error) {
      console.error('Error in customerSalesReportTable:', error);
      return this.error(res, 'Unable to load customer sales report. Please try again later.', 500, {
        error: error.message,
      });
    }
  }

  /**
   * Legacy endpoint: GET /sales/itemGraphicalReports
   * Returns top 5 selling items (quantity + amount string) for the date range.
   */
  async itemGraphicalReports(req, res) {
    try {
      if (!this.checkPermission('report', 'read', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      const statuses = [...GRAPH_ALLOWED_SALE_PROCESSES, 'FullReturn'];

      const { branchIds, error: branchError } = this.extractBranchObjectIds(req);
      if (branchError) {
        return this.error(res, branchError, 400);
      }

      let startDate;
      let endDate;

      if (req.reportParams && (req.reportParams.startDate || req.reportParams.endDate)) {
        startDate = req.reportParams.startDate || null;
        endDate = req.reportParams.endDate || null;
      } else {
        startDate = normalizeRangeDate(req.query.starting_date);
        endDate = normalizeRangeDate(req.query.ending_date, {
          endOfDay: true,
        });
      }

      // Apply session filtering if user has permission and dates are provided
      if (startDate || endDate) {
        const originalDateRange = {
          start_date: startDate || new Date(0),
          end_date: endDate || new Date(),
        };

        const filteredDateRange = await sessionFilterUtil.applySessionFilter(
          req,
          originalDateRange
        );

        // Use filtered dates
        startDate = filteredDateRange.start_date;
        endDate = filteredDateRange.end_date;
      }

      const dateFilter = {};
      if (startDate) {
        dateFilter.$gte = startDate;
      }
      if (endDate) {
        dateFilter.$lte = endDate;
      }

      const matchConditions = [
        {
          $or: [
            { branch: { $in: branchIds } },
            { branch_id: { $in: branchIds } },
            { branchId: { $in: branchIds } },
            { 'branch._id': { $in: branchIds } },
          ],
        },
        { ...reportableSales(statuses) },
        { status: { $ne: SALE_STATUS.CANCELLED } },
      ];

      if (Object.keys(dateFilter).length) {
        matchConditions.push({
          $or: [
            { updatedAt: dateFilter },
            { createdAt: dateFilter },
            { updated_date: dateFilter },
            { date: dateFilter },
          ],
        });
      }

      const match = matchConditions.length > 1 ? { $and: matchConditions } : matchConditions[0];

      const SaleModel = this.model || Sale;

      const results = await salesService.getItemGraphicalReportsData({ match }, { SaleModel });

      const currencySymbol =
        req.user?.settings?.currency_symbol ||
        req.user?.settings?.currency ||
        req.user?.branch?.currency ||
        req.user?.branch?.currency_type ||
        '₹';

      const formatted = results.map((entry) => {
        const total = roundToTwo(entry.total_amount || 0);
        const qty = roundToTwo(entry.total_qty || 0);
        return {
          name: entry._id || 'Unnamed Item',
          amount: `${currencySymbol} ${total.toFixed(2)} (Qty : ${qty})`,
        };
      });

      return this.success(res, formatted, 'Item graphical report retrieved successfully');
    } catch (error) {
      console.error('Error in itemGraphicalReports:', error);
      return this.error(res, 'Failed to load item graphical report. Please try again later.', 500);
    }
  }

  extractBranchObjectIds(req) {
    const parseBranchValue = (value) => {
      if (value === undefined || value === null || value === '') {
        return [];
      }
      if (Array.isArray(value)) {
        return value.flatMap((entry) => parseBranchValue(entry));
      }
      if (typeof value === 'object') {
        const candidates = [
          value.branch_id,
          value.branchId,
          value._id,
          value.id,
          value.$oid,
        ].filter(Boolean);
        return candidates.map((entry) => String(entry));
      }
      if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed) {
          return [];
        }
        if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || trimmed.includes(',')) {
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) {
              return parsed.flatMap((entry) => parseBranchValue(entry));
            }
          } catch {
            return trimmed
              .split(',')
              .map((entry) => entry.trim())
              .filter(Boolean);
          }
        }
        return [trimmed];
      }
      return [String(value)];
    };

    const branchInputs = [
      req?.query?.branch,
      req?.query?.['branch[]'],
      req?.query?.branch_id,
      req?.query?.branchId,
    ];

    let branchIds = branchInputs
      .flatMap((value) => parseBranchValue(value))
      .filter((value) => typeof value === 'string' && value.trim());

    if (!branchIds.length) {
      const fallbackBranch = resolveBranchId(req.user, req.session);
      if (fallbackBranch) {
        branchIds = [String(fallbackBranch)];
      }
    }

    const normalized = [...new Set(branchIds.map((id) => id.trim()).filter(Boolean))];

    if (!normalized.length) {
      return { branchIds: [], error: 'At least one branch id is required' };
    }

    const validBranchIds = normalized
      .filter((id) => mongoose.Types.ObjectId.isValid(id))
      .map((id) => new mongoose.Types.ObjectId(id));

    if (!validBranchIds.length) {
      return { branchIds: [], error: 'No valid branch ids provided' };
    }

    return { branchIds: validBranchIds };
  }

  async holdSale(req, res, next) {
    try {
      if (!this.checkPermission('sales', 'write', req.user)) {
        return this.error(res, 'You do not have permission to hold sales', 403);
      }

      const { customer_name: customerName, items } = req.body || {};

      if (!customerName || !customerName.trim()) {
        return this.error(res, ERROR_MESSAGES.CUSTOMER_NAME_REQUIRED, 400);
      }

      if (!Array.isArray(items) || items.length === 0) {
        return this.error(res, 'At least one item is required to put a sale on hold', 400);
      }

      return this.createOrHoldInternal(req, res, next, {
        processOverride: 'Hold',
        successMessage: SUCCESS_MESSAGES.SALE_HOLD_SUCCESS,
      });
    } catch (error) {
      return next(error);
    }
  }

  /**
   * Get user sales report table data
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async userReportTable(req, res) {
    try {
      if (!this.checkPermission('report', 'read', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      let options;
      let data;

      if (req.userReportParams && req.userReportParams.options && req.userReportParams.data) {
        options = req.userReportParams.options;
        data = req.userReportParams.data;

        // Apply session filtering if user has permission and dates are provided
        if (data.starting_date || data.ending_date) {
          const startDate = data.starting_date ? new Date(data.starting_date) : null;
          const endDate = data.ending_date ? new Date(data.ending_date) : null;

          const originalDateRange = {
            start_date: startDate || new Date(0),
            end_date: endDate || new Date(),
          };

          const filteredDateRange = await sessionFilterUtil.applySessionFilter(
            req,
            originalDateRange
          );

          // Update data with filtered dates
          data.starting_date = filteredDateRange.start_date;
          data.ending_date = filteredDateRange.end_date;
        } else {
        }
      } else {
        const limit = parseInt(req.query.limit, 10) > 0 ? parseInt(req.query.limit, 10) : 5;
        const page = parseInt(req.query.page, 10) > 0 ? parseInt(req.query.page, 10) : 1;
        options = { limit, page };

        const branches = req.query['branch[]'] || req.query.branch || [];
        data = {
          branchid: Array.isArray(branches) ? branches : [branches],
          starting_date: req.query.starting_date || '',
          ending_date: req.query.ending_date || '',
          user_id: req.query.field_input || '',
        };

        // Apply session filtering if user has permission and dates are provided
        if (data.starting_date || data.ending_date) {
          const startDate = data.starting_date ? new Date(data.starting_date) : null;
          const endDate = data.ending_date ? new Date(data.ending_date) : null;

          const originalDateRange = {
            start_date: startDate || new Date(0),
            end_date: endDate || new Date(),
          };

          const filteredDateRange = await sessionFilterUtil.applySessionFilter(
            req,
            originalDateRange
          );

          // Update data with filtered dates
          data.starting_date = filteredDateRange.start_date;
          data.ending_date = filteredDateRange.end_date;
        } else {
        }
      }

      const SaleModel = this.model || Sale;

      // Delegate to service wrapper so controller does not talk to model directly
      const result = await salesService.userReportPage(data, options, {
        SaleModel,
      });

      if (result.status === true) {
        // Model already returns properly formatted data, no need for mongoIDFilter
        const list = result.list || [];

        // Ensure pagination has proper values (no NaN)
        const pagination = result.pagination || {};
        const total = pagination.total || 0;
        // limit and page are const-declared inside an else block further up, so
        // they are not in scope here - this fell back to a ReferenceError
        // rather than to a default. options carries the same two values and
        // is declared in the enclosing scope.
        const currentLimit = pagination.limit || options?.limit || 5;
        const safePages = Math.max(Math.ceil(total / currentLimit), 1);

        // PHP format: flatten pagination to top level
        return this.success(
          res,
          {
            total,
            current_page: pagination.page || options?.page || 1,
            total_pages: safePages,
            per_page: currentLimit,
            list,
          },
          list.length > 0 ? SUCCESS_MESSAGES.GET_SUCCESSFULLY : SUCCESS_MESSAGES.NO_RECORDS_FOUND
        );
      } else {
        // Even on error, return empty list with PHP format
        return this.success(
          res,
          {
            total: 0,
            current_page: options.page,
            total_pages: 0,
            per_page: options.limit,
            list: [],
          },
          SUCCESS_MESSAGES.NO_RECORDS_FOUND
        );
      }
    } catch (error) {
      console.error('Error in SalesController.userReportTable:', error);
      return this.error(
        res,
        ERROR_MESSAGES.FAILED_TO_RETRIEVE_USER_SALES_REPORT_PREFIX + error.message,
        500
      );
    }
  }

  /**
   * Get user graphical reports data
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async userGraphicalReports(req, res) {
    try {
      if (!this.checkPermission('report', 'read', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      // Handle both 'branch' and 'branch[]' query params
      const branches = req.query['branch[]'] || req.query.branch || [];
      const data = {
        branchid: Array.isArray(branches) ? branches : [branches],
        starting_date: req.query.starting_date || '',
        ending_date: req.query.ending_date || '',
        user_id: req.query.field_input || '',
      };

      // Apply session filtering if user has permission and dates are provided
      if (data.starting_date || data.ending_date) {
        const startDate = data.starting_date ? new Date(data.starting_date) : null;
        const endDate = data.ending_date ? new Date(data.ending_date) : null;

        const originalDateRange = {
          start_date: startDate || new Date(0),
          end_date: endDate || new Date(),
        };

        const filteredDateRange = await sessionFilterUtil.applySessionFilter(
          req,
          originalDateRange
        );

        // Update data with filtered dates
        data.starting_date = filteredDateRange.start_date;
        data.ending_date = filteredDateRange.end_date;
      }

      const SaleModel = this.model || Sale;

      const result = await salesService.getUserGraphicalReports(data, {
        SaleModel,
      });

      if (result.status === true) {
        return this.success(res, result.data, result.message);
      } else {
        return this.error(res, result.message, 404, result.data);
      }
    } catch (error) {
      console.error('Error in SalesController.userGraphicalReports:', error);
      return this.error(
        res,
        ERROR_MESSAGES.FAILED_TO_RETRIEVE_USER_GRAPHICAL_REPORTS_PREFIX + error.message,
        500
      );
    }
  }

  /**
   * Get return sales report table data
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async returnSalesReportTable(req, res) {
    try {
      if (!this.checkPermission('report', 'read', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      let options;
      let data;

      if (
        req.branchPaginatedReportParams &&
        req.branchPaginatedReportParams.options &&
        req.branchPaginatedReportParams.data
      ) {
        ({ options, data } = req.branchPaginatedReportParams);
      } else {
        const limit = parseInt(req.query.limit, 10) > 0 ? parseInt(req.query.limit, 10) : 5;
        const page = parseInt(req.query.page, 10) > 0 ? parseInt(req.query.page, 10) : 1;
        options = { limit, page };

        const branches = req.query['branch[]'] || req.query.branch || [];
        data = {
          branchid: Array.isArray(branches) ? branches : [branches],
          starting_date: req.query.starting_date || '',
          ending_date: req.query.ending_date || '',
        };

        // Apply session filtering if user has permission and dates are provided
        if (data.starting_date || data.ending_date) {
          const startDate = data.starting_date ? new Date(data.starting_date) : null;
          const endDate = data.ending_date ? new Date(data.ending_date) : null;

          const originalDateRange = {
            start_date: startDate || new Date(0),
            end_date: endDate || new Date(),
          };

          const filteredDateRange = await sessionFilterUtil.applySessionFilter(
            req,
            originalDateRange
          );

          // Update data with filtered dates
          data.starting_date = filteredDateRange.start_date;
          data.ending_date = filteredDateRange.end_date;
        }
      }

      const SaleModel = this.model || Sale;

      const result = await salesService.returnSalesReportPage(data, options, {
        SaleModel,
      });
      return this.formatReportResponse(res, result, options);
    } catch (error) {
      console.error('Error in SalesController.returnSalesReportTable:', error);
      return this.error(
        res,
        ERROR_MESSAGES.FAILED_TO_RETRIEVE_RETURN_SALES_REPORT_PREFIX + error.message,
        500
      );
    }
  }

  /**
   * Get product based return details data
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async productBasedReturnDetails(req, res) {
    try {
      if (!this.checkPermission('report', 'read', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      const limit = parseInt(req.query.limit) > 0 ? parseInt(req.query.limit) : 5;
      const page = parseInt(req.query.page) > 0 ? parseInt(req.query.page) : 1;
      const options = { limit, page };

      const branches = req.query['branch[]'] || req.query.branch || [];
      const data = {
        branchid: Array.isArray(branches) ? branches : [branches],
        starting_date: req.query.starting_date || '',
        ending_date: req.query.ending_date || '',
      };

      const SaleModel = this.model || Sale;
      const result = await salesService.productBasedReportPage(data, options, {
        SaleModel,
      });

      if (result.status === true) {
        const pagination = result.pagination || {};
        const list = this.mongoIDFilter(result.list || []);
        const payload = {
          status: true,
          total: pagination.total || 0,
          current_page: pagination.page || page,
          total_pages:
            pagination.pages ||
            Math.max(Math.ceil((pagination.total || 0) / (pagination.limit || limit || 1)), 1),
          per_page: pagination.limit || limit,
          list,
        };

        return this.success(
          res,
          payload,
          list.length ? SUCCESS_MESSAGES.GET_SUCCESSFULLY : SUCCESS_MESSAGES.NO_RECORDS_FOUND
        );
      } else {
        return this.error(res, ERROR_MESSAGES.SALES_DETAILS_NOT_FOUND, 404, result);
      }
    } catch (error) {
      console.error('Error in SalesController.productBasedReturnDetails:', error);
      return this.error(
        res,
        ERROR_MESSAGES.FAILED_TO_RETRIEVE_PRODUCT_BASED_RETURN_DETAILS_PREFIX + error.message,
        500
      );
    }
  }

  /**
   * Filter MongoDB ObjectIDs to strings (similar to PHP MongoIDFilter)
   * @param {Array} data - Array of documents to filter
   * @returns {Array} - Filtered array with ObjectIDs converted to strings
   */
  mongoIDFilter(data) {
    if (!Array.isArray(data)) return data;

    const serializeValue = (value) => {
      if (value === null || value === undefined) {
        return value;
      }

      // Dates -> Mongo extended JSON
      if (value instanceof Date) {
        return {
          $date: {
            $numberLong: value.getTime().toString(),
          },
        };
      }

      // ObjectId-like instances
      if (
        value &&
        typeof value === 'object' &&
        value.constructor &&
        value.constructor.name === 'ObjectId' &&
        typeof value.toString === 'function'
      ) {
        return value.toString();
      }

      if (Array.isArray(value)) {
        return value.map((entry) => serializeValue(entry));
      }

      if (typeof value === 'object') {
        const output = {};
        Object.keys(value).forEach((key) => {
          if (key === '_id' && value[key] && typeof value[key].toString === 'function') {
            output[key] = value[key].toString();
          } else {
            output[key] = serializeValue(value[key]);
          }
        });
        return output;
      }

      return value;
    };

    return data.map((item) => serializeValue({ ...item }));
  }

  /**
   * Get pending sales report table data
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async pendingSalesReportTable(req, res) {
    try {
      if (!this.checkPermission('report', 'read', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      let options;
      let data;

      if (
        req.branchPaginatedReportParams &&
        req.branchPaginatedReportParams.options &&
        req.branchPaginatedReportParams.data
      ) {
        ({ options, data } = req.branchPaginatedReportParams);
      } else {
        const limit = parseInt(req.query.limit, 10) > 0 ? parseInt(req.query.limit, 10) : 5;
        const page = parseInt(req.query.page, 10) > 0 ? parseInt(req.query.page, 10) : 1;
        options = { limit, page };

        const branches = req.query['branch[]'] || req.query.branch || [];
        data = {
          branchid: Array.isArray(branches) ? branches : [branches],
          starting_date: req.query.starting_date || '',
          ending_date: req.query.ending_date || '',
        };

        // Apply session filtering if user has permission and dates are provided
        if (data.starting_date || data.ending_date) {
          const startDate = data.starting_date ? new Date(data.starting_date) : null;
          const endDate = data.ending_date ? new Date(data.ending_date) : null;

          const originalDateRange = {
            start_date: startDate || new Date(0),
            end_date: endDate || new Date(),
          };

          const filteredDateRange = await sessionFilterUtil.applySessionFilter(
            req,
            originalDateRange
          );

          // Update data with filtered dates
          data.starting_date = filteredDateRange.start_date;
          data.ending_date = filteredDateRange.end_date;
        }
      }

      const SaleModel = this.model || Sale;

      const result = await salesService.pendingSalesReportPage(data, options, {
        SaleModel,
      });
      return this.formatReportResponse(res, result, options);
    } catch (error) {
      console.error('Error in SalesController.pendingSalesReportTable:', error);
      return this.error(
        res,
        ERROR_MESSAGES.FAILED_TO_RETRIEVE_PENDING_SALES_REPORT_PREFIX + error.message,
        500
      );
    }
  }

  /**
   * Get pending customer report table data
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async pendingCustomerReportTable(req, res) {
    try {
      if (!this.checkPermission('report', 'read', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      let options;
      let data;

      if (
        req.branchPaginatedReportParams &&
        req.branchPaginatedReportParams.options &&
        req.branchPaginatedReportParams.data
      ) {
        ({ options, data } = req.branchPaginatedReportParams);
      } else {
        const limit = parseInt(req.query.limit, 10) > 0 ? parseInt(req.query.limit, 10) : 5;
        const page = parseInt(req.query.page, 10) > 0 ? parseInt(req.query.page, 10) : 1;
        options = { limit, page };

        const branches = req.query['branch[]'] || req.query.branch || [];
        data = {
          branchid: Array.isArray(branches) ? branches : [branches],
          starting_date: req.query.starting_date || '',
          ending_date: req.query.ending_date || '',
        };

        // Apply session filtering if user has permission and dates are provided
        if (data.starting_date || data.ending_date) {
          const startDate = data.starting_date ? new Date(data.starting_date) : null;
          const endDate = data.ending_date ? new Date(data.ending_date) : null;

          const originalDateRange = {
            start_date: startDate || new Date(0),
            end_date: endDate || new Date(),
          };

          const filteredDateRange = await sessionFilterUtil.applySessionFilter(
            req,
            originalDateRange
          );

          // Update data with filtered dates
          data.starting_date = filteredDateRange.start_date;
          data.ending_date = filteredDateRange.end_date;
        }
      }

      const SaleModel = this.model || Sale;

      const result = await salesService.pendingCustomerReportPage(data, options, { SaleModel });
      return this.formatReportResponse(res, result, options);
    } catch (error) {
      console.error('Error in SalesController.pendingCustomerReportTable:', error);
      return this.error(
        res,
        ERROR_MESSAGES.FAILED_TO_RETRIEVE_PENDING_CUSTOMER_REPORT_PREFIX + error.message,
        500
      );
    }
  }

  /**
   * Get tax sales report data
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async taxSalesReports(req, res) {
    try {
      if (!this.checkPermission('report', 'read', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      let data;

      if (req.branchReportParams && req.branchReportParams.data) {
        ({ data } = req.branchReportParams);
      } else {
        // Handle both 'branch' and 'branch[]' query params
        const branches = req.query['branch[]'] || req.query.branch || [];
        data = {
          branchid: Array.isArray(branches) ? branches : [branches],
          starting_date: req.query.starting_date || '',
          ending_date: req.query.ending_date || '',
        };

        // Apply session filtering if user has permission and dates are provided
        if (data.starting_date || data.ending_date) {
          const startDate = data.starting_date ? new Date(data.starting_date) : null;
          const endDate = data.ending_date ? new Date(data.ending_date) : null;

          const originalDateRange = {
            start_date: startDate || new Date(0),
            end_date: endDate || new Date(),
          };

          const filteredDateRange = await sessionFilterUtil.applySessionFilter(
            req,
            originalDateRange
          );

          // Update data with filtered dates
          data.starting_date = filteredDateRange.start_date;
          data.ending_date = filteredDateRange.end_date;
        }
      }

      const SaleModel = this.model || Sale;

      const result = await salesService.taxSalesReportPage(data, { SaleModel });

      if (result.status === true) {
        return this.success(res, result.data, result.message);
      } else {
        return this.error(res, result.message, 404, result.data);
      }
    } catch (error) {
      console.error('Error in SalesController.taxSalesReports:', error);
      return this.error(
        res,
        ERROR_MESSAGES.FAILED_TO_RETRIEVE_TAX_SALES_REPORT_PREFIX + error.message,
        500
      );
    }
  }

  /**
   * Get payment sales transaction report table data
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async paymentSalesTranscationReportTable(req, res) {
    try {
      if (!this.checkPermission('report', 'read', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      let options;
      let data;

      if (
        req.paymentReportParams &&
        req.paymentReportParams.options &&
        req.paymentReportParams.data
      ) {
        ({ options, data } = req.paymentReportParams);

        // Apply session filtering if user has permission and dates are provided
        if (data.starting_date || data.ending_date) {
          const startDate = data.starting_date ? new Date(data.starting_date) : null;
          const endDate = data.ending_date ? new Date(data.ending_date) : null;

          const originalDateRange = {
            start_date: startDate || new Date(0),
            end_date: endDate || new Date(),
          };

          const filteredDateRange = await sessionFilterUtil.applySessionFilter(
            req,
            originalDateRange
          );

          // Update data with filtered dates
          data.starting_date = filteredDateRange.start_date;
          data.ending_date = filteredDateRange.end_date;
        } else {
        }
      } else {
        const limit = parseInt(req.query.limit, 10) > 0 ? parseInt(req.query.limit, 10) : 5;
        const page = parseInt(req.query.page, 10) > 0 ? parseInt(req.query.page, 10) : 1;
        options = { limit, page };

        // Handle both 'branch' and 'branch[]' query params
        const branches = req.query['branch[]'] || req.query.branch || [];
        data = {
          branchid: Array.isArray(branches) ? branches : [branches],
          starting_date: req.query.starting_date || '',
          ending_date: req.query.ending_date || '',
          payment_mode: req.query.payment_mode || 'All',
        };

        // Apply session filtering if user has permission and dates are provided
        if (data.starting_date || data.ending_date) {
          const startDate = data.starting_date ? new Date(data.starting_date) : null;
          const endDate = data.ending_date ? new Date(data.ending_date) : null;

          const originalDateRange = {
            start_date: startDate || new Date(0),
            end_date: endDate || new Date(),
          };

          const filteredDateRange = await sessionFilterUtil.applySessionFilter(
            req,
            originalDateRange
          );

          // Update data with filtered dates
          data.starting_date = filteredDateRange.start_date;
          data.ending_date = filteredDateRange.end_date;
        } else {
        }
      }

      const SaleModel = this.model || Sale;

      const result = await salesService.paymentSalesTransactionReportPage(data, options, {
        SaleModel,
      });
      return this.formatReportResponse(res, result, options);
    } catch (error) {
      console.error('Error in SalesController.paymentSalesTranscationReportTable:', error);
      return this.error(
        res,
        'Failed to retrieve payment sales transaction report: ' + error.message,
        500
      );
    }
  }

  /**
   * Get payment sale type report data
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async paymentSaleTypeReport(req, res) {
    try {
      if (!this.checkPermission('report', 'read', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      let data;

      if (req.branchReportParams && req.branchReportParams.data) {
        ({ data } = req.branchReportParams);

        // Apply session filtering if user has permission and dates are provided
        if (data.starting_date || data.ending_date) {
          const startDate = data.starting_date ? new Date(data.starting_date) : null;
          const endDate = data.ending_date ? new Date(data.ending_date) : null;

          const originalDateRange = {
            start_date: startDate || new Date(0),
            end_date: endDate || new Date(),
          };

          const filteredDateRange = await sessionFilterUtil.applySessionFilter(
            req,
            originalDateRange
          );

          // Update data with filtered dates
          data.starting_date = filteredDateRange.start_date;
          data.ending_date = filteredDateRange.end_date;
        } else {
        }
      } else {
        // Handle both 'branch' and 'branch[]' query params
        const branches = req.query['branch[]'] || req.query.branch || [];
        data = {
          branchid: Array.isArray(branches) ? branches : [branches],
          starting_date: req.query.starting_date || '',
          ending_date: req.query.ending_date || '',
        };

        // Apply session filtering if user has permission and dates are provided
        if (data.starting_date || data.ending_date) {
          const startDate = data.starting_date ? new Date(data.starting_date) : null;
          const endDate = data.ending_date ? new Date(data.ending_date) : null;

          const originalDateRange = {
            start_date: startDate || new Date(0),
            end_date: endDate || new Date(),
          };

          const filteredDateRange = await sessionFilterUtil.applySessionFilter(
            req,
            originalDateRange
          );

          // Update data with filtered dates
          data.starting_date = filteredDateRange.start_date;
          data.ending_date = filteredDateRange.end_date;
        } else {
        }
      }

      const SaleModel = this.model || Sale;

      const result = await salesService.getPaymentSaleTypeReport(data, {
        SaleModel,
      });

      if (result.status === true) {
        return this.success(res, result.data, result.message);
      } else {
        return this.error(res, result.message, 404, result.data);
      }
    } catch (error) {
      console.error('Error in SalesController.paymentSaleTypeReport:', error);
      return this.error(
        res,
        ERROR_MESSAGES.FAILED_TO_RETRIEVE_PAYMENT_SALE_TYPE_REPORT_PREFIX + error.message,
        500
      );
    }
  }

  /**
   * Get payment return sales transaction report table data
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async paymentReturnSalesTranscationReportTable(req, res) {
    try {
      if (!this.checkPermission('report', 'read', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      let options;
      let data;

      if (
        req.paymentReportParams &&
        req.paymentReportParams.options &&
        req.paymentReportParams.data
      ) {
        ({ options, data } = req.paymentReportParams);
      } else {
        const limit = parseInt(req.query.limit, 10) > 0 ? parseInt(req.query.limit, 10) : 5;
        const page = parseInt(req.query.page, 10) > 0 ? parseInt(req.query.page, 10) : 1;
        options = { limit, page };

        // Handle both 'branch' and 'branch[]' query params
        const branches = req.query['branch[]'] || req.query.branch || [];
        data = {
          branchid: Array.isArray(branches) ? branches : [branches],
          starting_date: req.query.starting_date || '',
          ending_date: req.query.ending_date || '',
          payment_mode: req.query.payment_mode || 'All',
        };

        // Apply session filtering if user has permission and dates are provided
        if (data.starting_date || data.ending_date) {
          const startDate = data.starting_date ? new Date(data.starting_date) : null;
          const endDate = data.ending_date ? new Date(data.ending_date) : null;

          const originalDateRange = {
            start_date: startDate || new Date(0),
            end_date: endDate || new Date(),
          };

          const filteredDateRange = await sessionFilterUtil.applySessionFilter(
            req,
            originalDateRange
          );

          // Update data with filtered dates
          data.starting_date = filteredDateRange.start_date;
          data.ending_date = filteredDateRange.end_date;
        }
      }

      const SaleModel = this.model || Sale;

      const result = await salesService.paymentReturnSalesTranscationReportTable(data, options, {
        SaleModel,
      });
      return this.formatReportResponse(res, result, options);
    } catch (error) {
      console.error('Error in SalesController.paymentReturnSalesTranscationReportTable:', error);
      return this.error(
        res,
        'Failed to retrieve payment return sales transaction report: ' + error.message,
        500
      );
    }
  }

  /**
   * Get payment graphical reports data
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async paymentGraphicalReports(req, res) {
    try {
      if (!this.checkPermission('report', 'read', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      // Handle both 'branch' and 'branch[]' query params
      const branches = req.query['branch[]'] || req.query.branch || [];
      const data = {
        branchid: Array.isArray(branches) ? branches : [branches],
        starting_date: req.query.starting_date || '',
        ending_date: req.query.ending_date || '',
      };

      // Apply session filtering if user has permission and dates are provided
      if (data.starting_date || data.ending_date) {
        const startDate = data.starting_date ? new Date(data.starting_date) : null;
        const endDate = data.ending_date ? new Date(data.ending_date) : null;

        const originalDateRange = {
          start_date: startDate || new Date(0),
          end_date: endDate || new Date(),
        };

        const filteredDateRange = await sessionFilterUtil.applySessionFilter(
          req,
          originalDateRange
        );

        // Update data with filtered dates
        data.starting_date = filteredDateRange.start_date;
        data.ending_date = filteredDateRange.end_date;
      }

      const SaleModel = this.model || Sale;

      const result = await salesService.getPaymentGraphicalReports(data, {
        SaleModel,
      });

      if (result.status === true) {
        return this.success(res, result.data, result.message);
      } else {
        return this.error(res, result.message, 404, result.data);
      }
    } catch (error) {
      console.error('Error in SalesController.paymentGraphicalReports:', error);
      return this.error(
        res,
        ERROR_MESSAGES.FAILED_TO_RETRIEVE_PAYMENT_GRAPHICAL_REPORTS_PREFIX + error.message,
        500
      );
    }
  }

  /**
   * PHP: salesReceipt()
   * Send sales receipt via email
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async salesReceipt(req, res) {
    try {
      // Validate email
      const email = req.body.email || req.query.email;
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return this.error(res, ERROR_MESSAGES.VALID_EMAIL_REQUIRED, 400);
      }

      const saleId = req.body.sale_id || req.body.id || req.query.id;
      if (!saleId) {
        return this.error(res, ERROR_MESSAGES.SALE_ID_REQUIRED, 400);
      }

      const SaleModel = this.model || Sale;

      // Get sale details via service helper to keep DB access out of controller
      const sale = await salesService.getSaleForReceipt(saleId, { SaleModel });

      if (!sale) {
        return this.error(res, ERROR_MESSAGES.SALE_NOT_FOUND, 404);
      }

      // Shop SMTP first, platform chain otherwise (owner rule).
      const resolved = await shopTransportOf(req);
      const transporter = resolved.transporter;

      // Email content - the shared layout, not a bare <h2> (owner: "not
      // just unprofessional few text").
      const {
        brandFor,
        renderEmail,
        kvBlock,
        itemsTable,
        totalRow,
      } = require('../utils/email-layout');
      const brand = brandFor(resolved.branch || { branch_name: req.user?.branch_name });
      const currency = (resolved.branch && resolved.branch.currency) || '';
      const lines = (Array.isArray(sale.items) ? sale.items : []).map((it) => ({
        name: it.item_name || it.name || '',
        qty: it.item_quantity || it.quantity || '',
        price: Number(it.item_price ?? it.price ?? it.unit_price) || 0,
        total: Number(it.total_amount ?? it.total) || 0,
      }));
      const emailContent = {
        from: `${brand.shopName || brand.name} <${resolved.from}>`,
        to: email,
        subject: `Receipt ${sale.sales_id} from ${brand.shopName || brand.name}`,
        html: renderEmail({
          brand,
          title: 'Your receipt',
          preheader: `Receipt ${sale.sales_id} - thank you for your purchase`,
          greeting: sale.customer_name ? `Dear ${sale.customer_name},` : undefined,
          bodyHtml:
            kvBlock([
              ['Receipt #', sale.sales_id],
              ['Date', new Date(sale.date).toLocaleDateString()],
              ['Payment', sale.payment_mode],
            ]) +
            (lines.length ? itemsTable(lines, currency) : '') +
            totalRow('Total', Number(sale.items_total) || sale.items_total, currency),
          footerNote: 'Thank you for your business - we hope to see you again.',
        }),
      };

      try {
        await transporter.sendMail(emailContent);
        /* The dev fallback transport prints to console instead of
           delivering - say so rather than claiming a send. */
        if (!resolved.shopOwned && transporter.options && transporter.options.jsonTransport) {
          return this.error(res, 'Email is not configured on this server - nothing was sent', 503);
        }
        return this.success(res, { sent: true }, 'Receipt sent successfully');
      } catch (emailError) {
        console.error('Email error:', emailError);
        return this.error(
          res,
          ERROR_MESSAGES.FAILED_TO_SEND_EMAIL_PREFIX + emailError.message,
          500
        );
      }
    } catch (error) {
      console.error('Error in salesReceipt:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: getCustomerPrint()
   * Get customer print details for receipt/invoice
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async getCustomerPrint(req, res) {
    try {
      let salesId = req.query.customer_id || req.query.id || req.params.id;

      if (!salesId) {
        return this.error(res, ERROR_MESSAGES.SALES_ID_REQUIRED, 400);
      }

      // The customer receipt link (customersMailPrint.html?id=...) carries an
      // AES-encrypted id (matching PHP getCustomerPrintDetails). Decrypt it back
      // to the real Mongo ObjectId before lookup. A plain ObjectId is passed
      // through unchanged so direct calls still work.
      if (!mongoose.Types.ObjectId.isValid(salesId)) {
        try {
          const Encryption = require('../utils/encryption');
          const decrypted = Encryption.decryptId(salesId);
          if (decrypted) salesId = decrypted;
        } catch (e) {
          console.error('getCustomerPrint: failed to decrypt id:', e.message);
        }
      }

      const SaleModel = this.model || Sale;

      // Get sale with full details via service helper
      const sale = await salesService.getSaleForCustomerPrint(salesId, {
        SaleModel,
      });

      if (!sale) {
        return this.error(res, ERROR_MESSAGES.SALE_NOT_FOUND, 404);
      }

      // Format print details - must match PHP getCustomerPrintDetails() exactly,
      // because the frontend (customer_mail.js) reads these precise field names
      // and calls .toFixed()/loops on them. A missing field (e.g. sales_sub_total)
      // throws in the browser and blanks the whole receipt below the header.
      const moment = require('moment-timezone');
      const branch = sale.branch_id || {};
      const tz = branch.time_zone || 'Asia/Kolkata';
      const saleMoment = sale.date ? moment(sale.date).tz(tz) : null;
      const num = (v) => (v === undefined || v === null || v === '' ? 0 : parseFloat(v) || 0);

      const branchDetails = {
        branch_image: branch.logo,
        branch_name: branch.branch_name,
        branch_address: branch.store_address,
        branch_phone: branch.store_telephone,
        branch_email: branch.store_email,
        branch_currency: branch.currency_type,
      };

      const salesDetails = {
        sales_id: sale.sales_id,
        customer_name: sale.customer_name,
        customer_address: sale.customer_address,
        customer_phone: sale.customer_phone,
        customer_email: sale.customer_email,
        date: saleMoment ? saleMoment.format('DD-MMM-YYYY') : '',
        time: saleMoment ? saleMoment.format('hh:mm a') : '',
        payment_mode: sale.payment_mode,
        total_amount: num(sale.sales_total),
        sales_sub_total: num(sale.sales_sub_total),
        total_items: parseInt(sale.number_of_items, 10) || (sale.items || []).length,
        tax: num(sale.tax),
        discount: num(sale.discount),
        items: sale.items || [], // raw items, exactly as PHP returns $sale['items']
        payment_status: sale.payment_status,
        partial_balance: num(sale.partial_balance),
        payment_pending: num(sale.payment_pending),
        partial_check: sale.partial_check,
        gst: sale.gst,
        round_off: Math.round(num(sale.round_off) * 100) / 100,
      };

      const printDetails = { ...branchDetails, ...salesDetails };

      return this.success(res, printDetails, 'success');
    } catch (error) {
      console.error('Error in getCustomerPrint:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: salesPdf()
   * Generate PDF invoice for viewing/downloading
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async salesPdf(req, res) {
    try {
      if (!this.checkPermission('sales', 'read', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      const id = req.query?.id;
      if (!id) {
        return this.error(res, ERROR_MESSAGES.SALE_ID_IS_REQUIRED, 400);
      }

      const { generateInvoicePDF } = require('../utils/pdfGenerator');

      const SaleModel = this.model || Sale;

      // Get sale details via service helper
      const sale = await salesService.getSaleForPdf(id, { SaleModel });

      if (!sale) {
        return this.error(res, ERROR_MESSAGES.SALE_NOT_FOUND, 404);
      }

      // Get branch/store details via existing service helper
      const branchId = sale.branch || sale.branch_id || sale.branchId;
      const branch = branchId ? await salesService.getBranchById(branchId) : null;

      // Generate PDF using reusable utility
      generateInvoicePDF({
        data: sale,
        branch: branch,
        res: res,
        config: {
          title: 'Sales Invoice.',
          idField: 'sales_id',
          itemsField: 'items',
          customerField: 'customer',
          dateField: 'date',
        },
      });
    } catch (error) {
      console.error('Error in salesPdf:', error);
      return this.error(res, ERROR_MESSAGES.UNABLE_TO_GENERATE_PDF, 500, { error: error.message });
    }
  }

  /**
   * Permanent customer invoice link (Square study Q2, cloud edition): the
   * same invoice PDF, uploaded once to S3 under a 128-bit random key - the
   * key IS the secret, so the link is unguessable and never expires (the
   * owner's "anytime he can access" rules out presigned URLs). Idempotent:
   * a sale keeps ONE link for life; re-calling answers the stored key.
   * Degrades honestly when the server has no bucket configured.
   */
  async createInvoiceLink(req, res) {
    try {
      if (!this.checkPermission('sales', 'read', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }
      const { s3Config, getS3Client, publicUrlFor } = require('../utils/s3');
      if (!s3Config().bucket) {
        return this.error(res, 'Invoice links are not configured on this server', 503);
      }
      const id = req.params.id;
      if (!id) return this.error(res, ERROR_MESSAGES.SALE_ID_IS_REQUIRED, 400);

      const SaleModel = this.model || Sale;
      const sale = await salesService.getSaleForPdf(id, { SaleModel });
      if (!sale) return this.error(res, ERROR_MESSAGES.SALE_NOT_FOUND, 404);

      if (sale.invoice_key) {
        return this.success(res, { url: publicUrlFor(sale.invoice_key) }, 'Invoice link');
      }

      const branchId = sale.branch || sale.branch_id || sale.branchId;
      const branch = branchId ? await salesService.getBranchById(branchId) : null;

      /* Collect the PDF into a buffer - the generator writes to a response,
         so hand it a stream wearing a response's hat. */
      const { PassThrough } = require('stream');
      const { generateInvoicePDF } = require('../utils/pdfGenerator');
      const sink = new PassThrough();
      sink.setHeader = () => {};
      const chunks = [];
      sink.on('data', (c) => chunks.push(c));
      const done = new Promise((resolve, reject) => {
        sink.on('end', resolve);
        sink.on('error', reject);
      });
      generateInvoicePDF({
        data: sale,
        branch: branch,
        res: sink,
        config: {
          title: 'Sales Invoice.',
          idField: 'sales_id',
          itemsField: 'items',
          customerField: 'customer',
          dateField: 'date',
        },
      });
      await done;
      const pdfBuffer = Buffer.concat(chunks);

      const crypto = require('crypto');
      /*
       * i/<code>, nothing else (owner: "link can make short"). The key IS
       * the secret and the whole path a customer sees - 12 url-safe chars
       * carry 72 random bits, and behind the short domain the link reads
       * https://xbill.in/i/AbC9xYz12Qw3. No folders: the DB holds the key
       * per sale, and a path that organises nothing for anyone reading it
       * only makes the message longer. No .pdf either - the object's
       * content type renders it. Old invoices/... keys stay served.
       */
      /* One short domain for EVERY instance (owner): each non-production
       * instance namespaces its keys with SHARE_LINK_PREFIX (demo: 'd/'),
       * and CloudFront routes each prefix to that instance's bucket. */
      const key = `${process.env.SHARE_LINK_PREFIX || ''}i/${crypto.randomBytes(9).toString('base64url')}`;

      const { PutObjectCommand } = require('@aws-sdk/client-s3');
      await getS3Client().send(
        new PutObjectCommand({
          Bucket: s3Config().bucket,
          Key: key,
          Body: pdfBuffer,
          ContentType: 'application/pdf',
          // The short key has no extension, so the object names its own
          // download - the browser renders inline and saves a real .pdf.
          ContentDisposition: `inline; filename="invoice-${String(sale.sales_id || 'invoice').replace(/[^\w.-]/g, '_')}.pdf"`,
        })
      );

      await SaleModel.updateOne({ _id: sale._id }, { $set: { invoice_key: key } });
      return this.success(res, { url: publicUrlFor(key) }, 'Invoice link created');
    } catch (error) {
      console.error('Error in createInvoiceLink:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: salesMailPdf()
   * Generate PDF invoice and email to customer
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async salesMailPdf(req, res) {
    try {
      const salesId = req.query.customer_id || req.query.id;
      const email = req.query.email || req.body.email;

      if (!salesId) {
        return this.error(res, ERROR_MESSAGES.SALES_ID_REQUIRED, 400);
      }

      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return this.error(res, ERROR_MESSAGES.VALID_EMAIL_REQUIRED, 400);
      }

      const SaleModel = this.model || Sale;

      // Get sale details (same shape as getCustomerPrint) via service helper
      const sale = await salesService.getSaleForCustomerPrint(salesId, {
        SaleModel,
      });

      if (!sale) {
        return this.error(res, ERROR_MESSAGES.SALE_NOT_FOUND, 404);
      }

      // Generate PDF
      const PDFDocument = require('pdfkit');
      const doc = new PDFDocument({ size: 'A4', margin: 50 });

      // Create PDF buffer
      const chunks = [];
      doc.on('data', (chunk) => chunks.push(chunk));

      doc.on('end', async () => {
        const pdfBuffer = Buffer.concat(chunks);

        // Shop SMTP first, platform chain otherwise (owner rule).
        const resolved = await shopTransportOf(req);
        const transporter = resolved.transporter;

        try {
          const { brandFor, renderEmail, kvBlock } = require('../utils/email-layout');
          const brand = brandFor(resolved.branch || { branch_name: req.user?.branch_name });
          await transporter.sendMail({
            from: `${brand.shopName || brand.name} <${resolved.from}>`,
            to: email,
            subject: `Invoice ${sale.sales_id} from ${brand.shopName || brand.name}`,
            html: renderEmail({
              brand,
              title: 'Your invoice',
              preheader: `Invoice ${sale.sales_id} attached as PDF`,
              greeting: sale.customer_name ? `Dear ${sale.customer_name},` : undefined,
              bodyHtml:
                '<p style="margin:0 0 12px;font-size:13.5px;color:#3a4459;">' +
                'Please find your invoice attached as a PDF.</p>' +
                kvBlock([
                  ['Invoice #', sale.sales_id],
                  ['Amount', sale.items_total],
                ]),
              footerNote: 'Thank you for your business!',
            }),
            attachments: [
              {
                filename: `invoice-${sale.sales_id}.pdf`,
                content: pdfBuffer,
                contentType: 'application/pdf',
              },
            ],
          });

          if (!resolved.shopOwned && transporter.options && transporter.options.jsonTransport) {
            return this.error(
              res,
              'Email is not configured on this server - nothing was sent',
              503
            );
          }
          return this.success(res, { sent: true, email }, 'PDF invoice emailed successfully');
        } catch (emailError) {
          console.error('Email error:', emailError);
          return this.error(
            res,
            ERROR_MESSAGES.FAILED_TO_SEND_EMAIL_PREFIX + emailError.message,
            500
          );
        }
      });

      // Generate PDF content
      doc.fontSize(20).text('INVOICE', { align: 'center' });
      doc.moveDown();

      // Branch details
      if (sale.branch_id) {
        doc.fontSize(10);
        doc.text(sale.branch_id.branch_name || 'Store Name');
        doc.text(sale.branch_id.store_address || '');
        doc.text(sale.branch_id.store_telephone || '');
      }
      doc.moveDown();

      // Invoice details
      doc.fontSize(12);
      doc.text(`Invoice #: ${sale.sales_id}`);
      doc.text(`Date: ${new Date(sale.date).toLocaleDateString()}`);
      doc.text(`Customer: ${sale.customer_name}`);
      doc.moveDown();

      // Items table header
      doc.fontSize(10);
      let y = doc.y;
      doc.text('Item', 50, y);
      doc.text('Qty', 250, y);
      doc.text('Price', 350, y);
      doc.text('Total', 450, y);
      doc.moveDown();

      // Older sales and partially populated legacy item records can omit
      // quantity/price fields. An emailed invoice must not crash while
      // formatting a missing value; normalize display numbers without
      // changing the stored sale or its payment calculations.
      const invoiceNumber = (value) => {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : 0;
      };
      const invoiceItems = Array.isArray(sale.items) ? sale.items : [];
      let calculatedSubtotal = 0;
      invoiceItems.forEach((item) => {
        const quantity = invoiceNumber(item && (item.quantity ?? item.item_quantity));
        const price = invoiceNumber(item && (item.price ?? item.item_price));
        const lineTotal = invoiceNumber(item && item.total_amount) || quantity * price;
        calculatedSubtotal += lineTotal;
        y = doc.y;
        doc.text(String((item && item.item_name) || 'Item'), 50, y);
        doc.text(String(quantity), 250, y);
        doc.text(price.toFixed(2), 350, y);
        doc.text(lineTotal.toFixed(2), 450, y);
        doc.moveDown();
      });

      // Totals: use available saved totals, falling back to the item sum.
      doc.moveDown();
      doc.fontSize(12);
      const subtotal = invoiceNumber(sale.subtotal) || calculatedSubtotal;
      const discount = invoiceNumber(sale.discount);
      const tax = invoiceNumber(sale.tax);
      const total = invoiceNumber(sale.items_total) || Math.max(0, subtotal - discount + tax);
      if (subtotal) doc.text(`Subtotal: ${subtotal.toFixed(2)}`, { align: 'right' });
      if (discount) doc.text(`Discount: ${discount.toFixed(2)}`, { align: 'right' });
      if (tax) doc.text(`Tax: ${tax.toFixed(2)}`, { align: 'right' });
      doc.text(`Total: ${total.toFixed(2)}`, { align: 'right' });

      // Footer
      doc.moveDown(2);
      doc.fontSize(10);
      doc.text('Thank you for your business!', { align: 'center' });

      // Finalize PDF
      doc.end();
    } catch (error) {
      console.error('Error in salesMailPdf:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: returnSales()
   * Process sales return
   */
  async returnSales(req, res) {
    try {
      const userAccess = req.user?.access?.sales?.write;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      // Refund enforcement (mirrors the void gate). Require a valid manager
      // approval token when this user can't refund on their own; fails open for
      // unconfigured users so existing tills keep working.
      if (!canPos(req.user, 'refund')) {
        const approved = isApprovedFor(
          req.body && req.body.approval_token,
          'refund',
          req.user && req.user._id
        );
        if (!approved) {
          return this.error(res, 'A refund needs manager approval', 403);
        }
      }

      await this.ensureContext(req);

      const data = req.body;
      const SaleModel = this.model || Sale;
      const result = await salesService.returnSalesOrder(data, {
        SaleModel,
        deviceId: getRequestDeviceId(req),
      });

      if (result.status === true) {
        const returnedItems = Array.isArray(result.data?.returned_items)
          ? result.data.returned_items
          : [];
        const refundAmount = auditNumber(result.data?.return_amount);
        const refundReason =
          result.data?.refund_reason ||
          data.reason ||
          data.sales_description ||
          data.payment_description ||
          '';
        const auditSaleId =
          data.sales_id ||
          data.id ||
          data.sale_id ||
          data.sales_document_id ||
          result.data?.sale_id ||
          '';

        await writeSaleAudit(
          req,
          'refund',
          auditSaleId,
          `Refund processed${result.data?.return_id ? ` (${result.data.return_id})` : ''}`,
          {
            return_id: result.data?.return_id || '',
            amount: refundAmount,
            reason: refundReason,
            items: returnedItems,
          }
        );

        return this.success(res, result.data, SUCCESS_MESSAGES.RETURN_SALES_UPDATED_SUCCESSFULLY);
      } else {
        return this.error(res, result.message, result.statusCode || 404);
      }
    } catch (error) {
      console.error('Error in returnSales:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: exportSales()
   * Export sales data
   */
  async exportSales(req, res) {
    try {
      const userAccess = req.user?.access?.sales?.read;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      await this.ensureContext(req);

      // Frontend sends JSON.stringify(selectedTableRow) which is an array: ["id1", "id2", "id3"]
      // Express body-parser with application/json parses this into req.body as an array
      let ids;

      if (req.method === 'POST') {
        // Check if body is array FIRST (most common case from frontend)
        if (Array.isArray(req.body)) {
          ids = req.body;
        } else if (req.body?.data) {
          ids = Array.isArray(req.body.data) ? req.body.data : [req.body.data];
        } else if (typeof req.body === 'string') {
          // In case body-parser didn't parse it
          try {
            ids = JSON.parse(req.body);
          } catch (e) {
            ids = req.body;
          }
        } else if (req.body && typeof req.body === 'object') {
          // Body is an object but not array - might be single ID or wrapped format
          const keys = Object.keys(req.body);
          if (keys.length > 0) {
            // Try to extract IDs from object values
            ids = Object.values(req.body);
          } else {
            ids = [];
          }
        } else {
          ids = [];
        }
      } else if (req.method === 'GET' && req.query) {
        // GET: parse from query params
        if (req.query.data) {
          try {
            ids = typeof req.query.data === 'string' ? JSON.parse(req.query.data) : req.query.data;
          } catch (e) {
            ids = req.query.data;
          }
        } else if (req.query.ids) {
          try {
            ids = typeof req.query.ids === 'string' ? JSON.parse(req.query.ids) : req.query.ids;
          } catch (e) {
            ids = req.query.ids;
          }
        }
      }

      if (!ids || (Array.isArray(ids) && ids.length === 0)) {
        return this.error(res, ERROR_MESSAGES.NO_SALES_IDS_FOR_EXPORT, 400);
      }

      const SaleModel = this.model || Sale;
      const result = await salesService.exportSalesOrder(ids, { SaleModel });

      if (result.status === true) {
        // Frontend expects an array of objects and generates CSV client-side.
        return this.success(res, result.data, SUCCESS_MESSAGES.SALES_EXPORTED);
      }

      return this.error(res, ERROR_MESSAGES.SALES_EXPORTED_UNSUCCESSFULLY, 404);
    } catch (error) {
      console.error('Error in exportSales:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: getDataChanges()
   * Get data changes for synchronization
   */
  async getDataChanges(req, res) {
    try {
      const from = req.query.from || '';
      const SaleModel = this.model || Sale;
      const result = await salesService.getSalesDataChanges(from, { SaleModel });

      if (result.status === true) {
        return this.success(res, result.data, SUCCESS_MESSAGES.CHANGES_RETRIEVED);
      } else {
        return res.status(200).json({
          type: 'error',
          message: ERROR_MESSAGES.NOT_VALID_INPUT,
          data: result.data,
        });
      }
    } catch (error) {
      console.error('Error in getDataChanges:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: getReturnSalesDetails()
   * Get return sales details
   */
  async getReturnSalesDetails(req, res) {
    try {
      const userAccess = req.user?.access?.sales?.read;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      await this.ensureContext(req);

      const salesId = req.query.id;
      const SaleModel = this.model || Sale;
      const result = await salesService.getReturnSalesDetails(salesId, {
        SaleModel,
      });

      if (result.status === true) {
        return this.success(res, result.data, result.message);
      } else {
        return this.error(res, result.message, 404);
      }
    } catch (error) {
      console.error('Error in getReturnSalesDetails:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: returnPrintDetails()
   * Get return print details
   */
  async returnPrintDetails(req, res) {
    try {
      await this.ensureContext(req);

      const id = req.query.id;
      const SaleModel = this.model || Sale;
      const result = await salesService.getReturnPrintDetails(id, { SaleModel });

      if (result.status === true) {
        return this.success(res, result.data, result.message);
      } else {
        return this.error(res, result.message, 404);
      }
    } catch (error) {
      console.error('Error in returnPrintDetails:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: getSalesAjaxList()
   * Get sales list for autocomplete
   */
  async getSalesAjaxList(req, res) {
    try {
      const query = req.query.query || '';
      const SaleModel = this.model || Sale;
      const result = await salesService.getSalesAjaxList(query, { SaleModel });

      if (result.status === true) {
        return res.status(200).json({
          query: query,
          suggestions: result.data,
        });
      } else {
        return this.error(res, ERROR_MESSAGES.SALES_NOT_FOUND_ALT, 404);
      }
    } catch (error) {
      console.error('Error in getSalesAjaxList:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: getSaleQtyDetail()
   * Get sale quantity detail
   */
  async getSaleQtyDetail(req, res) {
    try {
      const id = req.query.sale_id;
      if (!id) {
        return this.error(res, ERROR_MESSAGES.SALE_ID_REQUIRED_CAP, 400);
      }

      const userAccess = req.user?.access?.sales?.read;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      const SaleModel = this.model || Sale;
      const result = await salesService.getSaleQtyDetail(id, { SaleModel });

      if (result.status === true) {
        return this.success(res, result.data, result.message);
      } else {
        return this.error(res, result.message, 404);
      }
    } catch (error) {
      console.error('Error in getSaleQtyDetail:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: ServerStatus()
   * Server status check
   */
  async ServerStatus(req, res) {
    return res.status(200).json({
      type: 'success',
      message: SUCCESS_MESSAGES.SERVER_IS_RUNNING,
      data: true,
    });
  }

  /**
   * PHP: customerSaleDetails()
   * Get customer sale details
   */
  async customerSaleDetails(req, res) {
    try {
      const limit = parseInt(req.query.limit) > 0 ? parseInt(req.query.limit) : 5;
      const page = parseInt(req.query.page) > 0 ? parseInt(req.query.page) : 1;
      const options = { limit, page, sort: { _id: 1 } };

      // Legacy frontend sends branch as `branch[]=`; newer code may send `branch` or `branch_id`
      const branchParam =
        req.query.branch ||
        req.query['branch[]'] ||
        req.query.branch_id ||
        req.query['branch_id[]'] ||
        null;

      const branchIds = Array.isArray(branchParam) ? branchParam : branchParam ? [branchParam] : [];

      const data = {
        customer_id: req.query.customer_id,
        branchid: branchIds,
      };

      const userAccess = req.user?.access?.report?.read;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      const SaleModel = this.model || Sale;
      const result = await salesService.customerSaleDetailsPage(data, options, { SaleModel });

      if (result.status === true) {
        // PHP line 2767-2768: Apply MongoIDFilter + MongoDateFilter
        if (result.data?.table?.data?.list) {
          result.data.table.data.list = this.mongoDateFilter(result.data.table.data.list);
        }
        return this.success(res, result.data, result.message);
      } else {
        // Preserve model message when available for easier debugging
        const message = result.message || ERROR_MESSAGES.DETAILS_NOT_FOUND;
        return this.error(res, message, 404);
      }
    } catch (error) {
      console.error('Error in customerSaleDetails:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: customerCategorySaleDetails()
   * Get customer category sale details
   */
  async customerCategorySaleDetails(req, res) {
    try {
      const limit = parseInt(req.query.limit) > 0 ? parseInt(req.query.limit) : 5;
      const page = parseInt(req.query.page) > 0 ? parseInt(req.query.page) : 1;
      const options = { limit, page, sort: { _id: 1 } };

      // Handle both 'branch' and 'branch[]' query params
      const branches = req.query['branch[]'] || req.query.branch || [];
      const data = {
        category_id: req.query.category_id,
        branchid: Array.isArray(branches) ? branches : [branches],
      };

      const userAccess = req.user?.access?.report?.read;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      const SaleModel = this.model || Sale;
      const result = await salesService.customerCategorySaleDetailsPage(data, options, {
        SaleModel,
      });

      if (result.status === true) {
        return this.success(res, result.data, result.message);
      } else {
        return this.error(res, ERROR_MESSAGES.DETAILS_NOT_FOUND, 404);
      }
    } catch (error) {
      console.error('Error in customerCategorySaleDetails:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: itemSaleDetails()
   * Get item sale details
   */
  async itemSaleDetails(req, res) {
    try {
      const limit = parseInt(req.query.limit) > 0 ? parseInt(req.query.limit) : 5;
      const page = parseInt(req.query.page) > 0 ? parseInt(req.query.page) : 1;
      const options = { limit, page, sort: { _id: 1 } };

      // Handle both 'branch' and 'branch[]' query params
      const branches = req.query['branch[]'] || req.query.branch || [];
      const data = {
        item_id: req.query.item_id,
        branchid: Array.isArray(branches) ? branches : [branches],
      };

      const userAccess = req.user?.access?.report?.read;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      const SaleModel = this.model || Sale;
      const result = await salesService.itemSaleDetailsPage(data, options, {
        SaleModel,
      });

      if (result.status === true) {
        // Normalize string_date for frontend Item Details Activities table,
        // similar to categorySaleDetails. Use the stored sale date when
        // available instead of any fallback/current time.
        if (result.data?.table?.data?.list) {
          result.data.table.data.list = result.data.table.data.list.map((sale) => {
            const saleDate = sale.date || sale.updated_date || new Date();
            const dateObj = saleDate instanceof Date ? saleDate : new Date(saleDate);

            const month = String(dateObj.getMonth() + 1).padStart(2, '0');
            const day = String(dateObj.getDate()).padStart(2, '0');
            const year = dateObj.getFullYear();
            let hours = dateObj.getHours();
            const minutes = String(dateObj.getMinutes()).padStart(2, '0');
            const ampm = hours >= 12 ? 'pm' : 'am';
            hours = hours % 12 || 12;

            return {
              ...sale,
              string_date: `${month}/${day}/${year} ${String(hours).padStart(2, '0')}:${minutes} ${ampm}`,
            };
          });
        }
        return this.success(res, result.data, result.message);
      } else {
        return this.error(res, ERROR_MESSAGES.DETAILS_NOT_FOUND, 404);
      }
    } catch (error) {
      console.error('Error in itemSaleDetails:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: categorySaleDetails()
   * Get category sale details
   */
  async categorySaleDetails(req, res) {
    try {
      const limit = parseInt(req.query.limit) > 0 ? parseInt(req.query.limit) : 5;
      const page = parseInt(req.query.page) > 0 ? parseInt(req.query.page) : 1;
      const options = { limit, page, sort: { _id: 1 } };

      // Handle both 'branch' and 'branch[]' query params
      const branches = req.query['branch[]'] || req.query.branch || [];
      const data = {
        category_id: req.query.category_id,
        branchid: Array.isArray(branches) ? branches : [branches],
      };

      const userAccess = req.user?.access?.report?.read;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      const SaleModel = this.model || Sale;
      const result = await salesService.categorySaleDetailsPage(data, options, { SaleModel });

      if (result.status === true) {
        // Format the list dates to use stored date instead of current time
        if (result.data?.table?.data?.list) {
          result.data.table.data.list = result.data.table.data.list.map((sale) => {
            const saleDate = sale.date || sale.updated_date || new Date();
            const dateObj = saleDate instanceof Date ? saleDate : new Date(saleDate);

            // Format as MM/DD/YYYY HH:mm am/pm
            const month = String(dateObj.getMonth() + 1).padStart(2, '0');
            const day = String(dateObj.getDate()).padStart(2, '0');
            const year = dateObj.getFullYear();
            let hours = dateObj.getHours();
            const minutes = String(dateObj.getMinutes()).padStart(2, '0');
            const ampm = hours >= 12 ? 'pm' : 'am';
            hours = hours % 12 || 12;

            return {
              ...sale,
              string_date: `${month}/${day}/${year} ${String(hours).padStart(2, '0')}:${minutes} ${ampm}`,
            };
          });
        }

        return this.success(res, result.data, result.message);
      } else {
        return this.error(res, ERROR_MESSAGES.DETAILS_NOT_FOUND, 404);
      }
    } catch (error) {
      console.error('Error in categorySaleDetails:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: userSalesDetails()
   * Get user sales details
   */
  async userSalesDetails(req, res) {
    try {
      // PHP lines 2839-2843: Parse limit, page, and data
      const limit = parseInt(req.query.limit) > 0 ? parseInt(req.query.limit) : 5;
      const page = parseInt(req.query.page) > 0 ? parseInt(req.query.page) : 1;
      const options = {
        limit,
        page,
        license: req.user.license,
      };

      // Ensure branch is an array - handle both branch[] and branch formats
      let branchArray = [];

      // Check for branch[] format (e.g., branch[]=id1&branch[]=id2)
      if (req.query['branch[]']) {
        branchArray = Array.isArray(req.query['branch[]'])
          ? req.query['branch[]']
          : [req.query['branch[]']];
      }
      // Check for branch format (e.g., branch=id1 or branch=id1,id2)
      else if (req.query.branch) {
        branchArray = Array.isArray(req.query.branch) ? req.query.branch : [req.query.branch];
      }

      const data = {
        user_id: req.query.user_id,
        branchid: branchArray,
      };

      // PHP line 2844-2845: Check permission
      const userAccess = req.user?.access?.report?.read;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      // PHP line 2846: Call model method
      const SaleModel = this.model || Sale;
      const result = await salesService.userSalesDetailsPage(data, options, { SaleModel });

      // PHP lines 2847-2850: Apply filters and return success
      if (result.status === true) {
        // PHP line 2848: Apply MongoIDFilter
        if (result.data?.table?.data?.list) {
          result.data.table.data.list = this.mongoIDFilter(result.data.table.data.list);
          // PHP line 2849: Apply MongoDateFilter
          result.data.table.data.list = this.mongoDateFilter(result.data.table.data.list);
        }
        return this.success(res, result.data, result.message, 200);
      } else {
        // PHP line 2852: Return error
        return this.error(res, ERROR_MESSAGES.DETAILS_NOT_FOUND, 404, result.data);
      }
    } catch (error) {
      console.error('Error in userSalesDetails:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: pendingProductDetails()
   * Get pending product details
   */
  async pendingProductDetails(req, res) {
    try {
      const limit = parseInt(req.query.limit) > 0 ? parseInt(req.query.limit) : 5;
      const page = parseInt(req.query.page) > 0 ? parseInt(req.query.page) : 1;
      const options = { limit, page };

      // Handle both 'branch' and 'branch[]' query params
      const branches = req.query['branch[]'] || req.query.branch || [];
      const data = {
        branchid: Array.isArray(branches) ? branches : [branches],
        sales_id: req.query.sales_id,
      };

      const userAccess = req.user?.access?.report?.read;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      const SaleModel = this.model || Sale;
      const response = await salesService.pendingProductReportPage(data, options, { SaleModel });

      if (response.status === true) {
        const { status: _ignoredStatus, ...payload } = response;
        return this.success(res, payload, SUCCESS_MESSAGES.GET_SUCCESSFULLY, 200);
      } else {
        return this.error(res, ERROR_MESSAGES.SALES_DETAILS_NOT_FOUND, 404);
      }
    } catch (error) {
      console.error('Error in pendingProductDetails:', error);
      return this.error(res, error.message, 500);
    }
  }
  async gstOneReportTable(req, res) {
    try {
      const userAccess = req.user?.access?.report?.read;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      // Prefer context prepared by middleware; fall back to legacy inline logic
      let data = req.gstOneReportParams?.data;

      if (!data) {
        // Get branch_id from session (selectedBranchId or branch_id)
        let branchId = req.session?.selectedBranchId || req.session?.branch_id;
        if (!branchId && req.user?.branch_access && req.user.branch_access.length > 0) {
          branchId = req.user.branch_access[0].branch_id;
        }

        // Get branch details for branch_state via service helper
        let branchState = '';
        if (branchId) {
          const branch = await salesService.getBranchById(branchId);
          if (branch) {
            branchState = branch.store_state || branch.state || '';
          }
        }

        data = {
          starting_date: req.query.starting_date,
          ending_date: req.query.ending_date,
          branch_id: branchId,
          license: req.user?.license,
          branch_state: branchState,
        };
      }

      const SaleModel = this.model || Sale;
      const response = await salesService.gstOneReportPage(data, { SaleModel });

      if (response.status === true) {
        return this.success(res, response.data, SUCCESS_MESSAGES.GET_SUCCESSFULLY);
      } else {
        return this.error(res, response.message || ERROR_MESSAGES.SALES_DETAILS_NOT_FOUND, 404);
      }
    } catch (error) {
      console.error('Error in gstOneReportTable:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: gstThreeReportTable()
   * Get GST-3 report
   */
  async gstThreeReportTable(req, res) {
    try {
      const userAccess = req.user?.access?.report?.read;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      // Prefer context prepared by middleware; fall back to session-based logic
      let data = req.gstThreeReportParams?.data;

      if (!data) {
        data = {
          starting_date: req.query.starting_date,
          ending_date: req.query.ending_date,
          branch_id: req.session?.branch_id,
          license: req.user?.license,
          branch_state: req.session?.branch_state,
        };
      }

      const SaleModel = this.model || Sale;
      const response = await salesService.gstThreeReportPage(data, {
        SaleModel,
      });

      if (response.status === true) {
        return this.success(res, response.data, SUCCESS_MESSAGES.GET_SUCCESSFULLY);
      } else {
        return this.error(res, ERROR_MESSAGES.SALES_DETAILS_NOT_FOUND, 404);
      }
    } catch (error) {
      console.error('Error in gstThreeReportTable:', error);
      return this.error(res, error.message, 500);
    }
  }

  /*
   * The Tax Payable view (PURCHASE_TAX_PLAN P4): months of output vs input
   * tax and the net owed per head, credits applied in the statutory order.
   */
  async taxPayable(req, res) {
    try {
      if (req.user?.access?.report?.read !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }
      const data = {
        starting_date: req.query.starting_date,
        ending_date: req.query.ending_date,
        branch_id: req.session?.branch_id,
        license: req.user?.license,
      };
      const response = await salesService.taxPayablePage(data);
      if (response.status === true) {
        return this.success(res, response.data, SUCCESS_MESSAGES.GET_SUCCESSFULLY);
      }
      return this.error(res, response.message || ERROR_MESSAGES.SALES_DETAILS_NOT_FOUND, 404);
    } catch (error) {
      console.error('Error in taxPayable:', error);
      return this.error(res, error.message, 500);
    }
  }

  /* The purchase register beneath it - the accountant's working paper. */
  async taxPayableRegister(req, res) {
    try {
      if (req.user?.access?.report?.read !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }
      const data = {
        starting_date: req.query.starting_date,
        ending_date: req.query.ending_date,
        branch_id: req.session?.branch_id,
        license: req.user?.license,
      };
      const response = await salesService.taxPayableRegisterPage(data);
      if (response.status === true) {
        return this.success(res, response.data, SUCCESS_MESSAGES.GET_SUCCESSFULLY);
      }
      return this.error(res, response.message || ERROR_MESSAGES.SALES_DETAILS_NOT_FOUND, 404);
    } catch (error) {
      console.error('Error in taxPayableRegister:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: gstOneReportTableJson()
   * Get GST-1 report as JSON
   */
  async gstOneReportTableJson(req, res) {
    try {
      const userAccess = req.user?.access?.report?.read;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      // Prefer context prepared by middleware; fall back to legacy inline logic
      let data = req.gstOneReportParams?.data;

      if (!data) {
        // Get branch_id from session (selectedBranchId or branch_id)
        let branchId = req.session?.selectedBranchId || req.session?.branch_id;
        if (!branchId && req.user?.branch_access && req.user.branch_access.length > 0) {
          branchId = req.user.branch_access[0].branch_id;
        }

        data = {
          starting_date: req.query.starting_date,
          ending_date: req.query.ending_date,
          branch_id: branchId,
          license: req.user?.license,
        };
      }

      const SaleModel = this.model || Sale;
      const response = await salesService.gstOneReportPageJson(data, {
        SaleModel,
      });

      if (response.status === true) {
        return this.success(res, response.data, SUCCESS_MESSAGES.GET_SUCCESSFULLY);
      } else {
        return this.error(res, response.message || ERROR_MESSAGES.SALES_DETAILS_NOT_FOUND, 404);
      }
    } catch (error) {
      console.error('Error in gstOneReportTableJson:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: dailySalesMail()
   * Send daily sales report email
   */
  async dailySalesMail(req, res) {
    try {
      const input = req.body;

      // Validate email
      if (!input.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email)) {
        return this.error(res, ERROR_MESSAGES.VALID_EMAIL_REQUIRED, 400);
      }

      // Standard check - the raw read lacked the owner-class bypass.
      if (!this.checkPermission('report', 'read', req.user)) {
        return this.error(res, 'Unauthorized', 403);
      }

      if (!input.data || typeof input.data !== 'object') {
        return this.error(res, ERROR_MESSAGES.MISSING_REPORT_PAYLOAD_DATA, 400);
      }

      const SaleModel = this.model || Sale;
      const resolvedBranch = await shopTransportOf(req);
      const response = await salesService.sendDailySalesMail(input, {
        SaleModel,
        shopTransport: resolvedBranch,
      });

      if (response.status) {
        return this.success(res, response.data, response.message || 'Mail sent');
      } else {
        // 503 with the real reason - a mail-config gap is not a gateway fault.
        return this.error(res, response.message || 'Email is not configured on this server', 503);
      }
    } catch (error) {
      console.error('Error in dailySalesMail:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: salesPaymentClose()
   * Close sales payment
   */
  async salesPaymentClose(req, res) {
    try {
      const userAccess = req.user?.access?.customer?.write;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      // Add context to request body
      const dataWithContext = {
        ...req.body,
        license: req.user?.license,
        branch_id: req.user?.branch_id,
        loggedUserName: req.user?.name,
        loggedUserId: req.user?._id,
      };

      const SaleModel = this.model || Sale;
      const response = await salesService.salesPaymentCloseModel(dataWithContext, { SaleModel });

      if (response.status === true) {
        return this.success(res, response.data, response.message);
      }

      /*
       * A CONFLICT IS NOT A MISSING ORDER.
       *
       * Somebody else saved this order while the caller was looking at it.
       * The order is there, the caller is welcome, and the request is simply
       * out of date - which is 409, not 404. The client keys on the status
       * rather than on the spelling of a message, so this stays true when
       * somebody rewords it.
       */
      if (response.message === 'order_changed') {
        return this.error(res, response.message, 409);
      }

      return this.error(res, response.message, 404);
    } catch (error) {
      console.error('Error in salesPaymentClose:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: qrCodeClose()
   * Close QR code payment
   */
  async qrCodeClose(req, res) {
    try {
      const id = req.query.id;
      const userAccess = req.user?.access?.sales?.write;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      // Set BaseModel context for branch and license
      const branchId = resolveBranchId(req.user, req.session) || BaseModel.currentBranch;
      const license = req.user?.license || req.user?.licenseId;

      if (branchId) {
        BaseModel.currentBranch =
          branchId instanceof mongoose.Types.ObjectId
            ? branchId
            : new mongoose.Types.ObjectId(branchId);
      }
      if (license) {
        BaseModel.license =
          license instanceof mongoose.Types.ObjectId
            ? license
            : new mongoose.Types.ObjectId(license);
      }

      const SaleModel = this.model || Sale;
      const response = await salesService.qrCodeCloseModel(id, { SaleModel });

      if (response.status === true) {
        return this.success(res, response.data, response.message);
      } else {
        return this.error(res, response.message, 404);
      }
    } catch (error) {
      console.error('Error in qrCodeClose:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: qrSalePayementUpdate()
   * Update QR sale payment
   */
  async qrSalePayementUpdate(req, res) {
    try {
      const id = req.query.paymentid;
      const saleid = req.query.salesid;
      const userAccess = req.user?.access?.sales?.write;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      const SaleModel = this.model || Sale;
      const response = await salesService.qrSalePayementUpdateModel(id, saleid, { SaleModel });

      if (response.status === true) {
        return this.success(res, response.data, response.message);
      } else {
        return this.error(res, response.message, 404);
      }
    } catch (error) {
      console.error('Error in qrSalePayementUpdate:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: generateQrCode()
   * Generate QR code for payment
   */
  async generateQrCode(req, res) {
    try {
      const amount = req.query.amount;
      const userAccess = req.user?.access?.sales?.write;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      // Set BaseModel context for branch and license
      const branchId = resolveBranchId(req.user, req.session) || BaseModel.currentBranch;
      const license = req.user?.license || req.user?.licenseId;

      console.log('Controller - Resolved branchId:', branchId);
      console.log('Controller - req.user.branch_id:', req.user?.branch_id);
      console.log('Controller - req.session.selectedBranchId:', req.session?.selectedBranchId);

      if (branchId) {
        BaseModel.currentBranch =
          branchId instanceof mongoose.Types.ObjectId
            ? branchId
            : new mongoose.Types.ObjectId(branchId);
      }
      if (license) {
        BaseModel.license =
          license instanceof mongoose.Types.ObjectId
            ? license
            : new mongoose.Types.ObjectId(license);
      }

      console.log('Controller - Set BaseModel.currentBranch to:', BaseModel.currentBranch);

      const SaleModel = this.model || Sale;
      const response = await salesService.generateQrCodeModel(amount, {
        SaleModel,
      });

      if (response.status === true) {
        return this.success(res, response.data, response.message);
      } else {
        return this.error(res, response.message, 404);
      }
    } catch (error) {
      console.error('Error in generateQrCode:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: getQrStatus()
   * Get QR code status
   */
  async getQrStatus(req, res) {
    try {
      const id = req.query.id;
      const userAccess = req.user?.access?.sales?.write;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      const SaleModel = this.model || Sale;
      const response = await salesService.getQrStatusModel(id, { SaleModel });

      if (response.status === true) {
        return this.success(res, response.data, response.message);
      } else {
        return this.error(res, response.message, 404);
      }
    } catch (error) {
      console.error('Error in getQrStatus:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: kioskOrder()
   * Process kiosk order
   */
  /**
   * What this shop owes its venues and its aggregators.
   *
   * One report for both, because a shop can owe both on the same day and the
   * question it is answering - "what is going out of this month's takings" -
   * has one answer, not two.
   */
  async commissionReport(req, res) {
    try {
      /* The prepared params, not the raw query: the middleware turns
         "branch[]" into a real array and normalises the dates, and every
         other report on this controller reads it the same way. */
      const params =
        (req.branchPaginatedReportParams && req.branchPaginatedReportParams.data) || {};
      const response = await salesService.commissionReport(params);
      if (response.status === true) {
        return this.success(res, response.data, response.message);
      }
      return this.error(res, response.message, 400);
    } catch (error) {
      return this.error(res, error.message, 500);
    }
  }

  /**
   * The orders waiting for somebody to say yes.
   *
   * A shop in manual mode holds every incoming online order until a person
   * accepts it. The kitchen has not been told, so no ticket printed and the
   * sales list is not where anybody would think to look - this queue is the
   * only place those orders exist on a screen.
   */
  /*
   * Somebody is on their way to that table.
   *
   * There is nothing to refuse - a table wants a person, and the only answer
   * is that one is coming - so this marks the call seen rather than asking for
   * a decision. Same shape as acknowledging an order the customer already
   * cancelled: one button, and it says what it does.
   */
  async seeWaiterCall(req, res) {
    try {
      await this.ensureContext(req);
      const result = await salesService.seeWaiterCall({
        branchId: this.model.branchId,
        callId: req.params.id,
      });
      if (result && result.status) return this.success(res, result.data, result.message);
      return this.error(res, result?.message || 'Could not answer the call', 404);
    } catch (error) {
      console.error('Error in seeWaiterCall:', error);
      return this.error(res, error.message, 500);
    }
  }

  async pendingOnlineOrders(req, res) {
    try {
      const response = await salesService.pendingOnlineOrders({
        branchId: req.query.branch_id || req.query.branchid,
      });
      if (response.status === true) {
        return this.success(res, response.data, response.message);
      }
      return this.error(res, response.message, 400);
    } catch (error) {
      return this.error(res, error.message, 500);
    }
  }

  /**
   * The calls still wanting somebody, for the till asking on its own behalf.
   *
   * A call that arrived by sync never took the insert path that raises the
   * alarm, and the agent's pull line carries a count, not ids. The till reads
   * this after a pull and rings each call_id until "seen" resolves it. No
   * branch in the query means every branch this installation serves.
   */
  async openWaiterCalls(req, res) {
    try {
      const calls = await salesService.openWaiterCalls({
        branchId: req.query.branch_id || req.query.branchid,
      });
      return this.success(res, calls, 'ok');
    } catch (error) {
      return this.error(res, error.message, 500);
    }
  }

  /** Accepting or turning away one of them. */
  async decideOnOrder(req, res) {
    try {
      const response = await salesService.decideOnOrder({
        saleId: req.params.id,
        decision: req.body && req.body.decision,
        reason: req.body && req.body.reason,
      });
      if (response.status === true) {
        return this.success(res, response.data, response.message);
      }
      /*
       * 409, not 404. An order that is already accepted still exists; somebody
       * else got there first, which the screen needs to say out loud rather
       * than showing "not found" for an order plainly on the list.
       */
      return this.error(res, response.message, response.data ? 409 : 404);
    } catch (error) {
      return this.error(res, error.message, 500);
    }
  }

  /**
   * An order from a waiter's phone - the captain app.
   *
   * The branch comes from the body, as it always has, and is honoured only
   * because the route in front of this has already established that the caller
   * works for the shop. `POST /online-ordering/:storeId/orders` takes the same
   * order from a customer and puts the store address in the path instead;
   * underneath, both are this one function, so the idempotency key a queued
   * handset replays is honoured either way.
   */
  async qrOrder(req, res) {
    try {
      const SaleModel = this.model || Sale;
      /*
       * A SIGNED-IN USER HERE IS A CAPTAIN HANDSET, not a customer.
       *
       * This route sits behind protectOrKioskKey: either a signed-in member of
       * staff, or the shop's own equipment presenting a key. The customer's
       * storefront posts to /online-ordering/:storeId/orders and is anonymous.
       *
       * Without this every order placed by a waiter was recorded - and, once
       * the source began printing, announced on the kitchen ticket - as having
       * come from the customer's own phone.
       *
       * From the request. A body cannot claim to be staff.
       */
      /*
       * WHERE THE ORDER CAME FROM, kept with the order.
       *
       * Owner: "every order should have some details. example what mobile,
       * user agent, ip address, mobile type or user account whatever
       * infromation app can know do it."
       *
       * An order that goes wrong - a duplicate, a wrong table, a price nobody
       * recognises - is a question about WHICH phone and WHOSE hands, and
       * until now a table order answered neither. The customer storefront has
       * collected this since it was built; this door, the one every handset
       * uses, collected nothing.
       *
       * The address and the user agent are read from the REQUEST, never from
       * the body: a phone describes its own hardware, but it does not get to
       * name its own address. Anything the body claims about those two is
       * overruled here, and everything else is whitelisted and cut to length
       * further down in _clientFacts.
       *
       * WHO, as well as what. A handset signs in, so the sale can carry the
       * name the shop knows them by rather than a device id nobody can look
       * up. Taken from the session, not from the body, for the same reason.
       */
      const client = {
        ...(req.body && typeof req.body.client === 'object' ? req.body.client : {}),
        ip: clientIp(req),
        user_agent: req.get('User-Agent') || '',
        referrer: req.get('Referer') || '',
        ...(req.user
          ? {
              staff_id: String(req.user._id || req.user.id || ''),
              staff_name: String(req.user.name || req.user.username || ''),
            }
          : {}),
      };

      let paperOrder = null;
      if (req.body?.paper_order_id) {
        const { context, fail, allowed } = require('../utils/branch-access');
        if (!req.user || !allowed(req.user, 'sales')) fail('Order access is required.', 403);
        const c = await context(req);
        if (String(req.body.branch) !== String(c.branchId))
          fail('Choose your current branch.', 403);
        paperOrder = await require('../services/paper-order').reference(
          req.db,
          c,
          req.body.paper_order_id,
          req.body.idempotencyKey,
          req.user?._id
        );
      }
      const response = await salesService.createOnlineOrder(
        { ...req.body, client },
        {
          SaleModel,
          staffOrder: Boolean(req.user),
          paperOrder,
        }
      );

      if (response.status === true) {
        return this.success(res, response.data, response.message);
      }
      return this.error(
        res,
        response.message,
        response.data?.state ? 422 : 404,
        response.data || null
      );
    } catch (error) {
      console.error('Error in qrOrder:', error);
      return this.error(res, error.message, 500);
    }
  }

  async kioskOrder(req, res) {
    try {
      const SaleModel = this.model || Sale;
      const response = await salesService.kioskOrderModel(req.body, {
        SaleModel,
      });

      if (response.status === true) {
        return this.success(res, response.data, response.message);
      } else {
        return this.error(res, response.message, 404);
      }
    } catch (error) {
      console.error('Error in kioskOrder:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: generateRazorPayQrCodekiosk()
   * Generate RazorPay QR for kiosk
   */
  async generateRazorPayQrCodekiosk(req, res) {
    try {
      const data = {
        branchId: req.body.branchId,
        amount: req.body.amount,
        number: req.body.number,
      };

      const SaleModel = this.model || Sale;
      const response = await salesService.generateRazorPayQrCodekioskModel(data, { SaleModel });

      if (response.status === true) {
        return this.success(res, response.data, response.message);
      } else {
        return this.error(res, response.message, 404);
      }
    } catch (error) {
      console.error('Error in generateRazorPayQrCodekiosk:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: getRazorPayQrStatus()
   * Get RazorPay QR status
   */
  async getRazorPayQrStatus(req, res) {
    try {
      const data = {
        branchId: req.body.branchId,
        qr_code_id: req.body.qr_code_id,
      };

      const SaleModel = this.model || Sale;
      const response = await salesService.getRazorPayQrStatusModel(data, {
        SaleModel,
      });

      if (response.status === true) {
        return this.success(res, response.data, response.message);
      } else {
        return this.error(res, response.message, 404);
      }
    } catch (error) {
      console.error('Error in getRazorPayQrStatus:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: razorPayQrCodeClose()
   * Close RazorPay QR code
   */
  async razorPayQrCodeClose(req, res) {
    try {
      const data = {
        branchId: req.body.branchId,
        qr_code_id: req.body.qr_code_id,
      };

      const SaleModel = this.model || Sale;
      const response = await salesService.razorPayQrCodeCloseModel(data, {
        SaleModel,
      });

      if (response.status === true) {
        return this.success(res, response.data, response.message);
      } else {
        return this.error(res, response.message, 404);
      }
    } catch (error) {
      console.error('Error in razorPayQrCodeClose:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: phonepeQr()
   * Generate PhonePe QR
   */
  async phonepeQr(req, res) {
    try {
      const SaleModel = this.model || Sale;
      const response = await salesService.phonepeQrModel({ SaleModel });

      if (response.status === 'success') {
        return this.success(res, response.data, response.message);
      } else {
        return this.error(res, response.message, 404);
      }
    } catch (error) {
      console.error('Error in phonepeQr:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: phonepeQrStatus()
   * Get PhonePe QR status
   */
  async phonepeQrStatus(req, res) {
    try {
      const SaleModel = this.model || Sale;
      const response = await salesService.phonepeQrStatusModel({ SaleModel });

      if (response.status === 'success') {
        return this.success(res, response.data, response.message);
      } else {
        return this.error(res, response.message, 400);
      }
    } catch (error) {
      console.error('Error in phonepeQrStatus:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: createRazorPayMobile()
   * Create RazorPay for mobile
   */
  async createRazorPayMobile(req, res) {
    try {
      const data = {
        branchId: req.body.branchId,
        amount: req.body.amount,
        number: req.body.number,
      };

      const SaleModel = this.model || Sale;
      const response = await salesService.createRazorPayMobileModel(data, {
        SaleModel,
      });

      if (response.status === true) {
        return this.success(res, response.data, response.message);
      } else {
        return this.error(res, response.message, 404);
      }
    } catch (error) {
      console.error('Error in createRazorPayMobile:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: fetchRazorPayQrStatusMobile()
   * Fetch RazorPay QR status for mobile
   */
  async fetchRazorPayQrStatusMobile(req, res) {
    try {
      const data = {
        branchId: req.body.branchId,
        qr_code_id: req.body.qr_code_id,
      };

      const SaleModel = this.model || Sale;
      const response = await salesService.fetchRazorPayQrStatusMobileModel(data, { SaleModel });

      if (response.status === true) {
        return this.success(res, response.data, response.message);
      } else {
        return this.error(res, response.message, 404);
      }
    } catch (error) {
      console.error('Error in fetchRazorPayQrStatusMobile:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: fetchLastSale()
   * Fetch last sale for kiosk
   */
  async fetchLastSale(req, res) {
    try {
      const SaleModel = this.model || Sale;
      const response = await salesService.fetchLastSaleModel(req.body.branchId, { SaleModel });

      if (response.status === true) {
        return this.success(res, response.data, response.message);
      } else {
        return this.error(res, response.message, 404);
      }
    } catch (error) {
      console.error('Error in fetchLastSale:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: kitchenPrint()
   * Kitchen print for kiosk
   */
  async kitchenPrint(req, res) {
    try {
      const SaleModel = this.model || Sale;
      const response = await salesService.kitchenPrintModel(req.body.branchId, { SaleModel });

      if (response.status === true) {
        return this.success(res, response.data, response.message);
      } else {
        return this.error(res, response.message, 404);
      }
    } catch (error) {
      console.error('Error in kitchenPrint:', error);
      return this.error(res, error.message, 500);
    }
  }

  /*
   * WHAT THE KITCHEN IS COOKING, for the screen on the wall.
   *
   * `setTickets` in src/kitchen-screen.js is the only way anything reaches
   * those screens, and it was called from nowhere - so a screen opened on a
   * wall showed an empty list for ever, while setup mode filled itself with
   * samples and looked perfect. This is what feeds it.
   */
  async kitchenDeliveryReport(req, res) {
    try {
      return this.success(
        res,
        await require('../services/kitchen-delivery').report(req),
        'Received'
      );
    } catch (error) {
      return this.error(res, error.message, error.status || 500);
    }
  }
  async kitchenDisplayReport(req, res) {
    try {
      return this.success(
        res,
        await require('../services/kitchen-delivery').displayReport(req),
        'Received'
      );
    } catch (error) {
      return this.error(res, error.message, error.status || 500);
    }
  }
  async kitchenDeliveryStatus(req, res) {
    try {
      return this.success(
        res,
        await require('../services/kitchen-delivery').status(req),
        'Delivery status'
      );
    } catch (error) {
      return this.error(res, error.message, error.status || 500);
    }
  }
  async handoverStaff(req, res) {
    try {
      return this.success(res, await require('../services/captain-service').staff(req), 'Staff');
    } catch (error) {
      return this.error(res, error.message, error.status || 500);
    }
  }
  async orderCustomer(req, res) {
    try {
      return this.success(
        res,
        await require('../services/captain-service').customer(req),
        'Customer saved'
      );
    } catch (error) {
      return this.error(res, error.message, error.status || 500);
    }
  }
  async handoverOrder(req, res) {
    try {
      return this.success(
        res,
        await require('../services/captain-service').handover(req),
        'Order handed over'
      );
    } catch (error) {
      return this.error(res, error.message, error.status || 500);
    }
  }
  async fireKitchenItems(req, res) {
    try {
      return this.success(
        res,
        await require('../services/captain-service').fire(req),
        'Course sent to kitchen'
      );
    } catch (error) {
      return this.error(res, error.message, error.status || 500);
    }
  }

  async serveKitchenItems(req, res) {
    try {
      const out = await require('../repositories/sale.repository').serveKitchenItems({
        saleId: req.body.saleId,
        branchId: req.body.branchId,
        items: req.body.items,
        all: req.body.all === true,
        actor: req.user?.id || req.user?._id || 'Captain',
      });
      return out.status
        ? this.success(res, out.data, out.message)
        : this.error(res, out.message, 409);
    } catch (error) {
      console.error('Error marking items served:', error);
      return this.error(res, ERROR_MESSAGES.SOMETHING_WENT_WRONG, 500);
    }
  }

  async kitchenScreenTickets(req, res) {
    try {
      const salesRepository = require('../repositories/sale.repository');
      const out = await salesRepository.kitchenScreenTickets(req.body.branchId, {
        limit: Number(req.body.limit) || 40,
      });
      if (out.status !== true) {
        return this.error(res, out.message || ERROR_MESSAGES.SOMETHING_WENT_WRONG, 400);
      }
      return this.success(res, out.data, 'success');
    } catch (error) {
      console.error('Error in kitchenScreenTickets:', error);
      return this.error(res, ERROR_MESSAGES.SOMETHING_WENT_WRONG, 500);
    }
  }

  /**
   * PHP: multiKitchenPrint()
   * Multi-printer KOT polling - returns pending print_jobs per sale
   */
  /*
   * A WAITER ASKS FOR THE BILL.
   *
   * This is the only half of billing a handset is trusted with. It says "the
   * guest on table four would like the bill", and the counter prints it. It
   * cannot say the bill was paid - the person taking the order must not be the
   * person declaring the money received.
   */
  async requestBillPrint(req, res) {
    try {
      const table = req.body.table_number || req.body.tableNumber || '';
      const askedBy = req.body.asked_by || req.body.askedBy || '';
      /*
       * How many copies the handset is asking for. A shop that keeps a copy of
       * every bill sets it on the phone the floor manager carries, rather than
       * on a settings page they may not have access to. Clamped underneath,
       * and the shop's own setting answers when a request says nothing.
       */
      const copies = req.body.copies || req.body.bill_copies;
      const response = await salesService.requestBillPrint(req.body.branchId, table, askedBy, {
        copies,
        saleId: req.body.saleId,
      });

      if (response.status !== true) {
        /* Not an error the app should shout about: most often the table has
           already been billed or was never open. */
        return this.success(res, response.data || null, response.message);
      }
      return this.success(res, response.data, response.message);
    } catch (error) {
      console.error('Error in requestBillPrint:', error);
      return this.error(res, ERROR_MESSAGES.SOMETHING_WENT_WRONG, 500);
    }
  }

  /*
   * THE PRINT QUEUE, as a till sees it.
   *
   * Two calls: take whatever is waiting for me, and say what happened to it.
   * Identical whether the till is asking its own localhost API or the shop's
   * cloud one - which is the entire point of the queue existing.
   */
  /**
   * A till asking "anything for me?".
   *
   * Two things beyond the claim itself, both of them about the cloud case:
   *
   * THE ANSWER CARRIES THE PACE. Owner: "should not give so much load to cloud
   * also... polling should happen only when app connected and logged in
   * corrently acitve." The till cannot know whether a waiter has the app open;
   * this side can. So the server tells it when to come back - five seconds
   * while somebody is working the floor, a minute when nobody is - and the
   * whole estate can be re-paced by editing helpers/print-pace.js, with no new
   * desktop build for anybody.
   *
   * AND A CLAIM MAY BE HELD OPEN. When the floor IS active and there is
   * nothing to hand over yet, the request waits up to twenty seconds for one
   * rather than answering empty. That is FEWER requests than a five second
   * poll and the bill comes out the moment it is asked for instead of on the
   * next tick. A shop with nobody working is answered at once and told to come
   * back in a minute, so an empty restaurant costs one request a minute.
   */
  async claimPrintJobs(req, res) {
    try {
      const { claimPrintJobs } = require('../repositories/print-job.repository');
      const { pacingFor, waitForJob, worthHolding } = require('../helpers/print-pace');

      const ask = {
        branchId: req.body.branchId,
        tillId: req.body.tillId || req.body.till_id || '',
        kind: req.body.kind || 'bill',
        limit: req.body.limit,
      };

      let out = await claimPrintJobs(ask);
      if (out.status !== true) {
        return this.error(res, out.message || ERROR_MESSAGES.SOMETHING_WENT_WRONG, 500);
      }

      /*
       * HOLD, BUT ONLY WHEN SOMEBODY IS WORKING.
       *
       * An idle shop is answered immediately and told to come back in a
       * minute: holding a socket open for a restaurant that is closed is the
       * waste the owner is objecting to. A shop with a waiter on the floor is
       * held, because that is the one case where a bill might arrive in the
       * next few seconds and waiting for it beats asking again for it.
       */
      const waitAsked = req.body.wait === true || req.body.wait === 'true';
      if (waitAsked && !(out.data || []).length && worthHolding(ask.branchId)) {
        const arrived = await waitForJob(ask.branchId);
        if (arrived) out = await claimPrintJobs(ask);
      }

      const jobs = this.mongoDateFilter(this.mongoIDFilter(out.data || []));
      return this.success(res, { jobs, poll: pacingFor(ask.branchId, jobs.length) }, 'success');
    } catch (error) {
      console.error('Error in claimPrintJobs:', error);
      return this.error(res, ERROR_MESSAGES.SOMETHING_WENT_WRONG, 500);
    }
  }

  async finishPrintJob(req, res) {
    try {
      const { finishPrintJob } = require('../repositories/print-job.repository');
      const out = await finishPrintJob(req.body.id || req.body.jobId, {
        ok: req.body.ok !== false,
        error: req.body.error || '',
      });
      if (out.status !== true) {
        return this.error(res, out.message || ERROR_MESSAGES.SOMETHING_WENT_WRONG, 400);
      }
      return this.success(res, out.data, 'success');
    } catch (error) {
      console.error('Error in finishPrintJob:', error);
      return this.error(res, ERROR_MESSAGES.SOMETHING_WENT_WRONG, 500);
    }
  }

  /*
   * THE BILLS THAT NEVER CAME OUT, and the only screen that can say so.
   *
   * A job whose till took it and never reported back, or that failed its
   * attempts, is moved to `needs_attention` - "where a person decides", as the
   * queue's own comment puts it. There was no way for a person to decide:
   * `jobsNeedingAttention` and `resolveAttention` were written, exported, and
   * reachable from nowhere at all. So a bill a guest was waiting for sat in a
   * status nobody could read, and the counter's only clue was paper that never
   * arrived.
   *
   * Behind the same door the till already uses, because it is the till's own
   * Hardware Manager that shows it and the till already holds that key.
   */
  async printJobsNeedingAttention(req, res) {
    try {
      const { jobsNeedingAttention } = require('../repositories/print-job.repository');
      const out = await jobsNeedingAttention({
        branchId: req.body.branchId || req.query.branchId,
        limit: Number(req.body.limit) || 20,
      });
      if (out.status !== true) {
        return this.error(res, out.message || ERROR_MESSAGES.SOMETHING_WENT_WRONG, 400);
      }
      /* Only what a person needs to decide: what it was, when, and why it is
         here. Never the payload - that is a whole bill, and this is a list. */
      const rows = (out.data || []).map((job) => ({
        id: String(job._id),
        label: String(job.label || ''),
        kind: String(job.kind || ''),
        at: job.created_at || null,
        attempts: Number(job.attempts) || 0,
        why: String(job.last_error || ''),
      }));
      return this.success(res, rows, 'success');
    } catch (error) {
      console.error('Error in printJobsNeedingAttention:', error);
      return this.error(res, ERROR_MESSAGES.SOMETHING_WENT_WRONG, 500);
    }
  }

  /**
   * A person answering "did this print?".
   *
   * `printed: true` closes it. Anything else puts it back on the queue, which
   * is the only kind of retry this design allows: a deliberate one, by
   * somebody who has looked at the printer and knows what came out of it.
   */
  async resolvePrintJob(req, res) {
    try {
      const { resolveAttention } = require('../repositories/print-job.repository');
      const out = await resolveAttention(req.body.id || req.body.jobId, {
        printed: req.body.printed === true || req.body.printed === 'true',
        by: req.body.by || '',
      });
      if (out.status !== true) {
        return this.error(res, out.message || ERROR_MESSAGES.SOMETHING_WENT_WRONG, 400);
      }
      return this.success(res, out.data, out.message || 'success');
    } catch (error) {
      console.error('Error in resolvePrintJob:', error);
      return this.error(res, ERROR_MESSAGES.SOMETHING_WENT_WRONG, 500);
    }
  }

  /*
   * WHAT THE SHADOW QUEUE HAS BEEN SEEING.
   *
   * The kitchen still prints through the old path. Beside it, the queue
   * records what IT believes should print and prints nothing, so the two can
   * be compared before anything is cut over - the first step of the rollout
   * rule for this area: "shadow, one shop, widen, remove the old path".
   *
   * `disagreements()` could answer that from the day it was written and
   * NOTHING EVER CALLED IT. The shadow ran, recorded faithfully, and its
   * answer went into a collection with no door on it, so the cutover it exists
   * to justify could never be justified. This is the door.
   *
   * Read-only, and it prints nothing: every row it counts has a status no till
   * will ever claim.
   */
  async kitchenQueueShadow(req, res) {
    try {
      const shadow = require('../repositories/kot-shadow.repository');
      const days = Math.max(1, Math.min(30, Number(req.body.days) || 7));
      const out = await shadow.summary({
        branchId: req.body.branchId,
        sinceMs: days * 24 * 60 * 60 * 1000,
      });
      return this.success(res, { ...out.data, days }, 'success');
    } catch (error) {
      console.error('Error in kitchenQueueShadow:', error);
      return this.error(res, ERROR_MESSAGES.SOMETHING_WENT_WRONG, 500);
    }
  }

  /** What the till still owes the counter, read by the till itself. */
  async pendingBillPrints(req, res) {
    try {
      const response = await salesService.pendingBillPrints(req.body.branchId);
      if (response.status !== true) {
        return this.error(res, response.message || ERROR_MESSAGES.DETAILS_NOT_FOUND, 404);
      }
      const list = this.mongoDateFilter(this.mongoIDFilter(response.data || []));
      return this.success(res, list, response.message);
    } catch (error) {
      console.error('Error in pendingBillPrints:', error);
      return this.error(res, ERROR_MESSAGES.SOMETHING_WENT_WRONG, 500);
    }
  }

  /** The till reporting that the paper came out. */
  async markBillPrinted(req, res) {
    try {
      const response = await salesService.markBillPrinted(req.body.saleIds || req.body.sale_ids);
      if (response.status !== true) {
        return this.error(res, response.message || ERROR_MESSAGES.SOMETHING_WENT_WRONG, 400);
      }
      return this.success(res, response.data, response.message);
    } catch (error) {
      console.error('Error in markBillPrinted:', error);
      return this.error(res, ERROR_MESSAGES.SOMETHING_WENT_WRONG, 500);
    }
  }

  async multiKitchenPrint(req, res) {
    try {
      /* Which till is asking, so two of them in one shop are never handed the
         same ticket. Absent on older builds, and absent means exactly the
         behaviour those builds have always had. */
      const response = await salesService.multiKitchenPrintModel(req.body.branchId, {
        tillId: req.body.tillId || '',
      });
      if (response.status === true) {
        return this.success(res, response.data, response.message);
      } else {
        return this.error(res, response.message, 404);
      }
    } catch (error) {
      console.error('Error in multiKitchenPrint:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * Mark KOT orders as printed and update last_printed_change_index
   */
  async markKitchenPrinted(req, res) {
    try {
      const { saleIds = [], printedIndexes = {} } = req.body;
      /* The names the till used for what it printed. Absent from older builds,
         which is handled rather than assumed - see kot-shadow.repository. */
      const printedKeys = Array.isArray(req.body.printedKeys) ? req.body.printedKeys : [];
      const response = await salesService.markKitchenPrintedModel(
        saleIds,
        printedIndexes,
        printedKeys
      );
      if (response.status === true) {
        return this.success(res, response.data, response.message);
      } else {
        return this.error(res, response.message, 400);
      }
    } catch (error) {
      console.error('Error in markKitchenPrinted:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: getNewSale()
   * Get new sale
   */
  async getNewSale(req, res) {
    try {
      // The standard check carries the owner-class bypass the raw access
      // read lacked - super admins 403d here on the unpaid path.
      if (!this.checkPermission('sales', 'write', req.user)) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      const SaleModel = this.model || Sale;
      const response = await salesService.getNewSaleModel({ SaleModel });

      if (response.status === true) {
        return this.success(res, response.data, SUCCESS_MESSAGES.RECENT_SALE_RETRIEVED);
      } else {
        return this.error(res, ERROR_MESSAGES.RECENT_SALE_NOT_RETRIEVED, 404);
      }
    } catch (error) {
      console.error('Error in getNewSale:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: getOrderHistory()
   * Get order history for table orders
   */
  /**
   * WHAT THIS WAITER HAS SOLD TODAY.
   *
   * Owner: "total sales today current user done or some dashboard you can
   * give. but no on the first page. seperate page."
   *
   * WHOSE FIGURES THESE ARE IS NOT A FIELD IN THE BODY. It is read off the
   * token, so a handset cannot ask for the manager's day by typing a
   * different id, and nothing has to trust a phone about it. The only things
   * the caller chooses are which branch and which day.
   *
   * A day is the phone's day, not the server's: a waiter finishing at one in
   * the morning is still working Tuesday, and the phone is the thing standing
   * in the shop. It is bounded to a date string so a bad one reads as today
   * rather than as an error in the middle of service.
   */
  async myDay(req, res) {
    try {
      const who = req.user && (req.user._id || req.user.id);
      if (!who) {
        return this.error(res, 'Sign in to see your own sales', 401);
      }

      const branchId = req.body.branch_id || '';
      /*
       * SHAPED RIGHT IS NOT THE SAME AS REAL. "2026-13-45" passes the pattern
       * and makes an Invalid Date, which then formats as NaN-NaN-NaN and puts
       * that on a waiter's screen. Both are checked.
       */
      const asked = String(req.body.day || '').slice(0, 10);
      let day = new Date();
      if (/^\d{4}-\d{2}-\d{2}$/.test(asked)) {
        const tried = new Date(asked + 'T00:00:00');
        if (!Number.isNaN(tried.getTime())) day = tried;
      }

      const SaleModel = this.model || Sale;
      const said = await salesService.myDayModel(branchId, String(who), day, { SaleModel });

      /*
       * THE DAY IS SAID BACK IN LOCAL PARTS, not through toISOString.
       *
       * toISOString converts to UTC, so midnight on the 17th in a shop running
       * at +05:30 comes back as the 16th, and every waiter's day would read as
       * yesterday's. A test caught this before it was ever seen; the shops
       * this runs in are all east of UTC.
       */
      const stamp = [
        day.getFullYear(),
        String(day.getMonth() + 1).padStart(2, '0'),
        String(day.getDate()).padStart(2, '0'),
      ].join('-');

      return this.success(
        res,
        {
          ...said,
          user_name: req.user.username || req.user.email || req.user.name || '',
          day: stamp,
        },
        said.orders ? 'Your day' : 'Nothing sold yet today',
        200
      );
    } catch (error) {
      console.error('Error in SalesController.myDay:', error);
      return this.error(res, 'Could not read your sales', 500);
    }
  }

  async getOrderHistory(req, res) {
    try {
      const branchId = req.body.branch_id;
      const userId = req.body.user_id;
      const limit = req.body.limit || 50;
      const page = req.body.page || 1;
      const status = req.body.status;

      if (!branchId) {
        return this.error(res, ERROR_MESSAGES.BRANCH_ID_REQUIRED, 400);
      }

      const SaleModel = this.model || Sale;
      const response = await salesService.getOrderHistoryModel(
        branchId,
        limit,
        page,
        status,
        userId,
        { SaleModel }
      );

      if (response.status === true) {
        return this.success(res, response.data, response.message);
      } else {
        return this.error(res, response.message, 404);
      }
    } catch (error) {
      console.error('Error in getOrderHistory:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: updateOrder()
   * Update order items
   */
  async updateOrder(req, res) {
    try {
      const editPolicy = await require('../services/captain-edit-policy').authorize(req);
      const orderId = req.body.order_id;
      const items = req.body.items || [];
      const totalAmount = req.body.total_amount || 0;
      const status = req.body.status;

      if (!orderId || items.length === 0) {
        return this.error(res, ERROR_MESSAGES.ORDER_ID_AND_ITEMS_REQUIRED, 400);
      }

      const extraDiscountType = req.body.extra_discount_type;
      const extraDiscount = req.body.extra_discount;
      const discountDescription = req.body.discount_description;
      const newTableNo = req.body.table_number;
      /* The handset sends this whenever a waiter moves an order to another
         table. It rides in the options object rather than as an eleventh
         positional argument, because ten is already too many to count. */
      const newTableId = req.body.table_id;
      /* Which version of the order the caller was looking at. Absent from an
         older handset, which is why nothing here requires it. */
      const seenAt = req.body.seen_at;
      const dineType = req.body.dine_type;
      const personCount = req.body.person_count;

      const SaleModel = this.model || Sale;
      const response = await salesService.updateOrderModel(
        orderId,
        items,
        totalAmount,
        status,
        extraDiscountType,
        extraDiscount,
        discountDescription,
        newTableNo,
        dineType,
        personCount,
        {
          SaleModel,
          newTableId,
          seenAt,
          editPolicy,
          preparationNote: req.body.preparation_note,
          charges: req.body.charges,
        }
      );

      if (response.status === true) {
        return this.success(res, response.data, response.message);
      } else {
        return this.error(
          res,
          response.message,
          response.data?.state ? 422 : 404,
          response.data?.state ? response.data : null
        );
      }
    } catch (error) {
      console.error('Error in updateOrder:', error);
      return this.error(res, error.message, error.status || 500);
    }
  }

  /**
   * PHP: searchProducts()
   * Search products for adding to orders
   */
  async searchProducts(req, res) {
    try {
      await this.ensureContext(req);

      const branchId = req.body.branch_id;
      const query = req.body.query || '';
      const rawLimit = req.body.limit;
      const limit =
        Number.isFinite(Number(rawLimit)) && Number(rawLimit) > 0 ? Number(rawLimit) : 10;

      if (!branchId || !query) {
        return this.error(res, ERROR_MESSAGES.BRANCH_ID_AND_SEARCH_QUERY_REQUIRED, 400);
      }

      const user = req.user || {};
      const licenseId = BaseModel.license || user.license || user.license_id || null;

      const response = await this.itemService.getCustomerSearchItems(query, {
        branchId,
        licenseId,
        limit,
      });

      if (response.status === true) {
        return this.success(res, response.data, response.message);
      }

      return this.error(res, response.message, 404);
    } catch (error) {
      console.error('Error in searchProducts:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: getFrequentItems()
   * Get frequent items for branch
   */
  async getFrequentItems(req, res) {
    try {
      const branchId = req.body.branch_id;
      const limit = req.body.limit || 10;

      if (!branchId) {
        return this.error(res, ERROR_MESSAGES.BRANCH_ID_REQUIRED, 400);
      }

      const SaleModel = this.model || Sale;
      const response = await salesService.getFrequentItemsForBranch(branchId, limit, { SaleModel });

      if (response.status === true) {
        return this.success(res, response.data, response.message);
      }

      return this.error(res, response.message, 404);
    } catch (error) {
      console.error('Error in getFrequentItems:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: kotDiscountReports()
   * Get KOT discount reports
   */
  async kotDiscountReports(req, res) {
    try {
      const limit = parseInt(req.query.limit) > 0 ? parseInt(req.query.limit) : 5;
      const page = parseInt(req.query.page) > 0 ? parseInt(req.query.page) : 1;
      const options = { limit, page };

      const branches = req.query['branch[]'] || req.query.branch || [];
      const data = {
        branchid: Array.isArray(branches) ? branches : [branches],
        starting_date: req.query.starting_date,
        ending_date: req.query.ending_date,
      };

      const userAccess = req.user?.access?.report?.read;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      const SaleModel = this.model || Sale;
      const response = await salesService.getKotDiscountReports(data, options, { SaleModel });

      if (response.status === true) {
        return this.success(res, response, response.message);
      } else {
        return this.error(res, response.message, 404);
      }
    } catch (error) {
      console.error('Error in kotDiscountReports:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: kotTablewiseDetails()
   * Get KOT table-wise detailed item report
   */
  async kotTablewiseDetails(req, res) {
    try {
      if (req.user?.license) {
        BaseModel.license = req.user.license;
      }

      // Handle both 'branch' and 'branch[]' query params
      const branches = req.query['branch[]'] || req.query.branch || [];
      const data = {
        branchid: Array.isArray(branches) ? branches : [branches],
        starting_date: req.query.starting_date,
        ending_date: req.query.ending_date,
        tables: req.query.tables || [],
      };

      const userAccess = req.user?.access?.report?.read;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      const SaleModel = this.model || Sale;
      const response = await salesService.kotTablewiseDetailsPage(data, {
        SaleModel,
      });

      if (response.status === true) {
        return this.success(res, response.data, response.message);
      } else {
        return this.error(res, ERROR_MESSAGES.KOT_TABLEWISE_DETAILS_NOT_FOUND, 404);
      }
    } catch (error) {
      console.error('Error in kotTablewiseDetails:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * Turn a clip of a waiter's voice into text.
   *
   * The shop's provider and key are read on this side and never travel; the
   * handset sends audio and gets words back. See
   * services/transcribe.service.js for why that is not negotiable.
   */
  async transcribe(req, res) {
    try {
      await this.ensureContext(req);
      const context = {
        branchId: this.model?.branchId || req.body?.branch_id || null,
        licenseId: this.model?.licenseId || null,
      };
      if (!context.branchId) return this.error(res, 'Branch context is required', 400);

      const result = await transcribeService.transcribe(req.body || {}, context);
      if (!result.status) return this.error(res, result.message, 400);
      return this.success(res, result.data, 'Transcribed');
    } catch (error) {
      console.error('Error in transcribe:', error);
      return this.error(res, 'Could not transcribe', 500);
    }
  }

  /**
   * What a waiter meant, read by the shop's model when it has one.
   *
   * Same door as transcribe and for the same reason: the handset never holds
   * a key, so the model is asked from here. A shop with no AI configured gets
   * status false and the app uses its own parser - that is not an error and
   * is answered as 200 so a handset offline from the model is not offline
   * from the feature.
   */
  async voiceIntent(req, res) {
    try {
      await this.ensureContext(req);
      const context = {
        branchId: this.model?.branchId || req.body?.branch_id || null,
        licenseId: this.model?.licenseId || null,
      };
      if (!context.branchId) return this.error(res, 'Branch context is required', 400);

      const result = await voiceIntent.resolve(req.body || {}, context);
      if (!result.status) {
        /* "no_ai" is the normal case for most shops, not a failure. The app
           reads status:false and falls back; a 4xx here would show as a red
           toast on a phone at a table for a shop that configured nothing. */
        return this.success(res, { commands: null, reason: result.message }, 'Read locally');
      }
      return this.success(res, result.data, 'Understood');
    } catch (error) {
      console.error('Error in voiceIntent:', error);
      return this.success(res, { commands: null, reason: 'error' }, 'Read locally');
    }
  }

  /**
   * PHP: getListKot()
   * Get list of KOT sales with pagination and filters
   */
  async getListKot(req, res) {
    try {
      const limit = parseInt(req.query.limit) > 0 ? parseInt(req.query.limit) : 5;
      const page = parseInt(req.query.page) > 0 ? parseInt(req.query.page) : 1;

      let filters = {};
      if (req.query.filters) {
        try {
          filters =
            typeof req.query.filters === 'string'
              ? JSON.parse(req.query.filters)
              : req.query.filters;
        } catch (e) {
          return this.error(res, ERROR_MESSAGES.INCORRECT_FILTER_FORMAT, 400);
        }
      }

      const branchId = req.query.branchId || null;
      const options = { limit, page, sort: { _id: -1 } };

      const SaleModel = this.model || Sale;
      const result = await salesService.salePage(filters, options, branchId, {
        SaleModel,
      });

      if (result.status === true) {
        result.data.list = this.mongoIDFilter(result.data.list);
        result.data.list = this.mongoDateFilter(result.data.list);
        return this.success(res, result.data, result.message);
      } else {
        return this.error(res, ERROR_MESSAGES.DETAILS_NOT_FOUND, 404);
      }
    } catch (error) {
      console.error('Error in getListKot:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: pendingCustomerCategoryReportTable()
   * Get pending customer category report
   */
  async pendingCustomerCategoryReportTable(req, res) {
    try {
      const limit = parseInt(req.query.limit) > 0 ? parseInt(req.query.limit) : 5;
      const page = parseInt(req.query.page) > 0 ? parseInt(req.query.page) : 1;
      const options = { limit, page };

      const branches = req.query['branch[]'] || req.query.branch || [];
      const data = {
        branchid: Array.isArray(branches) ? branches : [branches],
        starting_date: req.query.starting_date,
        ending_date: req.query.ending_date,
        category_id: req.query.field_input || '',
      };

      const userAccess = req.user?.access?.report?.read;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      const SaleModel = this.model || Sale;
      const response = await salesService.pendingCustomerCategoryReportPage(data, options, {
        SaleModel,
      });

      if (response.status === true) {
        const list = this.mongoIDFilter(response.list || []);
        return this.success(
          res,
          {
            total: response.total || 0,
            current_page: response.current_page || page,
            total_pages:
              response.total_pages ||
              Math.max(Math.ceil((response.total || 0) / (response.per_page || limit)), 1),
            per_page: response.per_page || limit,
            list,
          },
          list.length ? SUCCESS_MESSAGES.GET_SUCCESSFULLY : SUCCESS_MESSAGES.NO_RECORDS_FOUND
        );
      } else {
        return this.error(res, ERROR_MESSAGES.DETAILS_NOT_FOUND, 404);
      }
    } catch (error) {
      console.error('Error in pendingCustomerCategoryReportTable:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: kioskReports()
   * Get kiosk reports
   */
  async kioskReports(req, res) {
    try {
      this.setRequestContext(req);
      let options;
      let data;

      if (req.kioskReportParams && req.kioskReportParams.options && req.kioskReportParams.data) {
        ({ options, data } = req.kioskReportParams);
      } else {
        const limit = parseInt(req.query.limit, 10) > 0 ? parseInt(req.query.limit, 10) : 5;
        const page = parseInt(req.query.page, 10) > 0 ? parseInt(req.query.page, 10) : 1;
        options = { limit, page };

        const branches = req.query['branch[]'] || req.query.branch || [];
        data = {
          branchid: Array.isArray(branches) ? branches : [branches],
          starting_date: req.query.starting_date,
          ending_date: req.query.ending_date,
          kiosk_method: req.query.kiosk_method || '',
        };
      }

      const userAccess = req.user?.access?.report?.read;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      const SaleModel = this.model || Sale;
      const response = await salesService.kioskReportPage(data, options, {
        SaleModel,
      });

      if (response.status === true) {
        if (response.data && Array.isArray(response.data.list)) {
          response.data.list = response.data.list.map((item) => ({
            string_date: item.updated_date || item.date || '',
            kiosks_id: item.sales_id || '',
            ...item,
          }));
        }
        return this.success(res, response.data, response.message);
      } else {
        return this.error(res, response.message, 404);
      }
    } catch (error) {
      console.error('Error in kioskReports:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: kiosksSummaryReports()
   * Get kiosk summary reports
   */
  async kiosksSummaryReports(req, res) {
    try {
      this.setRequestContext(req);
      let data;

      if (req.kioskBranchReportParams && req.kioskBranchReportParams.data) {
        ({ data } = req.kioskBranchReportParams);
      } else {
        const branches = req.query['branch[]'] || req.query.branch || [];
        data = {
          branchid: Array.isArray(branches) ? branches : [branches],
          starting_date: req.query.starting_date,
          ending_date: req.query.ending_date,
          kiosk_method: req.query.kiosk_method || '',
        };
      }

      const userAccess = req.user?.access?.report?.read;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      const SaleModel = this.model || Sale;
      const response = await salesService.kiosksSummaryReportsPage(data, {
        SaleModel,
      });

      if (response.status === true) {
        return this.success(res, response.data, response.message);
      } else {
        return this.error(res, response.message, 404);
      }
    } catch (error) {
      console.error('Error in kiosksSummaryReports:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: kiosksGraphicalReports()
   * Get kiosk graphical reports
   */
  async kiosksGraphicalReports(req, res) {
    try {
      this.setRequestContext(req);
      let data;

      if (req.kioskBranchReportParams && req.kioskBranchReportParams.data) {
        ({ data } = req.kioskBranchReportParams);
      } else {
        const branches = req.query['branch[]'] || req.query.branch || [];
        data = {
          branchid: Array.isArray(branches) ? branches : [branches],
          starting_date: req.query.starting_date,
          ending_date: req.query.ending_date,
          kiosk_method: req.query.kiosk_method || '',
        };
      }

      const userAccess = req.user?.access?.report?.read;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      const SaleModel = this.model || Sale;
      const response = await salesService.kiosksGraphicalReportsPage(data, {
        SaleModel,
      });

      if (response.status === true) {
        return this.success(res, response.data, response.message);
      } else {
        return this.error(res, response.message, 404);
      }
    } catch (error) {
      console.error('Error in kiosksGraphicalReports:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * PHP: itemExpiryReportTable()
   * Get item expiry report
   */
  async itemExpiryReportTable(req, res) {
    try {
      // Build data/options from pre-normalised middleware output when present,
      // otherwise fall back to the legacy inline construction to avoid any
      // behaviour changes for direct/internal callers.
      let data;
      let options;

      if (
        req.itemExpiryReportParams &&
        req.itemExpiryReportParams.data &&
        req.itemExpiryReportParams.options
      ) {
        ({ data, options } = req.itemExpiryReportParams);
      } else {
        const limit = parseInt(req.query.limit, 10) > 0 ? parseInt(req.query.limit, 10) : 5;
        const page = parseInt(req.query.page, 10) > 0 ? parseInt(req.query.page, 10) : 1;
        options = { limit, page };

        const branches = req.query['branch[]'] || req.query.branch || [];
        data = {
          branchid: Array.isArray(branches) ? branches : [branches],
          starting_date: req.query.starting_date,
          ending_date: req.query.ending_date,
        };
      }

      // Apply session filtering if user has permission and dates are provided
      if (data.starting_date || data.ending_date) {
        // Debug user permissions

        const startDate = data.starting_date ? new Date(data.starting_date) : null;
        const endDate = data.ending_date ? new Date(data.ending_date) : null;

        const originalDateRange = {
          start_date: startDate || new Date(0),
          end_date: endDate || new Date(),
        };

        try {
          const filteredDateRange = await sessionFilterUtil.applySessionFilter(
            req,
            originalDateRange
          );

          // Debug date comparison

          // Update data with filtered dates
          data.starting_date = filteredDateRange.start_date;
          data.ending_date = filteredDateRange.end_date;
        } catch (error) {
          throw error;
        }
      } else {
      }

      const userAccess = req.user?.access?.report?.read;
      if (userAccess !== true) {
        return this.error(res, ERROR_MESSAGES.UNAUTHORIZED, 403);
      }

      const SaleModel = this.model || Sale;
      const response = await salesService.itemExpiryReportPage(data, options, { SaleModel });

      if (response.status === true) {
        return res.status(200).json({
          type: 'success',
          message: SUCCESS_MESSAGES.GET_SUCCESSFULLY,
          data: {
            total: response.total,
            current_page: response.current_page,
            total_pages: response.total_pages,
            per_page: response.per_page,
            list: response.list,
          },
        });
      }
    } catch (error) {
      console.error('Error in itemExpiryReportTable:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * Cancel a KOT sale
   * Frontend: PosnicPro.get('sales/cancel/' + saleId)
   * Sets the sale status to 'Cancelled' and reverses stock/wallet changes
   *
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async cancel(req, res) {
    try {
      const saleId = req.params.id;

      if (!(this.checkPermission('sales', 'delete', req.user) || this.checkPermission('sales', 'write', req.user))) {
        return this.error(res, 'You do not have permission to cancel sales', 403);
      }

      await this.ensureContext(req);

      const SaleModel = this.model || Sale;
      const sale = await salesService.getSaleById(saleId, { SaleModel });

      if (!sale) {
        return this.error(res, 'Sale not found', 404);
      }

      if (sale.status === SALE_STATUS.CANCELLED) {
        return this.error(res, 'Sale is already cancelled', 400);
      }

      // Use the delete service which handles stock reversal and wallet updates
      const result = await salesService.deleteSales([saleId], { SaleModel });

      if (result && result.status === true) {
        await writeSaleAudit(req, 'cancel', sale.sales_id || saleId, 'Sale cancelled', {
          sales_id: sale.sales_id || '',
          total: sale.sales_total || sale.total || 0,
          sale_process: sale.sale_process || '',
        });
        // Undo any loyalty this sale earned or redeemed, and free any coupon it
        // used, back up (neither ever blocks the cancel).
        try {
          await loyaltyService.reverse(sale._id || saleId, this.buildLoyaltyCtx(req));
        } catch (e) {
          console.error('[loyalty] reverse skipped:', e && e.message);
        }
        try {
          await couponService.reverse(sale._id || saleId);
        } catch (e) {
          console.error('[coupon] reverse skipped:', e && e.message);
        }
        try {
          await cashbackService.reverseForSale(sale._id || saleId);
        } catch (e) {
          console.error('[cashback] reverse skipped:', e && e.message);
        }
        // POS-side cancellation removes only its linked ZR delivery row.
        // Carrier/customer cancellations use delivery-zr/:tracking/cancel and stay in ZR history.
        const isZrSale=/ZR_EXPRESS/i.test(String(sale.delivery_provider||''))||/LIVRAISON_ZR/i.test(String(sale.payment_mode||sale.payment_method||''))||!!sale.delivery_tracking_number;
        if(isZrSale){
          try{
            const db=req.db||await BaseModel.getDb();
            const branchId=sale.branch_id||resolveBranchId(req.user,req.session)||BaseModel.currentBranch;
            const license=sale.license||req.user?.license||req.user?.license_id||BaseModel.license;
            if(db?.collection&&branchId&&license)await db.collection('zr_deliveries').deleteOne({sale_id:sale._id,branch_id:branchId,license,$or:[{status:{$ne:'ANNULEE'}},{carrier_status:{$exists:false}}]});
            else console.warn('[ZR Express] POS cancellation skipped delivery cleanup: tenant scope unavailable.');
          }catch(deliveryCleanupError){console.error('[ZR Express] POS cancellation could not remove linked delivery record:',deliveryCleanupError?.message||deliveryCleanupError);}
        }
        return this.success(res, result.data, 'Sale cancelled');
      } else {
        return this.error(res, result?.message || 'Failed to cancel sale', 500);
      }
    } catch (error) {
      console.error('Error in cancel:', error);
      return this.error(res, error.message, 500);
    }
  }

  /**
   * Get tables with active KOT orders
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async getTablesWithActiveOrders(req, res) {
    try {
      // Skip permission check for unauthenticated kiosk/mobile requests
      if (req.user && !this.checkPermission('sales', 'read', req.user)) {
        return res.status(403).json({
          status: false,
          message: 'You do not have permission to view active orders',
          data: [],
        });
      }

      if (req.user) await this.ensureContext(req);

      // Resolve branch from request or context; fall back to body for kiosk
      const branchContext = req.user ? this.resolveBranchContext(req) : null;
      const branchId = branchContext?.branch_id || req.body?.branch_id || req.query?.branch_id;

      if (!branchId) {
        return res.status(400).json({
          status: false,
          message: 'Branch context required',
          data: [],
        });
      }

      /*
       * SOMEBODY IS WORKING THIS FLOOR.
       *
       * Owner: "polling should happen only when app connected and logged in
       * corrently acitve. otherwise there is no app and no one going to give
       * anything then its waste of time polling stuff."
       *
       * This is the signal that makes that possible. A handset asks for this
       * list every few seconds for as long as a waiter has the app open, so
       * noting the time here tells the till - which cannot know - whether the
       * cloud is worth asking quickly or slowly. It costs a Map write.
       *
       * helpers/print-pace.js turns it into the pace, and claimPrintJobs sends
       * that pace back with every answer.
       */
      require('../helpers/print-pace').seenOnTheFloor(branchId);

      // getTablesWithActiveOrders is in sales.service.js which is required as salesService
      const result = await salesService.getTablesWithActiveOrders(branchId);

      if (result.status) {
        return res.status(200).json({
          type: 'success',
          status: true,
          message: result.message,
          data: result.data,
        });
      } else {
        return res.status(404).json({
          type: 'error',
          status: false,
          message: result.message,
          data: result.data,
        });
      }
    } catch (error) {
      console.error('Error in getTablesWithActiveOrders:', error);
      return res.status(500).json({
        type: 'error',
        status: false,
        message: 'An error occurred while fetching active orders',
        data: [],
      });
    }
  }
}

module.exports = new SalesController();
/*
 * Exposed for tests: the discount-cap estimate decides whether a sale is
 * refused for want of manager approval, and it is worth pinning directly
 * rather than only through a full request.
 */
module.exports.estimateManualDiscountPct = estimateManualDiscountPct;
module.exports.auditNumber = auditNumber;
