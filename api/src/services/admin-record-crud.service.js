'use strict';

// Fresh, isolated persistence boundary for V2 administrative records.
// This module deliberately does not call HR route handlers, legacy user
// controllers, admin-save-v2, or the previous admin-records service.
const { ObjectId } = require('mongodb');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const BaseModel = require('../models/base.model');

const fail = (message, status = 400) => { const error = new Error(message); error.status = status; throw error; };
const asId = value => {
  if (value instanceof ObjectId) return value;
  if (value && typeof value === 'object') value = value.$oid || value._id || value.id || value.branch_id;
  return value && ObjectId.isValid(String(value)) ? new ObjectId(String(value)) : null;
};
const clean = (value, max = 160) => String(value ?? '').trim().slice(0, max);
const money = (value, label) => {
  const number = Number(value ?? 0);
  if (!Number.isFinite(number) || number < 0 || number > 1e12) fail(label + ' invalide.');
  return Math.round((number + Number.EPSILON) * 100) / 100;
};
const dateValue = (value, label) => {
  const date = value ? new Date(value) : new Date();
  if (!Number.isFinite(date.getTime())) fail(label + ' invalide.');
  return date;
};
const enabled = value => ![false, 'false', 0, '0'].includes(value);
const publicRecord = record => {
  if (!record) return null;
  const output = { ...record, _id: String(record._id) };
  for (const secret of ['password', 'userkey', 'apikey']) delete output[secret];
  if (output.branch_id) output.branch_id = String(output.branch_id);
  if (output.branch) output.branch = String(output.branch);
  return output;
};

async function contextFor(req) {
  const user = req.user || {};
  const database = req.db && typeof req.db.collection === 'function' ? req.db : await BaseModel.getDb();
  if (!database || typeof database.collection !== 'function') fail('Base de données indisponible.', 503);
  const license = asId(req.tenantContext?.licenseId || req.hrContext?.license ||
    req.session?.licenseId || req.session?.license || user.license || user.license_id || BaseModel.license);
  if (!license) fail('Contexte boutique introuvable. Reconnectez-vous puis réessayez.', 400);
  const branchId = asId(req.hrContext?.branchId || req.tenantContext?.branchId ||
    req.session?.selectedBranchId || req.session?.branch_id || user.branch_id ||
    user.default_branch_id || user.branch?._id || user.branch_access?.[0]?.branch_id ||
    BaseModel.currentBranch);
  const actorId = asId(user._id || user.id);
  const actor = clean(user.username || user.name || user.email || 'system', 100);
  return { database, license, branchId, actorId, actor, user };
}

async function branchScope(ctx, { required = true } = {}) {
  const branches = ctx.database.collection('branches');
  let branchId = ctx.branchId;
  if (!branchId) {
    const candidates = await branches.find({ license: ctx.license }, { maxTimeMS: 4000 })
      .project({ _id: 1 }).limit(2).toArray();
    if (candidates.length === 1) branchId = candidates[0]._id;
    else if (candidates.length > 1 && required) fail('Sélectionnez une agence active avant d’enregistrer.', 400);
  }
  const branch = branchId ? await branches.findOne({ _id: branchId, license: ctx.license }, { maxTimeMS: 4000 }) : null;
  if (branchId && !branch) fail('Agence active introuvable dans cette boutique.', 404);
  const count = branchId ? await branches.countDocuments({ license: ctx.license }, { maxTimeMS: 4000 }) : 0;
  const scope = branchId
    ? (count === 1 ? { $or: [{ branch_id: branchId }, { branch_id: { $exists: false } }] } : { branch_id: branchId })
    : { branch_id: { $exists: false } };
  return { branches, branch, branchId, scope };
}

function workerFields(kind, body, ctx) {
  const name = clean(body.name);
  if (!name) fail('Le nom complet est obligatoire.');
  const common = {
    name,
    job_title: clean(body.job_title || (kind === 'vendor' ? 'Vendeur' : ''), 80),
    phone: clean(body.phone, 60),
    active: enabled(body.active),
    updated_at: new Date(),
    updated_by_name: ctx.actor,
  };
  if (kind === 'vendor') return {
    ...common,
    badge_color: clean(body.badge_color || '#2563eb', 32),
  };
  return {
    ...common,
    monthly_salary: money(body.monthly_salary, 'Salaire mensuel'),
    hourly_rate: money(body.hourly_rate, 'Taux horaire'),
    start_date: dateValue(body.start_date, 'Date d’embauche'),
    notes: clean(body.notes, 2000),
  };
}

