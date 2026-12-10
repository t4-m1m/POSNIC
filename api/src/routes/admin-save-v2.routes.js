'use strict';
const express = require('express');
const { ObjectId } = require('mongodb');
const bcrypt = require('bcryptjs');
const { protect } = require('../middleware/auth');
const BaseModel = require('../models/base.model');
const userController = require('../controllers/users.controller');

const router = express.Router();
router.use(protect);

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => { const error = new Error(message); error.status = 504; reject(error); }, ms); })]).finally(() => clearTimeout(timer));
}
function fail(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  throw error;
}
function objectId(value) {
  if (value instanceof ObjectId) return value;
  if (value && typeof value === 'object') value = value.$oid || value._id || value.id || value.branch_id;
  return value && ObjectId.isValid(String(value)) ? new ObjectId(String(value)) : null;
}
function clean(value, max = 160) { return String(value ?? '').trim().slice(0, max); }
function elevated(user = {}) {
  const values = [user.usertype, user.role?.name || user.role?.role || user.role, user.role_name, user.user_type, user.userType, user.type]
    .filter(Boolean).map(value => String(value).trim().toLowerCase().replace(/[\s-]+/g, '_'));
  return [user.is_admin, user.isAdmin, user.is_super_admin, user.isSuperAdmin, user.admin, user.super_admin]
    .some(value => [true, 'true', 1, '1'].includes(value)) ||
    values.some(value => ['admin','administrator','owner','super_admin','superadmin','super_administrator','manager','store_manager'].includes(value));
}
function canWrite(user, kind) {
  if (elevated(user)) return true;
  try {
    if (kind === 'user') return userController.checkPermission('user', 'write', user) === true;
    return userController.checkPermission('hr', 'write', user) === true ||
      userController.checkPermission('user', 'write', user) === true;
  } catch (_) { return false; }
}
async function context(req, kind) {
  const user = req.user || {};
  const licenseId = objectId(req.tenantContext?.licenseId || req.session?.licenseId ||
    req.session?.license || user.license || user.license_id || BaseModel.license);
  if (!licenseId) fail('Boutique introuvable dans la session. Reconnectez-vous.', 400);
  let database = req.db;
  if (!database || typeof database.collection !== 'function') {
    try { database = await withTimeout(BaseModel.getDb(), 3000, 'Connexion à la base trop lente. Réessayez.'); } catch (_) { database = null; }
  }
  if (!database || typeof database.collection !== 'function') fail('Connexion à la base indisponible. Réessayez.', 503);
  let branchId = objectId(req.tenantContext?.branchId || req.session?.selectedBranchId ||
    req.session?.branch_id || req.body?.branch_id || user.branch_id || user.default_branch_id ||
    user.branch?._id || user.branch_access?.[0]?.branch_id || BaseModel.currentBranch);
  const branches = database.collection('branches');
  if (!branchId && kind !== 'user') {
    const choices = await branches.find({ license: licenseId }, { maxTimeMS: 3000 }).project({ _id: 1 }).limit(2).maxTimeMS(3000).toArray();
    if (choices.length === 1) branchId = choices[0]._id;
    else if (choices.length > 1) fail('Sélectionnez une agence active avant d’enregistrer.', 400);
  }
  let branchCount = 0;
  if (branchId) {
    const branch = await branches.findOne({ _id: branchId, license: licenseId }, { maxTimeMS: 3000 });
    if (!branch) fail('Agence active introuvable dans cette boutique.', 404);
    branchCount = await branches.countDocuments({ license: licenseId }, { maxTimeMS: 3000 });
  }
  return {
    db: database, license: licenseId, branchId, branchCount,
    actor: clean(user.username || user.name || user.email || 'system', 100),
    actorId: objectId(user._id || user.id),
  };
}
function amount(value, label) {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n) || n < 0 || n > 1e12) fail(label + ' invalide.');
  return Math.round((n + Number.EPSILON) * 100) / 100;
}
function validDate(value, label) {
  const date = value ? new Date(value) : new Date();
  if (!Number.isFinite(date.getTime())) fail(label + ' invalide.');
  return date;
}
function publicDoc(doc) {
  if (!doc) return null;
  const out = { ...doc, _id: String(doc._id) };
  for (const key of ['password', 'userkey', 'apikey']) delete out[key];
  if (out.branch_id) out.branch_id = String(out.branch_id);
  if (out.branch) out.branch = String(out.branch);
  return out;
}
async function saveWorker(ctx, kind, body, user) {
  const col = ctx.db.collection('hr_workers');
  const id = clean(body.id, 80);
  const isVendor = kind === 'vendor';
  const name = clean(body.name);
  if (!name) fail('Le nom complet est obligatoire.');
  const now = new Date();
  const fields = isVendor ? {
    name, job_title: clean(body.job_title || 'Vendeur', 80), phone: clean(body.phone, 60),
    badge_color: clean(body.badge_color || '#2563eb', 32),
    active: ![false, 'false', 0, '0'].includes(body.active),
    updated_at: now, updated_by_name: ctx.actor,
  } : {
    name, job_title: clean(body.job_title, 80), phone: clean(body.phone, 60),
    monthly_salary: amount(body.monthly_salary, 'Salaire mensuel'),
    hourly_rate: amount(body.hourly_rate, 'Taux horaire'),
    start_date: validDate(body.start_date, 'Date d’embauche'),
    active: ![false, 'false', 0, '0'].includes(body.active),
    notes: clean(body.notes, 2000), updated_at: now, updated_by_name: ctx.actor,
  };
  const scope = ctx.branchId
    ? (ctx.branchCount === 1 ? { $or: [{ branch_id: ctx.branchId }, { branch_id: { $exists: false } }] } : { branch_id: ctx.branchId })
    : { branch_id: { $exists: false } };
  if (isVendor) {
    if (id && !id.startsWith('legacy-cashier:') && !ObjectId.isValid(id)) fail('Identifiant vendeur invalide.');
    const existing = await col.find({ license: ctx.license, ...scope, deleted: { $ne: true } }, { maxTimeMS: 5000 })
      .project({ _id: 1, name: 1 }).maxTimeMS(5000).toArray();
    const normalizeName = value => String(value || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('fr');
    const duplicate = existing.find(row => normalizeName(row.name) === normalizeName(name) && String(row._id) !== id);
    if (duplicate) fail('Un vendeur portant ce nom existe déjà dans cette agence.', 409);
  }
  if (id && !id.startsWith('legacy-cashier:')) {
    if (!ObjectId.isValid(id)) fail('Identifiant de fiche invalide.');
    const filter = { _id: new ObjectId(id), license: ctx.license, ...scope, deleted: { $ne: true } };
    const result = await col.updateOne(filter, { $set: fields }, { maxTimeMS: 5000 });
    if (!result.matchedCount) fail('Fiche introuvable dans cette agence. Actualisez la liste.', 404);
    const saved = await col.findOne(filter, { maxTimeMS: 5000 });
    if (!saved) fail('La mise à jour n’a pas pu être relue. Ne recréez pas la fiche; actualisez la liste.', 503);
    return publicDoc(saved);
  }
  const record = {
    ...fields, license: ctx.license, ...(ctx.branchId ? { branch_id: ctx.branchId } : {}),
    ...(isVendor ? { monthly_salary: 0, hourly_rate: 0, notes: '', start_date: now } : {}),
    created_at: now, created_by: ctx.actorId, created_by_name: ctx.actor,
  };
  if (id.startsWith('legacy-cashier:')) {
    if (!isVendor || !ctx.branchId) fail('Vendeur historique introuvable dans cette agence.', 404);
    let oldName;
    try { oldName = decodeURIComponent(id.slice('legacy-cashier:'.length)).trim(); }
    catch (_) { fail('Identifiant vendeur historique invalide.'); }
    const branches = ctx.db.collection('branches');
    const branch = await branches.findOne({ _id: ctx.branchId, license: ctx.license }, { maxTimeMS: 3000 });
    const names = Array.isArray(branch?.cashier_names) ? branch.cashier_names.map(v => String(v || '').trim()).filter(Boolean) : [];
    const index = names.findIndex(v => v.toLocaleLowerCase('fr') === oldName.toLocaleLowerCase('fr'));
    if (index < 0) fail('Vendeur historique introuvable.', 404);
    const inserted = await col.insertOne(record, { maxTimeMS: 5000 });
    if (!inserted.insertedId) fail('La base n’a pas confirmé la création.', 503);
    names.splice(index, 1);
    // The durable worker row is primary. A legacy branch mirror is cleanup only;
    // it must never turn a successful insert into a reported failed save.
    await branches.updateOne({ _id: ctx.branchId, license: ctx.license }, { $set: { cashier_names: names, updated_at: now } }, { maxTimeMS: 3000 }).catch(error => console.warn('[admin-save-v2] legacy vendor mirror:', error.message));
    const saved = await col.findOne({ _id: inserted.insertedId, license: ctx.license }, { maxTimeMS: 5000 });
    if (!saved) fail('La création a été reçue mais sa confirmation manque. Actualisez avant de réessayer.', 503);
    return publicDoc(saved);
  }
  const inserted = await col.insertOne(record, { maxTimeMS: 5000 });
  if (!inserted.insertedId) fail('La base n’a pas confirmé la création.', 503);
  const saved = await col.findOne({ _id: inserted.insertedId, license: ctx.license }, { maxTimeMS: 5000 });
  if (!saved) fail('La création a été reçue mais sa confirmation manque. Actualisez avant de réessayer.', 503);
  return publicDoc(saved);
}
function defaultAccess(role) {
  const access = {};
  for (const key of ['dashboard','sales','receiving','customer','supplier','category','item','expense','branch','report','user']) {
    const allow = role === 'admin' || (role === 'manager' && !['branch','user'].includes(key));
    access[key] = { read: allow, write: allow, delete: allow };
  }
  if (role === 'cashier' || role === 'staff') {
    access.dashboard = { read: true, write: false, delete: false };
    access.sales = { read: true, write: true, delete: false };
    access.customer = { read: true, write: true, delete: false };
    access.item = { read: true, write: false, delete: false };
  }
  access.extensions = { read: false, write: false, manage: false };
  access.pos = {};
  return access;
}
async function saveUser(ctx, body, user) {
  const col = ctx.db.collection('users');
  const id = clean(body.id, 80);
  if (id && !ObjectId.isValid(id)) fail('Identifiant utilisateur invalide.');
  const username = clean(body.username || body.name, 30);
  const firstname = clean(body.firstname, 40);
  const lastname = clean(body.lastname, 40);
  const email = clean(body.email, 160).toLowerCase();
  const roleValue = clean(body.role || body.usertype || 'cashier', 40).toLowerCase();
  const role = ['admin','manager','cashier','staff'].includes(roleValue) ? roleValue : 'cashier';
  const enabled = body.activate !== undefined
    ? [true, 'true', 1, '1', 'on'].includes(body.activate)
    : String(body.user_status || 'active').toLowerCase() === 'active';
  const password = typeof body.password === 'string' ? body.password.trim() : '';
  if (!/^[a-zA-Z0-9_-]{3,30}$/.test(username)) fail('Identifiant invalide : 3 à 30 lettres, chiffres, tirets ou underscores.');
  if (firstname.length < 3) fail('Le prénom doit contenir au moins 3 caractères.');
  if (lastname.length > 40) fail('Le nom de famille ne peut pas dépasser 40 caractères.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail('Adresse e-mail invalide.');
  if (!id && (password.length < 6 || password.length > 72)) fail('Un mot de passe de 6 caractères minimum est obligatoire.');
  if (password && (password.length < 6 || password.length > 72)) fail('Le mot de passe doit contenir entre 6 et 72 caractères.');
  const userId = id ? new ObjectId(id) : null;
  const duplicate = await col.findOne({
    license: ctx.license,
    $or: [{ username }, { user_name: username }, { email }],
    ...(userId ? { _id: { $ne: userId } } : {}),
  }, { projection: { _id: 1, email: 1 }, maxTimeMS: 3000 });
  if (duplicate) fail(duplicate.email === email ? 'Cette adresse e-mail est déjà utilisée.' : 'Cet identifiant est déjà utilisé.', 409);
  const now = new Date();
  const fields = {
    name: [firstname, lastname].filter(Boolean).join(' '),
    username, user_name: username, firstname, lastname, email,
    usertype: role, role, activate: enabled, isActive: enabled,
    status: enabled ? 'active' : 'inactive', updated_date: now, updated_by: ctx.actor,
  };
  let branchDocs = [];
  const branchRows = Array.isArray(body.branch_data) ? body.branch_data : [];
  let branchIds = branchRows.map(row => objectId(row?.branch_id || row?.id)).filter(Boolean);
  if (!branchIds.length && body.branch_id) {
    const value = objectId(body.branch_id);
    if (value) branchIds = [value];
  }
  if (!branchIds.length && !id) {
    const fallback = ctx.branchId;
    if (fallback) branchIds = [fallback];
  }
  if (branchIds.length) {
    branchIds = [...new Map(branchIds.map(value => [String(value), value])).values()];
    branchDocs = await ctx.db.collection('branches').find({ _id: { $in: branchIds }, license: ctx.license }, { maxTimeMS: 3000 }).toArray();
    if (branchDocs.length !== branchIds.length) fail('Une agence sélectionnée est introuvable dans cette boutique.', 400);
  } else if (!id) {
    const choices = await ctx.db.collection('branches').find({ license: ctx.license }, { maxTimeMS: 3000 }).limit(2).toArray();
    if (choices.length !== 1) fail(choices.length ? 'Sélectionnez une agence avant de créer cet utilisateur.' : 'Aucune agence trouvée pour cette boutique.', 400);
    branchDocs = choices;
    branchIds = [choices[0]._id];
  }
  if (branchDocs.length) {
    fields.branch_id = branchDocs[0]._id;
    fields.branch = branchDocs[0]._id;
    fields.branch_access = branchDocs.map(branch => ({
      branch_id: branch._id,
      branch_name: String(branch.branch_name || 'Boutique'),
      branch_image: String(branch.logo || 'store.png'),
    }));
    fields.printing_design = branchDocs.map(branch => ({
      branch_id: branch._id,
      printing_design: branch.print_type !== undefined ? true : 'standard',
      printing_max_char: branch.print_character !== undefined ? true : 'default',
      printing_size: branch.print_size !== undefined ? true : 'receipt_medium',
    }));
  }
  if (password) {
    fields.password = await bcrypt.hash(Buffer.from(password).toString('base64'), 10);
    fields.passwordChangedAt = new Date(Date.now() - 1000);
  }
  let saved;
  if (userId) {
    const existingUser = await col.findOne({ _id: userId, license: ctx.license }, { projection: { role: 1, usertype: 1 }, maxTimeMS: 3000 });
    if (!existingUser) fail('Utilisateur introuvable dans cette boutique. Actualisez la liste.', 404);
    const previousRole = clean(existingUser.role || existingUser.usertype || 'cashier', 40).toLowerCase();
    if (previousRole !== role) {
      fields.access = defaultAccess(role);
      fields.access_overrides = {};
    }
    const result = await col.updateOne({ _id: userId, license: ctx.license }, { $set: fields }, { maxTimeMS: 5000 });
    if (!result.matchedCount) fail('Utilisateur introuvable dans cette boutique. Actualisez la liste.', 404);
    saved = await col.findOne({ _id: userId, license: ctx.license }, { projection: { password: 0, userkey: 0, apikey: 0 }, maxTimeMS: 5000 });
    if (!saved) fail('La mise à jour utilisateur n’a pas pu être relue. Actualisez avant de réessayer.', 503);
  } else {
    const access = defaultAccess(role);
    const record = {
      ...fields, license: ctx.license, access, access_overrides: {}, role_id: null,
      registers: [], plan: user.plan || { name: 'premium', max_sales: 'unlimited' },
      image: '', phone: '', apikey: '', register_status: 'Closed',
      created_date: now, created_by: ctx.actor, userkey: await bcrypt.hash(require('crypto').randomBytes(32).toString('hex'), 10),
    };
    const inserted = await col.insertOne(record, { maxTimeMS: 5000 });
    if (!inserted.insertedId) fail('La base n’a pas confirmé la création du compte.', 503);
    saved = await col.findOne({ _id: inserted.insertedId, license: ctx.license }, { projection: { password: 0, userkey: 0, apikey: 0 }, maxTimeMS: 5000 });
    if (!saved) fail('La création du compte a été reçue mais sa confirmation manque. Actualisez avant de réessayer.', 503);
  }
  if (branchDocs.length && saved?._id) {
    Promise.all(branchDocs.map(branch => ctx.db.collection('branches').updateOne(
      { _id: branch._id, license: ctx.license },
      { $addToSet: { user_access: { user_id: saved._id, user_name: username, user_image: saved.image || '' } } },
      { maxTimeMS: 3000 }
    ))).catch(error => console.warn('[admin-save-v2] branch access mirror:', error.message));
  }
  return publicDoc(saved);
}
router.post('/:kind', async (req, res) => {
  const started = Date.now();
  const kind = String(req.params.kind || '').toLowerCase();
  try {
    if (!['vendor','employee','user'].includes(kind)) fail('Cette sauvegarde indépendante est réservée aux vendeurs, employés et utilisateurs.', 404);
    if (!canWrite(req.user, kind)) fail('Accès refusé pour gérer cette fiche.', 403);
    const body = req.body || {};
    const record = await withTimeout((async () => {
      const ctx = await context(req, kind);
      return kind === 'user'
        ? await saveUser(ctx, body, req.user || {})
        : await saveWorker(ctx, kind, body, req.user || {});
    })(), 10000, 'Enregistrement trop lent : le serveur n’a pas confirmé la modification. Actualisez la liste avant de réessayer.');
    return res.status(body.id ? 200 : 201).json({
      success: true, status: true, id: record._id, data: record,
      message: 'Enregistrement confirmé.', elapsed_ms: Date.now() - started,
    });
  } catch (error) {
    console.error('[admin-save-v2]', { kind, message: error.message, elapsed_ms: Date.now() - started });
    return res.status(error.status || 500).json({
      success: false, status: false, message: error.message || 'Échec de sauvegarde.',
      elapsed_ms: Date.now() - started,
    });
  }
});
module.exports = router;
