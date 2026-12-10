'use strict';

const { ObjectId } = require('mongodb');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const BaseModel = require('../models/base.model');

const fail = (message, status = 400) => {
  const error = new Error(message);
  error.status = status;
  throw error;
};
const oid = value => {
  if (value instanceof ObjectId) return value;
  if (value && typeof value === 'object') value = value.$oid || value._id || value.id || value.branch_id;
  return value && ObjectId.isValid(String(value)) ? new ObjectId(String(value)) : null;
};
const amount = (value, label) => {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n) || n < 0 || n > 1e12) fail(label + ' invalide.');
  return Math.round((n + Number.EPSILON) * 100) / 100;
};
const date = (value, label) => {
  const result = value ? new Date(value) : new Date();
  if (!Number.isFinite(result.getTime())) fail(label + ' invalide.');
  return result;
};
const after = result => result && Object.prototype.hasOwnProperty.call(result, 'value') ? result.value : result;

async function resolveHrScope(req) {
  const { license, branchId: activeBranch, username, userId } = req.hrContext || {};
  if (!license) fail('Contexte boutique introuvable.', 400);
  const db = await BaseModel.getDb();
  const workers = db.collection('hr_workers');
  const branches = db.collection('branches');
  let branchId = oid(activeBranch) || oid(req.body?.branch_id);
  let branch = branchId ? await branches.findOne({ _id: branchId, license }, { maxTimeMS: 2500 }) : null;
  if (branchId && !branch) fail('Agence active introuvable.', 404);
  if (!branchId) {
    const choices = await branches.find({ license }, { maxTimeMS: 2500 }).project({ _id: 1, cashier_names: 1 }).limit(2).toArray();
    if (choices.length > 1) fail('Sélectionnez une agence avant d’enregistrer cette fiche.', 400);
    if (choices.length === 1) { branch = choices[0]; branchId = branch._id; }
  }
  // In a single-branch installation, keep supporting older records that were
  // created before branch_id was populated. Multi-branch writes stay isolated.
  const branchCount = branchId && typeof branches.countDocuments === 'function'
    ? await branches.countDocuments({ license }, { maxTimeMS: 2000 })
    : (branchId ? 2 : 0);
  const workerBranchFilter = branchId
    ? (branchCount === 1 ? { $or: [{ branch_id: branchId }, { branch_id: { $exists: false } }] } : { branch_id: branchId })
    : { branch_id: { $exists: false } };
  return { license, username: String(username || 'system'), userId, db, workers, branches, branchId, branch, workerBranchFilter };
}

function recordActive(value) {
  return value !== false && ![false, 'false', 0, '0'].includes(value);
}

async function saveAdminVendor(req) {
  const body = req.body || {};
  const { license, username, userId, workers, branches, branchId, branch, workerBranchFilter } = await resolveHrScope(req);
  const id = String(body.id || '').trim();
  const name = String(body.name || '').trim();
  if (!name) fail('Le nom complet est obligatoire.');
  if (name.length > 160) fail('Le nom est trop long.');
  const now = new Date();
  const fields = {
    name,
    job_title: String(body.job_title || 'Vendeur').trim().slice(0, 80),
    phone: String(body.phone || '').trim().slice(0, 60),
    badge_color: String(body.badge_color || '#2563eb').slice(0, 32),
    active: recordActive(body.active),
    updated_at: now,
    updated_by_name: username,
  };

  if (id && !id.startsWith('legacy-cashier:')) {
    if (!ObjectId.isValid(id)) fail('Identifiant vendeur invalide.');
    const saved = after(await workers.findOneAndUpdate(
      { _id: new ObjectId(id), license, ...workerBranchFilter, deleted: { $ne: true } },
      { $set: fields },
      { returnDocument: 'after', maxTimeMS: 4000 }
    ));
    if (!saved) fail('Vendeur introuvable. Rechargez la liste et réessayez.', 404);
    return { ...saved, _id: String(saved._id), ...(saved.branch_id ? { branch_id: String(saved.branch_id) } : {}) };
  }

  if (id.startsWith('legacy-cashier:')) {
    if (!branchId || !branch) fail('Vendeur historique introuvable.', 404);
    let oldName;
    try { oldName = decodeURIComponent(id.slice('legacy-cashier:'.length)).trim(); }
    catch (_) { fail('Identifiant vendeur historique invalide.'); }
    const names = Array.isArray(branch.cashier_names) ? branch.cashier_names.map(v => String(v || '').trim()).filter(Boolean) : [];
    const index = names.findIndex(v => v.toLocaleLowerCase('fr') === oldName.toLocaleLowerCase('fr'));
    if (index < 0) fail('Vendeur historique introuvable.', 404);
    const record = { ...fields, license, branch_id: branchId, monthly_salary: 0, hourly_rate: 0, notes: '', start_date: now,
      created_at: now, created_by: userId, created_by_name: username };
    const inserted = await workers.insertOne(record, { maxTimeMS: 4000 });
    if (!inserted.insertedId) fail('La base n’a pas confirmé la création du vendeur.', 500);
    names.splice(index, 1);
    await branches.updateOne({ _id: branchId, license }, { $set: { cashier_names: names, updated_at: now } }, { maxTimeMS: 2500 }).catch(error => {
      console.warn('[admin records] legacy cashier mirror sync:', error.message);
    });
    return { ...record, _id: String(inserted.insertedId), branch_id: String(branchId) };
  }

  const record = { ...fields, license, ...(branchId ? { branch_id: branchId } : {}),
    monthly_salary: 0, hourly_rate: 0, notes: '', start_date: now,
    created_at: now, created_by: userId, created_by_name: username };
  const inserted = await workers.insertOne(record, { maxTimeMS: 4000 });
  if (!inserted.insertedId) fail('La base n’a pas confirmé la création du vendeur.', 500);
  return { ...record, _id: String(inserted.insertedId), ...(branchId ? { branch_id: String(branchId) } : {}) };
}

