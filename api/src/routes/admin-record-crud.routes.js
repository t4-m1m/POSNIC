'use strict';

const express = require('express');
const { ObjectId } = require('mongodb');
const { protect } = require('../middleware/auth');
const BaseModel = require('../models/base.model');
const userController = require('../controllers/users.controller');
const { persistAdminRecord } = require('../services/admin-record-crud.service');

const router = express.Router();
router.use(protect);
const asId = value => {
  if (value instanceof ObjectId) return value;
  if (value && typeof value === 'object') value = value.$oid || value._id || value.id || value.branch_id;
  return value && ObjectId.isValid(String(value)) ? new ObjectId(String(value)) : null;
};
function elevated(user = {}) {
  const values = [user.usertype, user.role?.name || user.role?.role || user.role, user.role_name, user.user_type, user.userType, user.type]
    .filter(value => value !== undefined && value !== null && value !== '')
    .map(value => String(value).trim().toLowerCase().replace(/[\s-]+/g, '_'));
  return [user.is_admin, user.isAdmin, user.is_super_admin, user.isSuperAdmin, user.admin, user.super_admin]
    .some(value => [true, 'true', 1, '1'].includes(value)) ||
    values.some(value => ['admin', 'administrator', 'owner', 'super_admin', 'superadmin', 'super_administrator', 'manager', 'store_manager'].includes(value));
}
function canManage(user, kind) {
  if (elevated(user)) return true;
  try {
    if (kind === 'user') return userController.checkPermission('user', 'write', user) === true;
    return userController.checkPermission('hr', 'write', user) === true ||
      userController.checkPermission('user', 'write', user) === true;
  } catch (_) { return false; }
}
async function hydrateContext(req) {
  const user = req.user || {};
  const licenseId = asId(req.tenantContext?.licenseId || req.hrContext?.license ||
    req.session?.licenseId || req.session?.license || user.license || user.license_id || BaseModel.license);
  if (!licenseId) throw Object.assign(new Error('Contexte boutique introuvable. Reconnectez-vous puis réessayez.'), { status: 400 });
  let branchId = asId(req.hrContext?.branchId || req.tenantContext?.branchId ||
    req.session?.selectedBranchId || req.session?.branch_id || req.body?.branch_id ||
    user.branch_id || user.default_branch_id || user.branch?._id || user.branch_access?.[0]?.branch_id ||
    BaseModel.currentBranch);
  if (!branchId) {
    const database = req.db || await BaseModel.getDb();
    const choices = await database.collection('branches').find({ license: licenseId }, { maxTimeMS: 4000 })
      .project({ _id: 1 }).limit(2).toArray();
    if (choices.length === 1) branchId = choices[0]._id;
  }
  req.tenantContext = { ...(req.tenantContext || {}), licenseId, branchId };
  req.hrContext = {
    ...(req.hrContext || {}),
    license: licenseId,
    branchId,
    userId: user._id || null,
    username: String(user.username || user.name || user.email || 'system'),
  };
}
async function handle(req, res, kind, id) {
  try {
    if (!['vendor', 'employee', 'user'].includes(kind)) {
      return res.status(404).json({ success: false, status: false, message: 'Type de fiche administrative invalide.' });
    }
    if (!canManage(req.user, kind)) {
      return res.status(403).json({ success: false, status: false, message: 'Accès refusé pour gérer cette fiche.' });
    }
    await hydrateContext(req);
    const record = await persistAdminRecord(req, kind, id);
    const savedId = String(record?._id || record?.id || '');
    if (!savedId) throw Object.assign(new Error('La base n’a pas confirmé l’identifiant du document enregistré.'), { status: 503 });
    return res.status(id ? 200 : 201).json({
      success: true, status: true, id: savedId, data: record,
      message: id ? 'Fiche modifiée et relue depuis la base.' : 'Fiche créée et relue depuis la base.',
    });
  } catch (error) {
    console.error('[admin-record-crud] persistence error:', { kind, id, message: error.message, stack: error.stack });
    return res.status(error.status || 500).json({
      success: false, status: false, message: error.message || 'Échec de sauvegarde.',
    });
  }
}
router.post('/:kind', (req, res) => handle(req, res, String(req.params.kind || '').toLowerCase(), ''));
router.put('/:kind/:id', (req, res) => handle(req, res, String(req.params.kind || '').toLowerCase(), String(req.params.id || '')));
module.exports = router;
