'use strict';

const BaseController = require('./base.controller');
const CreditService = require('../services/credit.service');
const BaseModel = require('../models/base.model');

class CreditController extends BaseController {
  constructor() {
    super();
    this.service = new CreditService();
  }

  _ctx(req) {
    const u = req.user || {};
    const t = req.tenantContext || {};
    return {
      branchId: t.branchId || u.branch_id || u.branchId || BaseModel.currentBranch || null,
      branchName: t.branchName || u.branch_name || BaseModel.currentBranchName || '',
      userName: u.name || u.username || u.email || '',
      userId: u._id || u.id || null,
      currency: t.currency || u.currency_type || '',
    };
  }

  _canWrite(req) {
    return req.user?.access?.branch?.write !== false;
  }

  /** GET /credit/settings - this branch's credit + reminder rules. */
  async getSettings(req, res) {
    try {
      const ctx = this._ctx(req);
      const data = await this.service.getSettings(ctx.branchId);
      return this.success(res, data, 'Credit settings');
    } catch (e) {
      console.error('Error in credit.getSettings:', e);
      return this.error(res, e.message, 500);
    }
  }

  /** PUT /credit/settings - save the credit + reminder rules. */
  async saveSettings(req, res) {
    try {
      if (!this._canWrite(req)) return this.error(res, 'Unauthorized', 403);
      const ctx = this._ctx(req);
      const data = await this.service.saveSettings(ctx.branchId, req.body || {}, ctx);
      return this.success(res, data, 'Credit settings saved');
    } catch (e) {
      console.error('Error in credit.saveSettings:', e);
      return this.error(res, e.message, 500);
    }
  }

  /** GET /credit/outstanding - customers who owe money (khata), most first. */
  async outstanding(req, res) {
    try {
      const ctx = this._ctx(req);
      const minDue = Number(req.query.minDue) || 0;
      const r = await this.service.outstanding(ctx.branchId, { minDue });
      return this.success(res, r.data, r.message);
    } catch (e) {
      console.error('Error in credit.outstanding:', e);
      return this.error(res, e.message, 500);
    }
  }

  /** GET /credit/ledger/:customerId - unpaid sale balances for one customer. */
  async ledger(req, res) {
    try {
      const ctx = this._ctx(req);
      const rows = await this.service.ledger(req.params.customerId, ctx.branchId);
      return this.success(res, rows, 'Customer debt ledger');
    } catch (e) {
      console.error('Error in credit.ledger:', e);
      return this.error(res, e.message, 400);
    }
  }

  /** POST /credit/void/:customerId/:transactionId - neutralize an incorrect imported debt. */
  async voidDebt(req, res) {
    try {
      if (!this._canWrite(req)) return this.error(res, 'Unauthorized', 403);
      const ctx = this._ctx(req);
      const data = await this.service.voidIncorrectDebt(req.params.customerId, req.params.transactionId, req.body || {}, ctx);
      return this.success(res, data, 'Incorrect debt neutralized');
    } catch (e) {
      console.error('Error in credit.voidDebt:', e);
      return this.error(res, e.message, /changed while correcting/.test(e.message) ? 409 : 400);
    }
  }

  /** POST /credit/settle/:customerId - collect money against original sale balances. */
  async settle(req, res) {
    try {
      // This route is already protected by authenticated-session middleware.
      // The outstanding/ledger endpoints are available to signed-in staff who
      // can access the debt page; collecting against that same branch ledger
      // must not require branch-administration or customer-write permission.
      const ctx = this._ctx(req);
      const data = await this.service.settleDebt(req.params.customerId, req.body || {}, ctx);
      return this.success(res, data, 'Debt payment recorded');
    } catch (e) {
      console.error('Error in credit.settle:', e);
      return this.error(res, e.message, /changed during collection/.test(e.message) ? 409 : 400);
    }
  }

  /** GET /credit/check-limit?customerId=&amount= - would this credit sale fit? */
  async checkLimit(req, res) {
    try {
      const ctx = this._ctx(req);
      const { customerId, amount } = req.query || {};
      const r = await this.service.checkCreditLimit(customerId, Number(amount) || 0, ctx.branchId);
      return this.success(res, r, 'Credit limit check');
    } catch (e) {
      console.error('Error in credit.checkLimit:', e);
      return this.error(res, e.message, 500);
    }
  }

  /** POST /credit/reminder/:customerId - send one customer their reminder now. */
  async sendReminder(req, res) {
    try {
      if (!this._canWrite(req)) return this.error(res, 'Unauthorized', 403);
      const ctx = this._ctx(req);
      const dryRun = (req.body || {}).dryRun === true || (req.body || {}).dryRun === 'true';
      const r = await this.service.sendReminder(req.params.customerId, {
        branchId: ctx.branchId,
        ctx,
        dryRun,
      });
      if (!r.status) return this.error(res, r.message, 400, r.data);
      return this.success(res, r.data, r.message);
    } catch (e) {
      console.error('Error in credit.sendReminder:', e);
      return this.error(res, e.message, 500);
    }
  }


  /** POST /credit/whatsapp-reminders - manually send filtered WhatsApp debt reminders. */
  async sendWhatsAppReminders(req, res) {
    try {
      if (!this._canWrite(req)) return this.error(res, 'Unauthorized', 403);
      const ctx = this._ctx(req);
      const body = req.body || {};
      const result = await this.service.sendWhatsAppReminders(ctx.branchId, {
        customerIds: Array.isArray(body.customer_ids) ? body.customer_ids : [],
        minDue: Number(body.min_due) || 0,
        minAgeDays: Number(body.min_age_days) || 0,
        ctx,
        dryRun: body.dryRun === true || body.dryRun === 'true'
      });
      return this.success(res, result, 'WhatsApp debt reminder run completed');
    } catch (error) {
      console.error('Error in credit.sendWhatsAppReminders:', error);
      return this.error(res, error.message, 500);
    }
  }

  /** POST /credit/run-reminders - remind every outstanding customer (cron/manual). */
  async runReminders(req, res) {
    try {
      if (!this._canWrite(req)) return this.error(res, 'Unauthorized', 403);
      const ctx = this._ctx(req);
      const dryRun = (req.body || {}).dryRun === true || (req.body || {}).dryRun === 'true';
      const r = await this.service.runReminders(ctx.branchId, { ctx, dryRun });
      return this.success(res, r.data, r.message);
    } catch (e) {
      console.error('Error in credit.runReminders:', e);
      return this.error(res, e.message, 500);
    }
  }
}

module.exports = new CreditController();