async function saveAdminEmployee(req) {
  const body = req.body || {};
  const { license, username, userId, workers, branchId, workerBranchFilter } = await resolveHrScope(req);
  const id = String(body.id || '').trim();
  const name = String(body.name || '').trim();
  if (!name) fail('Le nom complet est obligatoire.');
  if (name.length > 160) fail('Le nom est trop long.');
  const monthlySalary = amount(body.monthly_salary, 'Salaire mensuel');
  const hourlyRate = amount(body.hourly_rate, 'Taux horaire');
  const startDate = date(body.start_date, 'Date d’embauche');
  const now = new Date();
  const fields = {
    name,
    job_title: String(body.job_title || '').trim().slice(0, 80),
    phone: String(body.phone || '').trim().slice(0, 60),
    monthly_salary: monthlySalary,
    hourly_rate: hourlyRate,
    start_date: startDate,
    active: recordActive(body.active),
    notes: String(body.notes || '').trim().slice(0, 2000),
    updated_at: now,
    updated_by_name: username,
  };
  if (id) {
    if (!ObjectId.isValid(id)) fail('Identifiant employé invalide.');
    const saved = after(await workers.findOneAndUpdate(
      { _id: new ObjectId(id), license, ...workerBranchFilter, deleted: { $ne: true } },
      { $set: fields },
      { returnDocument: 'after', maxTimeMS: 4000 }
    ));
    if (!saved) fail('Employé introuvable dans cette agence.', 404);
    return { ...saved, _id: String(saved._id), ...(saved.branch_id ? { branch_id: String(saved.branch_id) } : {}) };
  }
  const record = { ...fields, license, ...(branchId ? { branch_id: branchId } : {}),
    created_at: now, created_by: userId, created_by_name: username };
  const inserted = await workers.insertOne(record, { maxTimeMS: 4000 });
  if (!inserted.insertedId) fail('La base n’a pas confirmé la création de l’employé.', 500);
  return { ...record, _id: String(inserted.insertedId), ...(branchId ? { branch_id: String(branchId) } : {}) };
}