async function writeWorker(ctx, kind, body, recordId) {
  const collection = ctx.database.collection('hr_workers');
  const { branches, branch, branchId, scope } = await branchScope(ctx);
  const isVendor = kind === 'vendor';
  const fields = workerFields(kind, body, ctx);
  const normalize = value => String(value || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('fr');
  if (isVendor) {
    const candidates = await collection.find({ license: ctx.license, ...scope, deleted: { $ne: true } }, { maxTimeMS: 4000 })
      .project({ _id: 1, name: 1 }).toArray();
    const duplicate = candidates.find(row => normalize(row.name) === normalize(fields.name) && String(row._id) !== recordId);
    const legacyNames = Array.isArray(branch?.cashier_names) ? branch.cashier_names : [];
    const legacyDuplicate = legacyNames.some(value => normalize(value) === normalize(fields.name) &&
      !(recordId.startsWith('legacy-cashier:') && normalize(value) === normalize(decodeURIComponent(recordId.slice('legacy-cashier:'.length)))));
    if (duplicate || legacyDuplicate) fail('Un vendeur portant ce nom existe déjà dans cette agence.', 409);
  }

  if (recordId && !recordId.startsWith('legacy-cashier:')) {
    if (!ObjectId.isValid(recordId)) fail('Identifiant de fiche invalide.');
    const filter = { _id: new ObjectId(recordId), license: ctx.license, ...scope, deleted: { $ne: true } };
    const result = await collection.updateOne(filter, { $set: fields }, { maxTimeMS: 5000 });
    if (!result.matchedCount) fail('Fiche introuvable dans cette agence. Actualisez la liste.', 404);
    const saved = await collection.findOne(filter, { maxTimeMS: 5000 });
    if (!saved) fail('La modification a été reçue mais la relecture de confirmation a échoué.', 503);
    return publicRecord(saved);
  }

  const now = new Date();
  const record = {
    ...fields, license: ctx.license, ...(branchId ? { branch_id: branchId } : {}),
    ...(isVendor ? { monthly_salary: 0, hourly_rate: 0, notes: '', start_date: now } : {}),
    created_at: now, created_by: ctx.actorId, created_by_name: ctx.actor,
  };

  if (recordId.startsWith('legacy-cashier:')) {
    if (!isVendor || !branch || !branchId) fail('Vendeur historique introuvable dans cette agence.', 404);
    let oldName;
    try { oldName = decodeURIComponent(recordId.slice('legacy-cashier:'.length)).trim(); }
    catch (_) { fail('Identifiant vendeur historique invalide.'); }
    const names = Array.isArray(branch.cashier_names) ? branch.cashier_names.map(v => String(v || '').trim()).filter(Boolean) : [];
    const index = names.findIndex(value => normalize(value) === normalize(oldName));
    if (index < 0) fail('Vendeur historique introuvable.', 404);
    const inserted = await collection.insertOne(record, { maxTimeMS: 5000 });
    if (!inserted.insertedId) fail('La base n’a pas confirmé la création du vendeur.', 503);
    const saved = await collection.findOne({ _id: inserted.insertedId, license: ctx.license }, { maxTimeMS: 5000 });
    if (!saved) fail('Le vendeur a été créé mais la confirmation manque. Actualisez avant de réessayer.', 503);
    names.splice(index, 1);
    await branches.updateOne({ _id: branchId, license: ctx.license }, { $set: { cashier_names: names, updated_at: now } }, { maxTimeMS: 4000 })
      .catch(error => console.warn('[admin-record-crud] legacy cashier mirror update failed:', error.message));
    return publicRecord(saved);
  }

  const inserted = await collection.insertOne(record, { maxTimeMS: 5000 });
  if (!inserted.insertedId) fail('La base n’a pas confirmé la création de la fiche.', 503);
  const saved = await collection.findOne({ _id: inserted.insertedId, license: ctx.license, ...scope }, { maxTimeMS: 5000 });
  if (!saved) fail('La création a été envoyée mais la relecture de confirmation a échoué. Actualisez avant de réessayer.', 503);
  return publicRecord(saved);
}

function permissionsFor(role) {
  const access = {};
  for (const key of ['dashboard', 'sales', 'receiving', 'customer', 'supplier', 'category', 'item', 'expense', 'branch', 'report', 'user']) {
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
  return access;
}

async function writeUser(ctx, body, recordId) {
  const users = ctx.database.collection('users');
  if (recordId && !ObjectId.isValid(recordId)) fail('Identifiant utilisateur invalide.');
  const username = clean(body.username || body.name, 30);
  const firstname = clean(body.firstname, 40);
  const lastname = clean(body.lastname, 40);
  const email = clean(body.email, 160).toLowerCase();
  const roleInput = clean(body.role || body.usertype || 'cashier', 40).toLowerCase();
  const role = ['admin', 'manager', 'cashier', 'staff'].includes(roleInput) ? roleInput : 'cashier';
  const active = body.activate !== undefined
    ? [true, 'true', 1, '1', 'on'].includes(body.activate)
    : String(body.user_status || 'active').toLowerCase() === 'active';
  const password = typeof body.password === 'string' ? body.password.trim() : '';

  if (!/^[a-zA-Z0-9_-]{3,30}$/.test(username)) fail('Identifiant invalide : 3 à 30 lettres, chiffres, tirets ou underscores.');
  if (firstname.length < 3) fail('Le prénom doit contenir au moins 3 caractères.');
  if (lastname.length > 40) fail('Le nom de famille ne peut pas dépasser 40 caractères.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail('Adresse e-mail invalide.');
  if (!recordId && (password.length < 6 || password.length > 72)) fail('Un mot de passe de 6 caractères minimum est obligatoire pour créer un compte.');
  if (password && (password.length < 6 || password.length > 72)) fail('Le mot de passe doit contenir entre 6 et 72 caractères.');

  const userObjectId = recordId ? new ObjectId(recordId) : null;
  const duplicate = await users.findOne({
    license: ctx.license,
    $or: [{ username }, { user_name: username }, { email }],
    ...(userObjectId ? { _id: { $ne: userObjectId } } : {}),
  }, { projection: { _id: 1, email: 1 }, maxTimeMS: 4000 });
  if (duplicate) fail(duplicate.email === email ? 'Cette adresse e-mail est déjà utilisée.' : 'Cet identifiant est déjà utilisé.', 409);

  const branches = ctx.database.collection('branches');
  const suppliedBranchRows = Array.isArray(body.branch_data) ? body.branch_data : [];
  let branchIds = suppliedBranchRows.map(row => asId(row?.branch_id || row?.id)).filter(Boolean);
  if (!branchIds.length && body.branch_id) {
    const selected = asId(body.branch_id);
    if (selected) branchIds = [selected];
  }
  if (!branchIds.length && !recordId && ctx.branchId) branchIds = [ctx.branchId];
  if (!branchIds.length && !recordId) {
    const candidates = await branches.find({ license: ctx.license }, { maxTimeMS: 4000 }).project({ _id: 1 }).limit(2).toArray();
    if (candidates.length === 1) branchIds = [candidates[0]._id];
    else if (candidates.length > 1) fail('Sélectionnez une agence avant de créer cet utilisateur.', 400);
  }
  let branchDocs = [];
  if (branchIds.length) {
    branchIds = [...new Map(branchIds.map(value => [String(value), value])).values()];
    branchDocs = await branches.find({ _id: { $in: branchIds }, license: ctx.license }, { maxTimeMS: 4000 }).toArray();
    if (branchDocs.length !== branchIds.length) fail('Une agence sélectionnée est introuvable dans cette boutique.', 400);
  }

  const now = new Date();
  const fields = {
    name: [firstname, lastname].filter(Boolean).join(' '),
    username, user_name: username, firstname, lastname, email,
    usertype: role, role, activate: active, isActive: active,
    status: active ? 'active' : 'inactive', updated_date: now, updated_by: ctx.actor,
  };
  if (branchDocs.length) {
    const accessRows = branchDocs.map(branch => ({
      branch_id: branch._id,
      branch_name: String(branch.branch_name || 'Boutique'),
      branch_image: String(branch.logo || 'store.png'),
    }));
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
  let previousUser = null;
  if (userObjectId) {
    const filter = { _id: userObjectId, license: ctx.license };
    previousUser = await users.findOne(filter, { projection: { role: 1, usertype: 1, access: 1, access_overrides: 1, branch_id: 1, branch: 1, branch_access: 1 }, maxTimeMS: 4000 });
    if (!previousUser) fail('Utilisateur introuvable dans cette boutique.', 404);
    const previousRole = clean(previousUser.role || previousUser.usertype || 'cashier', 40).toLowerCase();
    if (previousRole !== role) {
      fields.access = permissionsFor(role);
      fields.access_overrides = previousUser.access_overrides || {};
    }
    const result = await users.updateOne(filter, { $set: fields }, { maxTimeMS: 5000 });
    if (!result.matchedCount) fail('Utilisateur introuvable dans cette boutique.', 404);
    saved = await users.findOne(filter, { projection: { password: 0, userkey: 0, apikey: 0 }, maxTimeMS: 5000 });
    if (!saved) fail('La modification utilisateur a été reçue mais sa confirmation a échoué.', 503);
  } else {
    const record = {
      ...fields, license: ctx.license, access: permissionsFor(role), access_overrides: {},
      role_id: null, registers: [], plan: ctx.user.plan || { name: 'premium', max_sales: 'unlimited' },
      image: '', phone: '', apikey: '', register_status: 'Closed', created_date: now,
      created_by: ctx.actor, userkey: await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10),
    };
    const inserted = await users.insertOne(record, { maxTimeMS: 5000 });
    if (!inserted.insertedId) fail('La base n’a pas confirmé la création du compte.', 503);
    saved = await users.findOne({ _id: inserted.insertedId, license: ctx.license }, {
      projection: { password: 0, userkey: 0, apikey: 0 }, maxTimeMS: 5000,
    });
    if (!saved) fail('Le compte a été créé mais la relecture de confirmation a échoué.', 503);
  }

  if (branchDocs.length && saved?._id) {
    const nextBranchIds = new Set(branchDocs.map(branch => String(branch._id)));
    const previousBranchIds = previousUser
      ? [...(Array.isArray(previousUser.branch_access) ? previousUser.branch_access.map(row => row?.branch_id || row?.id) : []),
          previousUser.branch_id, previousUser.branch]
          .map(asId).filter(Boolean)
      : [];
    const removedBranchIds = [...new Map(previousBranchIds.map(value => [String(value), value])).values()]
      .filter(value => !nextBranchIds.has(String(value)));
    await Promise.all([...removedBranchIds.map(branchId => branches.updateOne(
      { _id: branchId, license: ctx.license },
      { $pull: { user_access: { user_id: saved._id } } },
      { maxTimeMS: 3000 }
    )), ...branchDocs.map(async branch => {
      const filter = { _id: branch._id, license: ctx.license };
      await branches.updateOne(filter, { $pull: { user_access: { user_id: saved._id } } }, { maxTimeMS: 3000 });
      await branches.updateOne(filter, {
        $addToSet: { user_access: { user_id: saved._id, user_name: username, user_image: saved.image || '' } },
      }, { maxTimeMS: 3000 });
    })]).catch(error => console.warn('[admin-record-crud] branch membership mirror update failed:', error.message));
  }
  return publicRecord(saved);
}

async function persistAdminRecord(req, kind, id = '') {
  const resource = String(kind || '').trim().toLowerCase();
  if (!['vendor', 'employee', 'user'].includes(resource)) fail('Type de fiche administrative invalide.', 404);
  const ctx = await contextFor(req);
  const recordId = clean(id || req.body?.id, 100);
  if (resource === 'user') return writeUser(ctx, req.body || {}, recordId);
  return writeWorker(ctx, resource, req.body || {}, recordId);
}

module.exports = { persistAdminRecord };