async function persistUserRecord(req) {
  const body = req.body || {};
  const id = String(body.id || '').trim();
  if (id && !ObjectId.isValid(id)) fail('Identifiant utilisateur invalide.');
  const username = String(body.username || body.name || '').trim();
  const firstname = String(body.firstname || '').trim();
  const lastname = String(body.lastname || '').trim();
  const email = String(body.email || '').trim().toLowerCase();
  const roleInput = String(body.role || body.usertype || 'cashier').trim().toLowerCase();
  const role = ['admin', 'manager', 'cashier', 'staff'].includes(roleInput) ? roleInput : 'cashier';
  const active = body.activate !== undefined ? [true, 'true', 1, '1', 'on'].includes(body.activate) : String(body.user_status || 'active').toLowerCase() === 'active';
  const password = typeof body.password === 'string' ? body.password.trim() : '';
  if (!/^[a-zA-Z0-9_-]{3,30}$/.test(username)) fail('Identifiant invalide : 3 à 30 lettres, chiffres, tirets ou underscores.');
  if (firstname.length < 3 || firstname.length > 40) fail('Le prénom doit contenir entre 3 et 40 caractères.');
  if (lastname.length > 40) fail('Le nom de famille ne peut pas dépasser 40 caractères.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail('Adresse e-mail invalide.');
  if (!id && (password.length < 6 || password.length > 72)) fail('Un mot de passe de 6 caractères minimum est obligatoire pour créer un compte.');
  if (password && (password.length < 6 || password.length > 72)) fail('Le mot de passe doit contenir au moins 6 caractères.');

  const user = req.user || {};
  const licenseRaw = req.tenantContext?.licenseId || req.session?.licenseId || user.license || user.license_id || BaseModel.license;
  const license = oid(licenseRaw);
  if (!license) fail('Contexte boutique introuvable. Reconnectez-vous à la boutique active.', 400);
  const db = await BaseModel.getDb();
  const users = db.collection('users');
  const branches = db.collection('branches');
  const userId = id ? new ObjectId(id) : null;

  const branchInput = Array.isArray(body.branch_data) ? body.branch_data : [];
  let branchIds = branchInput.map(row => oid(row?.branch_id || row?.id)).filter(Boolean);
  if (!branchIds.length && body.branch_id) {
    const value = oid(body.branch_id);
    if (value) branchIds = [value];
  }
  if (!branchIds.length && !id) {
    const fallback = oid(req.tenantContext?.branchId || req.session?.selectedBranchId || req.session?.branch_id || user.branch_id || user.default_branch_id || user.branch?._id || user.branch_access?.[0]?.branch_id || BaseModel.currentBranch);
    if (fallback) branchIds = [fallback];
  }
  let branchDocs = [];
  if (branchIds.length) {
    branchIds = [...new Map(branchIds.map(value => [String(value), value])).values()];
    branchDocs = await branches.find({ _id: { $in: branchIds }, license }).toArray();
    if (branchDocs.length !== branchIds.length) fail('Une agence sélectionnée est introuvable dans cette boutique.', 400);
  } else if (!id) {
    branchDocs = await branches.find({ license }).limit(2).toArray();
    if (branchDocs.length !== 1) fail(branchDocs.length ? 'Sélectionnez une agence avant de créer cet utilisateur.' : 'Aucune agence trouvée pour cette boutique.', 400);
    branchIds = [branchDocs[0]._id];
  }

  const duplicateFilter = {
    license,
    $or: [{ username }, { user_name: username }, { email }],
    ...(userId ? { _id: { $ne: userId } } : {}),
  };
  const duplicate = await users.findOne(duplicateFilter, { projection: { _id: 1, username: 1, user_name: 1, email: 1 }, maxTimeMS: 1500 });
  if (duplicate) fail(duplicate.email === email ? 'Cette adresse e-mail est déjà utilisée.' : 'Cet identifiant est déjà utilisé.', 409);

  const now = new Date();
  const fields = {
    name: [firstname, lastname].filter(Boolean).join(' '),
    username, user_name: username, firstname, lastname, email,
    usertype: role, role, activate: active, isActive: active, status: active ? 'active' : 'inactive',
    updated_date: now, updated_by: String(user.username || user.name || user.email || 'system'),
  };
  if (branchDocs.length) {
    const accessRows = branchDocs.map(branch => ({ branch_id: branch._id, branch_name: String(branch.branch_name || 'Boutique'), branch_image: String(branch.logo || 'store.png') }));
    fields.branch_id = branchDocs[0]._id;
    fields.branch = branchDocs[0]._id;
    fields.branch_access = accessRows;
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
    saved = after(await users.findOneAndUpdate(
      { _id: userId, license },
      { $set: fields },
      { returnDocument: 'after', maxTimeMS: 3500, projection: { password: 0, userkey: 0, apikey: 0 } }
    ));
    if (!saved) fail('Utilisateur introuvable dans cette boutique.', 404);
  } else {
    const names = ['dashboard', 'sales', 'receiving', 'customer', 'supplier', 'category', 'item', 'expense', 'branch', 'report', 'user'];
    const access = {};
    for (const key of names) {
      const allow = role === 'admin' || (role === 'manager' && !['branch', 'user'].includes(key));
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
    const actor = String(user.username || user.name || user.email || 'system');
    const record = {
      ...fields, license, access, access_overrides: {}, role_id: null, registers: [],
      plan: user.plan || { name: 'premium', max_sales: 'unlimited' },
      image: '', phone: '', apikey: '', register_status: 'Closed',
      created_date: now, created_by: actor,
      userkey: await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10),
    };
    const inserted = await users.insertOne(record, { maxTimeMS: 3500 });
    if (!inserted.insertedId) fail('La base n’a pas confirmé la création du compte.', 500);
    saved = { ...record, _id: inserted.insertedId };
  }

  // Branch picker metadata is a convenience mirror only. The user document is
  // the source of truth; a failed mirror must never turn a committed save into
  // a reported failure.
  if (branchDocs.length && saved?._id) {
    Promise.all(branchDocs.map(branch => branches.updateOne(
      { _id: branch._id, license },
      { $addToSet: { user_access: { user_id: saved._id, user_name: username, user_image: saved.image || '' } } },
      { maxTimeMS: 1500 }
    ))).catch(error => console.warn('[instant admin save] branch user mirror:', error.message));
  }
  const output = { ...saved, _id: String(saved._id), ...(saved.branch_id ? { branch_id: String(saved.branch_id) } : {}), ...(saved.branch ? { branch: String(saved.branch) } : {}) };
  delete output.password; delete output.userkey; delete output.apikey;
  return output;
}


function saveAdminUser(req) { return persistUserRecord(req); }
module.exports = { saveAdminVendor, saveAdminEmployee, saveAdminUser };

