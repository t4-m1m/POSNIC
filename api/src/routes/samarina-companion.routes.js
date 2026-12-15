'use strict';
const express = require('express');
const crypto = require('crypto');
const { ObjectId } = require('mongodb');
const { protect } = require('../middleware/auth');
const ItemService = require('../services/item.service');
const ExpenseService = require('../services/expense.service');
const expenseService = new ExpenseService();
const itemService = new ItemService();
const { runWithRequestContext } = require('../utils/request-context');
const { withBranchScope } = require('../services/branch-scope');
const dataSharing = require('../services/data-sharing');
const demoData = require('../services/demo-data');
const router = express.Router();
const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const oid = value => ObjectId.isValid(String(value || '')) ? new ObjectId(String(value)) : null;
const sid = value => value == null ? '' : String(value);
const activeBranchId = req => req.body?.branch_id || req.query?.branch_id || req.tenantContext?.branchId || req.session?.selectedBranchId || req.session?.branch_id || req.user?.branch_id || req.user?.branch?._id || req.user?.default_branch_id || req.user?.branch_access?.[0]?.branch_id;
const fail = (res, status, message) => res.status(status).json({ error: { message } });
async function recordCompanionEvent(req, event) {
  try {
    await req.db.collection('samarina_companion_events').insertOne({
      event: String(event.event || 'activity').slice(0, 60),
      status: event.status === 'failed' ? 'failed' : 'success',
      account: String(event.account || '').slice(0, 100),
      userId: event.userId || null,
      userName: String(event.userName || '').slice(0, 100),
      deviceId: String(event.deviceId || '').slice(0, 100),
      branchId: event.branchId || null,
      authMethod: String(event.authMethod || '').slice(0, 60),
      action: String(event.action || '').slice(0, 180),
      httpStatus: Number(event.httpStatus || 0),
      ipAddress: String(req.ip || req.socket?.remoteAddress || '').slice(0, 64),
      userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
      createdAt: new Date(),
    });
  } catch (error) {
    console.warn('[Samarina Companion] Could not write access event:', error.message);
  }
}
function userCanAccessBranch(user, branchId) {
  const target = sid(branchId);
  const roles = [user?.usertype,user?.user_type,user?.role,user?.role_name,user?.userType]
    .map(value => String(value || '').trim().toLowerCase().replace(/[^a-z0-9]/g,''));
  if (roles.some(role => ['superadmin','superadministrator'].includes(role))) return true;
  if ([user?.branch_id, user?.branch, user?.default_branch_id].some(value => sid(value?._id || value) === target)) return true;
  return Array.isArray(user?.branch_access) && user.branch_access.some(entry => sid(entry?.branch_id || entry?._id) === target);
}
function requestCanAccessBranch(req, branchId) {
  if (userCanAccessBranch(req.user, branchId)) return true;
  const contextBranch = req.tenantContext?.branchId || req.session?.selectedBranchId || req.session?.branch_id;
  return !!contextBranch && sid(contextBranch) === sid(branchId);
}
const ownerAllowed = user => {
  const roles = [user?.usertype,user?.user_type,user?.role,user?.role_name,user?.userType]
    .map(value => String(value || '').trim().toLowerCase().replace(/[^a-z0-9]/g,''));
  return roles.some(role => ['owner','admin','administrator','manager','superadmin','super_admin','superadminuser'].includes(role))
    || user?.access?.settings?.write === true || user?.access?.branch?.write === true;
};
const branchFilter = branchId => ({ branch_id: { $in: [oid(branchId), sid(branchId)].filter(Boolean) } });
const licenseFilter = license => license ? { license: { $in: [oid(license), sid(license)].filter(Boolean) } } : {};
const bearer = req => {
  const value = String(req.headers.authorization || '');
  if (/^Bearer\s+/i.test(value)) return value.replace(/^Bearer\s+/i, '').trim();
  const cookies = String(req.headers.cookie || '').split(';');
  const pair = cookies.map(value => value.trim()).find(value => value.startsWith('samarina_companion='));
  try { return pair ? decodeURIComponent(pair.slice('samarina_companion='.length)) : ''; } catch (_) { return ''; }
};
function setCompanionCookie(res, req, token, maxAgeSeconds) {
  const secure = req.secure || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  const parts = ['samarina_companion=' + encodeURIComponent(token || ''), 'Path=/api/samarina/v1', 'HttpOnly', 'SameSite=Lax', 'Max-Age=' + Math.max(0, Number(maxAgeSeconds) || 0)];
  if (secure) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}
async function findBranch(req, branchId) {
  const query = { _id: oid(branchId) || branchId };
  if (req.user?.license) query.license = oid(req.user.license) || req.user.license;
  return req.db.collection('branches').findOne(query);
}


/* Direct companion sign-in: authenticate against the same POS user record,
   then issue a revocable, device-scoped companion session. */
/* Companion credentials intentionally mirror UsersController.legacyVerifyLogin:
   same User model, identifier aliases, bcrypt formats, activation and branch rules.
   Do not add companion-only username restrictions; the desktop accepts usernames
   for employees as well as administrators. */
router.post('/login', require('../middleware/auth-rate-limit').loginLimiter, async (req, res) => {
  try {
    const identifier = String(req.body?.identifier || req.body?.email || req.body?.username || '').trim();
    const password = req.body?.password;
    const deviceId = String(req.body?.deviceId || ('web-' + crypto.randomBytes(18).toString('hex'))).trim().slice(0, 100);
    if (!identifier || identifier.length < 3 || identifier.length > 250 || typeof password !== 'string' || !password) {
      return res.status(400).json({ error: { code: 'MISSING_CREDENTIALS', message: 'Saisissez votre identifiant et votre mot de passe.' } });
    }

    const User = require('../models/user.model');
    const loginId = identifier;
    let user = await User.findOne({
      $or: [
        { email: loginId }, { email: loginId.toLowerCase() },
        { username: loginId }, { username: loginId.toLowerCase() },
        { user_name: loginId }
      ]
    }).select('+password +license +branch_access +activate +isActive +username +user_name +email +usertype +role +is_super_admin +authVersion +passwordChangedAt').lean();

    // Same Super Admin local-part alias accepted by the desktop POS. The alias
    // may use any email domain; it is never used to authenticate a staff member.
    if (!loginId.includes('@') && /^[a-z0-9._+-]+$/i.test(loginId)) {
      const escapedLocalPart = loginId.replace(/[.+]/g, char => '\\' + char);
      const candidate = await User.findOne({
        $and: [
          { email: new RegExp('^' + escapedLocalPart + '@[^@]+$', 'i') },
          { $or: [{ usertype: 'super_admin' }, { role: 'super_admin' }] }
        ]
      }).select('+password +license +branch_access +activate +isActive +username +user_name +email +usertype +role +is_super_admin +authVersion +passwordChangedAt').lean();
      const roles = [candidate?.usertype, candidate?.role].map(value => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, ''));
      if (candidate && (roles.includes('superadmin') || candidate.is_super_admin === true)) user = candidate;
    }

    const passwordMatches = user?.password
      ? await require('../utils/password-match').passwordMatches(password, user.password)
      : false;
    if (!user || !passwordMatches) {
      await recordCompanionEvent(req, { event: 'login_failed', account: identifier, deviceId, branchId: user?.branch_access?.[user.branch_access.length - 1]?.branch_id || user?.branch_id || null, status: 'failed' });
      return res.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: 'Identifiant ou mot de passe incorrect.' } });
    }
    if (user.activate !== true || user.isActive === false) {
      return res.status(403).json({ error: { code: 'ACCOUNT_INACTIVE', message: 'Ce compte est désactivé. Contactez l’administrateur du magasin.' } });
    }

    // Desktop login chooses the last valid branch in branch_access and verifies
    // that branch against the user's license. Companion follows the same rule.
    const branchAccess = Array.isArray(user.branch_access) ? user.branch_access : [];
    const allowedBranchIds = branchAccess.map(entry => entry?.branch_id).filter(Boolean);
    if (!allowedBranchIds.length) {
      return res.status(403).json({ error: { code: 'NO_BRANCH_ACCESS', message: 'Aucun magasin n’est associé à ce compte. Vérifiez ses accès dans SamarinaPOS.' } });
    }
    const branchId = allowedBranchIds[allowedBranchIds.length - 1];
    const branchQuery = { _id: oid(branchId) || branchId };
    if (user.license) branchQuery.license = oid(user.license) || user.license;
    const branch = await req.db.collection('branches').findOne(branchQuery);
    if (!branch) {
      return res.status(403).json({ error: { code: 'BRANCH_NOT_FOUND', message: 'Le magasin associé à ce compte est introuvable ou son accès a été retiré.' } });
    }

    const token = crypto.randomBytes(36).toString('base64url');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 30 * 86400000);
    const license = user.license || branch.license || null;
    await req.db.collection('samarina_companion_sessions').insertOne({
      tokenHash: hash(token), userId: user._id, branchId: branch._id,
      license: oid(license) || license, deviceId,
      authVersion: Number(user.authVersion || 0),
      passwordChangedAt: user.passwordChangedAt || null,
      ipAddress: String(req.ip || req.socket?.remoteAddress || '').slice(0, 64),
      userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
      createdAt: now, lastSeenAt: now, expiresAt, revokedAt: null,
      authMethod: 'pos-credentials'
    });
    await recordCompanionEvent(req, { event: 'login', userId: user._id, userName: user.username || user.user_name || user.email, deviceId, branchId: branch._id, authMethod: 'pos-credentials' });
    setCompanionCookie(res, req, token, 30 * 86400);
    return res.json({ ok: true, token, expiresAt, profile: {
      staffName: user.username || user.user_name || user.name || user.email || 'Équipe',
      branchName: branch.branch_name || branch.name || 'Magasin',
      branchId: sid(branch._id), currency: branch.currency || 'DA',
      role: String(user.usertype || user.role || 'staff').toLowerCase(),
      isOwner: ownerAllowed(user)
    }});
  } catch (error) {
    console.error('[Samarina Companion] credential sign-in failed:', error);
    return res.status(500).json({ error: { code: 'LOGIN_SERVER_ERROR', message: 'Le serveur a rencontré une erreur pendant la connexion. Consultez le journal SamarinaPOS.' } });
  }
});

/* QR pairing is a separate, one-use sign-in method. The QR link carries the
   short-lived code in its URL fragment; the login page exchanges it here. */
router.post('/pair', require('../middleware/auth-rate-limit').companionPairLimiter, async (req, res) => {
  try {
    const code = String(req.body?.code || '').split('').filter(character => character !== '-' && character.trim() !== '').join('').toUpperCase();
    const deviceId = String(req.body?.deviceId || '').trim();
    if (!/^[A-F0-9]{12}$/.test(code) || !/^[A-Za-z0-9_-]{12,100}$/.test(deviceId)) {
      return res.status(400).json({ error: { code: 'INVALID_PAIRING_CODE', message: 'Code QR ou identifiant de téléphone invalide.' } });
    }
    const grants = req.db.collection('samarina_companion_pair_codes');
    const result = await grants.findOneAndDelete({ _id: hash(code), expiresAt: { $gt: new Date() } });
    const grant = result?.value || result;
    if (!grant?.userId || !grant?.branchId) {
      return res.status(401).json({ error: { code: 'PAIRING_EXPIRED', message: 'Ce QR code a expiré ou a déjà été utilisé. Générez-en un nouveau sur le PC.' } });
    }
    const [user, branch] = await Promise.all([
      req.db.collection('users').findOne({ _id: grant.userId }),
      req.db.collection('branches').findOne({ _id: grant.branchId })
    ]);
    if (!user || user.activate !== true || user.isActive === false || !branch ||
        (grant.license && sid(user.license) !== sid(grant.license)) ||
        !userCanAccessBranch(user, grant.branchId)) {
      return res.status(403).json({ error: { code: 'PAIRING_ACCESS_REVOKED', message: 'Le compte ou l’accès à ce magasin n’est plus autorisé.' } });
    }
    const token = crypto.randomBytes(36).toString('base64url');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 30 * 86400000);
    await req.db.collection('samarina_companion_sessions').insertOne({
      tokenHash: hash(token), userId: user._id, branchId: grant.branchId,
      license: grant.license || user.license || branch.license || null,
      deviceId, authVersion: Number(user.authVersion || 0),
      passwordChangedAt: user.passwordChangedAt || null,
      authMethod: 'desktop-qr-pairing',
      ipAddress: String(req.ip || req.socket?.remoteAddress || '').slice(0, 64),
      userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
      createdAt: now, lastSeenAt: now, expiresAt, revokedAt: null
    });
    await recordCompanionEvent(req, { event: 'pair', userId: user._id, userName: user.username || user.user_name || user.email, deviceId, branchId: grant.branchId, authMethod: 'desktop-qr-pairing' });
    setCompanionCookie(res, req, token, 30 * 86400);
    return res.json({ ok: true, token, expiresAt, profile: {
      staffName: user.username || user.user_name || user.name || user.email || 'Équipe',
      branchName: branch.branch_name || branch.name || 'Magasin',
      branchId: sid(branch._id), currency: branch.currency || 'DA',
      role: String(user.usertype || user.role || 'staff').toLowerCase(),
      isOwner: ownerAllowed(user)
    }});
  } catch (error) {
    console.error('[Samarina Companion] QR pairing failed:', error);
    return res.status(500).json({ error: { code: 'PAIRING_SERVER_ERROR', message: 'Le serveur n’a pas pu terminer le jumelage. Consultez le journal SamarinaPOS.' } });
  }
});

/* PC POS administrator controls: list and revoke Companion sessions without
   ever returning bearer tokens or token hashes to the renderer. */
router.get('/setup/sessions', protect, async (req, res) => {
  try {
    const branchId = activeBranchId(req);
    if (!ownerAllowed(req.user)) return fail(res, 403, 'Accès administrateur requis.');
    if (!branchId || !requestCanAccessBranch(req, branchId)) return fail(res, 403, 'Accès à ce magasin refusé.');
    const branchIds = [oid(branchId), sid(branchId)].filter(Boolean);
    const rows = await req.db.collection('samarina_companion_sessions')
      .find({ branchId: { $in: branchIds } })
      .sort({ lastSeenAt: -1 }).limit(100).toArray();
    const userIds = [...new Map(rows.filter(row => row.userId).map(row => [sid(row.userId), row.userId])).values()];
    const deviceIds = [...new Set(rows.map(row => sid(row.deviceId)).filter(Boolean))];
    const [users, devices] = await Promise.all([
      userIds.length ? req.db.collection('users').find({ _id: { $in: userIds } }).project({ username: 1, user_name: 1, name: 1, email: 1 }).toArray() : [],
      deviceIds.length ? req.db.collection('handsets').find({ device_id: { $in: deviceIds } }).toArray() : [],
    ]);
    const userMap = new Map(users.map(user => [sid(user._id), user]));
    const deviceMap = new Map(devices.map(device => [sid(device.device_id), device]));
    const sessions = rows.map(row => {
      const user = userMap.get(sid(row.userId)) || {};
      const device = deviceMap.get(sid(row.deviceId)) || {};
      return {
        id: sid(row._id), userId: sid(row.userId),
        userName: user.username || user.user_name || user.name || user.email || '',
        deviceId: sid(row.deviceId), deviceModel: device.model || device.device_model || '',
        platform: device.platform || '', appVersion: device.app_version || '',
        createdAt: row.createdAt, lastSeenAt: row.lastSeenAt, expiresAt: row.expiresAt,
        revokedAt: row.revokedAt, authMethod: row.authMethod || '',
        ipAddress: row.ipAddress || device.last_ip || '',
        userAgent: row.userAgent || '',
      };
    });
    return res.set('Cache-Control', 'no-store').json({ success: true, data: { sessions } });
  } catch (error) {
    console.error('[Samarina Companion] session list failed:', error);
    return fail(res, 500, 'Impossible de charger les sessions du Compagnon.');
  }
});

router.post('/setup/sessions/:sessionId/revoke', protect, async (req, res) => {
  try {
    const branchId = activeBranchId(req), id = oid(req.params.sessionId);
    if (!ownerAllowed(req.user)) return fail(res, 403, 'Accès administrateur requis.');
    if (!branchId || !requestCanAccessBranch(req, branchId)) return fail(res, 403, 'Accès à ce magasin refusé.');
    if (!id) return fail(res, 400, 'Session invalide.');
    const branchIds = [oid(branchId), sid(branchId)].filter(Boolean);
    const collection = req.db.collection('samarina_companion_sessions');
    const sessionRow = await collection.findOne({ _id: id, branchId: { $in: branchIds } });
    if (!sessionRow) return fail(res, 404, 'Session introuvable dans ce magasin.');
    if (!sessionRow.revokedAt) await collection.updateOne({ _id: id, branchId: { $in: branchIds }, revokedAt: null }, { $set: { revokedAt: new Date(), revokedBy: sid(req.user?._id || req.user?.id) } });
    await recordCompanionEvent(req, { event: 'session_revoked', userId: sessionRow.userId, userName: '', deviceId: sessionRow.deviceId, branchId: sessionRow.branchId, authMethod: sessionRow.authMethod });
    return res.json({ success: true, message: 'Session révoquée. Le téléphone devra se reconnecter.' });
  } catch (error) {
    console.error('[Samarina Companion] session revoke failed:', error);
    return fail(res, 500, 'Impossible de révoquer cette session.');
  }
});

router.get('/setup/events', protect, async (req, res) => {
  try {
    const branchId = activeBranchId(req);
    if (!ownerAllowed(req.user)) return fail(res, 403, 'Accès administrateur requis.');
    if (!branchId || !requestCanAccessBranch(req, branchId)) return fail(res, 403, 'Accès à ce magasin refusé.');
    const branchIds = [oid(branchId), sid(branchId)].filter(Boolean);
    const events = await req.db.collection('samarina_companion_events')
      .find({ branchId: { $in: branchIds } }, { projection: { _id: 0 } })
      .sort({ createdAt: -1 }).limit(100).toArray();
    return res.set('Cache-Control', 'no-store').json({ success: true, data: { events } });
  } catch (error) {
    console.error('[Samarina Companion] event list failed:', error);
    return fail(res, 500, 'Impossible de charger le journal du Compagnon.');
  }
});

/* GET also supplies the CSRF response header used by the following setup POST. */
router.get('/setup/status', protect, async (req, res) => {
  const branchId = activeBranchId(req);
  if (!branchId) return fail(res, 400, 'Sélectionnez un magasin dans POSNIC.');
  const branch = await findBranch(req, branchId);
  if (!branch) return fail(res, 404, 'Magasin introuvable.');
  const connectedPhones = await req.db.collection('samarina_companion_sessions').countDocuments({ branchId: oid(branchId) || branchId, expiresAt: { $gt: new Date() }, lastSeenAt: { $gt: new Date(Date.now() - 90000) }, revokedAt: null });
  return res.set('Cache-Control', 'no-store').json({ branch: branch.branch_name || branch.name || 'Magasin', canPair: true, connectedPhones, remoteUrl: String(process.env.POSNIC_COMPANION_REMOTE_URL || '').trim() });
});

/* Desktop setup is protected by the ordinary POSNIC login, but issues its own
   one-use grants and opaque Samarina session tokens. */
router.post('/setup/pairing-code', protect, async (req, res) => {
  try {
    // Pair this exact authenticated POS user. Staff QR sessions remain staff-scoped;
    // owner-only Companion routes continue to enforce ownerAllowed(req.companion.user).
    const branchId = activeBranchId(req);
    if (!branchId) return fail(res, 400, 'Sélectionnez d’abord un magasin dans POSNIC.');
    if (!requestCanAccessBranch(req, branchId)) return fail(res, 403, 'Accès à ce magasin refusé.');
    const branch = await findBranch(req, branchId);
    if (!branch) return fail(res, 404, 'Magasin introuvable.');
    const userId = oid(req.user._id || req.user.id);
    if (!userId) return fail(res, 401, 'Session POSNIC invalide.');
    const code = crypto.randomBytes(6).toString('hex').toUpperCase();
    const expiresAt = new Date(Date.now() + 5 * 60000);
    const license = req.user.license || branch.license || null;
    const grants = req.db.collection('samarina_companion_pair_codes');
    await grants.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await grants.insertOne({ _id: hash(code), userId, branchId: oid(branchId) || branchId, license: oid(license) || license, createdAt: new Date(), expiresAt });
    const { localAddresses, pairingTargets } = require('../utils/pairing');
    const addresses = localAddresses();
    const targets = pairingTargets({ host: req.headers.host, port: process.env.PORT || 5555 }, addresses).targets;
    const httpsPort = Number(process.env.POSNIC_COMPANION_HTTPS_PORT || 0);
    const secureTargets = httpsPort ? addresses.map(entry => ({
      url: `https://${entry.address}:${httpsPort}/api`, label: entry.address, secure: true
    })) : [];
    const remoteUrl = String(process.env.POSNIC_COMPANION_REMOTE_URL || '').trim();
    const remoteOrigin = remoteUrl ? new URL(remoteUrl).origin : '';
    const remoteTargets = remoteOrigin && /^https:\/\/[a-z0-9.-]+\.ts\.net$/i.test(remoteOrigin)
      ? [{ url: remoteOrigin, label: 'Tailscale Funnel · accès distant permanent', secure: true, remote: true }]
      : [];
    const allTargets = [...remoteTargets, ...secureTargets, ...targets];
    const qrcode = require('qrcode');
    const pairingQr = await Promise.all(allTargets.map(async target => {
      const origin = new URL(target.url).origin;
      const api = origin + '/api/samarina/v1';
      const url = new URL('/mobile/login', origin);
      url.hash = new URLSearchParams({ server: api, code }).toString();
      return {
        url: origin, protocol: origin.startsWith('https:') ? 'https' : 'http',
        certificateUrl: target.secure && !target.remote ? 'http://' + new URL(target.url).hostname + ':' + (process.env.PORT || 5555) + '/api/samarina/v1/certificate' : '',
        remote: target.remote === true,
        qr: await qrcode.toDataURL(url.toString(), { width: 280, margin: 2 })
      };
    }));
    return res.json({ code: code.match(/.{4}/g).join('-'), expiresAt, branch: branch.branch_name || branch.name || 'Magasin', pairingQr });
  } catch (error) {
    console.error('[Samarina Companion] code creation failed:', error);
    return fail(res, 500, 'Impossible de générer le code de connexion.');
  }
});

router.get('/desktop/receiving-queue', protect, async (req, res) => {
  try {
    const branchId = activeBranchId(req);
    if (!branchId) return fail(res, 400, 'Aucun magasin sélectionné.');
    if (!requestCanAccessBranch(req, branchId)) return fail(res, 403, 'Accès à ce magasin refusé.');
    const rows = await req.db.collection('samarina_receiving_queue').find({ branchId: oid(branchId) || branchId, state: 'pending' }).sort({ createdAt: 1 }).limit(250).toArray();
    return res.json({ rows: rows.map(row => ({
      id: sid(row._id), itemId: sid(row.itemId), name: row.name, barcode: row.barcode || '',
      quantity: Number(row.quantity || 0), companyPrice: Number(row.companyPrice || 0),
      tax: Number(row.tax || 0), taxType: row.taxType || 'exclusive',
      availableQuantity: Number(row.availableQuantity || 0), unit: row.unit || 'qty',
      itemid: row.itemid || row.barcode || '', purchaseUnit: row.purchaseUnit || '',
      conversionFactor: Number(row.conversionFactor || 0),
      createdAt: row.createdAt, deviceId: row.deviceId || ''
    })) });
  } catch (error) {
    console.error('[Samarina Companion] desktop queue failed:', error);
    return fail(res, 500, 'Impossible de lire la file de réception.');
  }
});
router.post('/desktop/receiving-queue/:id/ack', protect, async (req, res) => {
  try {
    const branchId = activeBranchId(req), id = oid(req.params.id);
    if (!branchId || !id) return fail(res, 400, 'Référence de réception invalide.');
    if (!requestCanAccessBranch(req, branchId)) return fail(res, 403, 'Accès à ce magasin refusé.');
    await req.db.collection('samarina_receiving_queue').updateOne({ _id: id, branchId: oid(branchId) || branchId, state: 'pending' }, { $set: { state: 'imported', importedAt: new Date() } });
    return res.json({ ok: true });
  } catch (_) { return fail(res, 500, 'Impossible de confirmer la réception.'); }
});

router.get('/certificate', (req, res) => {
  try {
    const certPath = require('../utils/companion-https').certificatePath(process.env.POSNIC_USER_DATA_PATH);
    if (!require('fs').existsSync(certPath)) return fail(res, 404, 'Certificat HTTPS local indisponible.');
    return res.download(certPath, 'samarina-posnic-companion.crt');
  } catch (error) {
    console.error('[Samarina Companion] certificate download failed:', error);
    return fail(res, 500, 'Impossible de télécharger le certificat HTTPS.');
  }
});

async function companionAuth(req, res, next) {
  try {
    const token = bearer(req);
    if (!token) return fail(res, 401, 'Téléphone non jumelé.');
    const sessions = req.db.collection('samarina_companion_sessions');
    const session = await sessions.findOne({ tokenHash: hash(token), expiresAt: { $gt: new Date() }, revokedAt: null });
    if (!session) return fail(res, 401, 'Session expirée. Reconnectez le téléphone depuis Paramètres.');
    const [user, branch] = await Promise.all([
      req.db.collection('users').findOne({ _id: session.userId }),
      req.db.collection('branches').findOne({ _id: session.branchId })
    ]);
    if (!user || user.activate === false || user.isActive === false || !branch || !userCanAccessBranch(user, session.branchId)) return fail(res, 403, 'Accès au magasin retiré.');
    const currentPasswordChangedAt=user.passwordChangedAt?new Date(user.passwordChangedAt).getTime():0;
    const issuedPasswordChangedAt=session.passwordChangedAt?new Date(session.passwordChangedAt).getTime():0;
    if(Number(user.authVersion||0)!==Number(session.authVersion||0)||currentPasswordChangedAt>issuedPasswordChangedAt)return fail(res,401,'Mot de passe modifié. Reconnectez ce téléphone.');
    req.companion = { session, user, branch, branchId: session.branchId };
    req.user = user;
    const activityAt = new Date();
    sessions.updateOne({ _id: session._id }, { $set: { lastSeenAt: activityAt, expiresAt: new Date(activityAt.getTime() + 30 * 86400000) } })
      .catch(error => console.error('[Samarina Companion] session activity renewal failed:', error));
    if (bearer(req)) setCompanionCookie(res, req, bearer(req), 30 * 86400);
    return runWithRequestContext({
      currentBranch: session.branchId,
      currentBranchName: branch.branch_name || branch.name || '',
      license: session.license || null,
      loggedUser: user._id,
      loggedUserName: user.username || user.email || user.name || 'Samarina Companion',
    }, next);
  } catch (error) {
    console.error('[Samarina Companion] authentication failed:', error);
    return fail(res, 500, 'Erreur de vérification de la session.');
  }
}
router.get('/desktop/basket-jobs', protect, async (req, res) => {
  try {
    const branchId = activeBranchId(req);
    if (!branchId || !requestCanAccessBranch(req, branchId)) return fail(res, 403, 'Accès au magasin refusé.');
    const collection = req.db.collection('samarina_companion_basket_jobs'), now = new Date();
    const candidates = await collection.find({
      branchId: oid(branchId) || branchId, expiresAt: { $gt: now },
      $or: [{ state: 'pending' }, { state: 'processing', claimExpiresAt: { $lt: now } }]
    }).sort({ createdAt: 1 }).limit(30).toArray();
    const rows = [];
    for (const row of candidates) {
      const claimed = await collection.updateOne(
        { _id: row._id, $or: [{ state: 'pending' }, { state: 'processing', claimExpiresAt: { $lt: now } }] },
        { $set: { state: 'processing', claimedAt: now, claimExpiresAt: new Date(now.getTime() + 5 * 60000) } }
      );
      if (claimed.modifiedCount === 1) rows.push(row);
    }
    return res.json({ rows: rows.map(row => ({ id: sid(row._id), itemId: sid(row.itemId), quantity: row.quantity })) });
  } catch (error) {
    console.error('[Samarina Companion] desktop basket queue failed:', error);
    return fail(res, 500, 'Impossible de lire la file du panier mobile.');
  }
});
router.post('/desktop/basket-jobs/:id/ack', protect, async (req, res) => {
  try {
    const branchId = activeBranchId(req), id = oid(req.params.id);
    if (!branchId || !id || !requestCanAccessBranch(req, branchId)) return fail(res, 403, 'Accès au magasin refusé.');
    const state = req.body?.state === 'failed' ? 'failed' : 'added';
    await req.db.collection('samarina_companion_basket_jobs').updateOne(
      { _id: id, branchId: oid(branchId) || branchId, state: 'processing' },
      { $set: { state, completedAt: new Date(), result: String(req.body?.message || '').slice(0, 300) }, $unset: { claimExpiresAt: '' } }
    );
    return res.json({ ok: true });
  } catch (_) { return fail(res, 500, 'Impossible de confirmer l’ajout au panier.'); }
});
/* Desktop-only queue endpoints: authenticated with the ordinary POSNIC session. */
router.get('/desktop/print-jobs', protect, async (req, res) => {
  try {
    const branchId = activeBranchId(req);
    if (!branchId || !requestCanAccessBranch(req, branchId)) return fail(res, 403, 'Accès au magasin refusé.');
    const collection = req.db.collection('samarina_companion_print_jobs'), now = new Date();
    const candidates = await collection.find({
      branchId: oid(branchId) || branchId, expiresAt: { $gt: now },
      $or: [{ state: 'pending' }, { state: 'processing', claimExpiresAt: { $lt: now } }]
    }).sort({ createdAt: 1 }).limit(20).toArray();
    const rows = [];
    for (const row of candidates) {
      const claimed = await collection.updateOne(
        { _id: row._id, $or: [{ state: 'pending' }, { state: 'processing', claimExpiresAt: { $lt: now } }] },
        { $set: { state: 'processing', claimedAt: now, claimExpiresAt: new Date(now.getTime() + 5 * 60000) } }
      );
      if (claimed.modifiedCount === 1) rows.push(row);
    }
    return res.json({ rows: rows.map(row => ({ id: sid(row._id), itemId: sid(row.itemId), copies: row.copies })) });
  } catch (error) {
    console.error('[Samarina Companion] desktop print queue failed:', error);
    return fail(res, 500, 'Impossible de lire la file d’impression.');
  }
});
router.post('/desktop/print-jobs/:id/ack', protect, async (req, res) => {
  try {
    const branchId = activeBranchId(req), id = oid(req.params.id);
    if (!branchId || !id || !requestCanAccessBranch(req, branchId)) return fail(res, 403, 'Accès au magasin refusé.');
    const state = req.body?.state === 'failed' ? 'failed' : 'printed';
    await req.db.collection('samarina_companion_print_jobs').updateOne(
      { _id: id, branchId: oid(branchId) || branchId, state: 'processing' },
      { $set: { state, completedAt: new Date(), result: String(req.body?.message || '').slice(0, 300) }, $unset: { claimExpiresAt: '' } }
    );
    return res.json({ ok: true });
  } catch (_) { return fail(res, 500, 'Impossible de confirmer l’impression.'); }
});

router.use(companionAuth);
/* Record Companion-side changes without logging request bodies, passwords, tokens,
   search queries, or customer data. This covers remote edits, basket commands,
   print jobs, receiving and fitting-room actions. */
router.use((req, res, next) => {
  const method = String(req.method || '').toUpperCase();
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ||
      ['/heartbeat', '/logout'].includes(String(req.path || ''))) return next();
  res.once('finish', () => {
    const companion = req.companion || {};
    const route = String(req.route?.path || req.path || '').slice(0, 120);
    recordCompanionEvent(req, {
      event: 'action',
      action: method + ' ' + route,
      status: res.statusCode >= 400 ? 'failed' : 'success',
      httpStatus: res.statusCode,
      userId: companion.user?._id,
      userName: companion.user?.username || companion.user?.user_name || companion.user?.name,
      deviceId: companion.session?.deviceId,
      branchId: companion.branchId,
      authMethod: companion.session?.authMethod,
    });
  });
  next();
});
/* New mobile app data endpoints. All reads and writes remain branch/license scoped. */
router.get('/customers', async (req, res) => {
  try {
    const c = req.companion, q = String(req.query.q || '').trim().slice(0, 100);
    const branchScope = await dataSharing.scopeBranch('customers', c.branchId, { licenseId: c.session.license, branchId: c.branchId });
    let filter = { ...licenseFilter(c.session.license), is_deleted: { $ne: true }, ...(await demoData.filterFor('customers', { licenseId: c.session.license, branchId: c.branchId })) };
    filter = withBranchScope(filter, branchScope);
    if (q) {
      const safe = q.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&');
      const rx = new RegExp(safe, 'i');
      filter.$or = [{ name: rx }, { customer_name: rx }, { phone: rx }, { alternatePhone: rx }, { email: rx }];
    }
    const rows = await req.db.collection('customers').find(filter, {
      projection: { name: 1, customer_name: 1, phone: 1, alternatePhone: 1, email: 1, loyalty: 1, vip: 1, is_vip: 1, customer_status: 1, creditLimit: 1, currentBalance: 1, total_purchases: 1, totalPurchases: 1, totalSpent: 1, last_purchase: 1, lastPurchaseDate: 1, branch_id: 1, branch_access: 1 }
    }).sort({ name: 1 }).limit(100).toArray();
    const ids = rows.map(row => row._id);
    const customerIds = [...ids, ...ids.map(sid)];
    const sales = customerIds.length ? await req.db.collection('sales').find({
      customer_id: { $in: customerIds }, ...branchFilter(c.branchId), ...licenseFilter(c.session.license),
      is_deleted: { $ne: true }, ...require('../helpers/reportable-sales').reportableSales()
    }, { projection: { customer_id: 1, sales_total: 1, total: 1, grand_total: 1, items_total: 1, due_amount: 1, payment_pending: 1, pending: 1, balance: 1, paid_amount: 1, payment_paid: 1, created_date: 1, date: 1, sales_id: 1, invoice_number: 1 } }).sort({ created_date: -1 }).limit(10000).toArray() : [];
    const totals = new Map();
    for (const sale of sales) {
      const key = sid(sale.customer_id), t = totals.get(key) || { lifetime: 0, due: 0, count: 0, lastPurchase: null };
      const positive = values => { for (const value of values) { const number = Number(value); if (Number.isFinite(number) && number > 0) return number; } return 0; };
      const total = positive([sale.sales_total, sale.total, sale.grand_total, sale.items_total]);
      const due = positive([sale.due_amount, sale.payment_pending, sale.pending, sale.balance]);
      t.lifetime += total; t.due += due; t.count++;
      const date = sale.created_date || sale.date;
      if (date && (!t.lastPurchase || new Date(date) > new Date(t.lastPurchase))) t.lastPurchase = date;
      totals.set(key, t);
    }
    return res.set('Cache-Control', 'no-store').json({ rows: rows.map(row => {
      const t = totals.get(sid(row._id)) || {};
      return {
        id: sid(row._id), name: row.name || row.customer_name || 'Client', phone: row.phone || row.alternatePhone || '',
        email: row.email || '', vip: row.vip === true || row.is_vip === true || row.customer_status === 'VIP',
        points: Number(row.loyalty?.points) || 0,
        lifetime: Math.round((Number.isFinite(t.lifetime) ? t.lifetime : Number(row.totalSpent ?? row.total_purchases) || 0) * 100) / 100,
        due: Math.round(Math.max(0, Number.isFinite(t.due) ? t.due : Number(row.currentBalance) || 0) * 100) / 100,
        purchases: Number.isFinite(t.count) ? t.count : Number(row.totalPurchases ?? row.total_purchases) || 0,
        lastPurchase: t.lastPurchase || row.lastPurchaseDate || row.last_purchase || null
      };
    }) });
  } catch (error) {
    console.error('[Samarina Companion] customer search failed:', error?.stack || error);
    return fail(res, 500, 'Impossible de charger les clients du magasin.');
  }
});
router.get('/customers/:id', async (req, res) => {
  try {
    const c = req.companion, id = oid(req.params.id);
    if (!id) return fail(res, 400, 'Identifiant client invalide.');
    const branchScope = await dataSharing.scopeBranch('customers', c.branchId, { licenseId: c.session.license, branchId: c.branchId });
    let customerFilter = { _id: id, ...licenseFilter(c.session.license), is_deleted: { $ne: true }, ...(await demoData.filterCurrent('customers')) };
    customerFilter = withBranchScope(customerFilter, branchScope);
    const customer = await req.db.collection('customers').findOne(customerFilter, { projection: { name: 1, customer_name: 1, phone: 1, alternatePhone: 1, email: 1, loyalty: 1, vip: 1, is_vip: 1, customer_status: 1, creditLimit: 1, currentBalance: 1, totalSpent: 1, totalPurchases: 1, total_purchases: 1, last_purchase: 1, lastPurchaseDate: 1, address: 1, notes: 1 } });
    if (!customer) return fail(res, 404, 'Client introuvable dans ce magasin.');
    const customerIds = [id, sid(id)];
    const sales = await req.db.collection('sales').find({
      customer_id: { $in: customerIds }, ...branchFilter(c.branchId), ...licenseFilter(c.session.license),
      is_deleted: { $ne: true }, ...require('../helpers/reportable-sales').reportableSales()
    }, { projection: { sales_id: 1, invoice_number: 1, created_date: 1, date: 1, sales_total: 1, total: 1, grand_total: 1, items_total: 1, payment_pending: 1, due_amount: 1, pending: 1, balance: 1, payment_mode: 1, payments: 1, items: 1 } }).sort({ created_date: -1 }).limit(100).toArray();
    const ledger = await req.db.collection('transaction').find({
      customer_id: { $in: customerIds }, ...branchFilter(c.branchId), ...licenseFilter(c.session.license)
    }, { projection: { sale_id: 1, sale_total: 1, pending: 1, description: 1, created_date: 1, updated_date: 1 } }).sort({ created_date: -1 }).limit(100).toArray().catch(() => []);
    const positive = values => { for (const value of values) { const number = Number(value); if (Number.isFinite(number) && number > 0) return number; } return 0; };
    const total = sales.reduce((sum, sale) => sum + positive([sale.sales_total, sale.total, sale.grand_total, sale.items_total]), 0);
    const due = ledger.length ? ledger.reduce((sum, row) => sum + Math.max(0, Number(row.pending) || 0), 0) : Math.max(0, Number(customer.currentBalance) || 0);
    return res.set('Cache-Control', 'no-store').json({
      customer: { id: sid(customer._id), name: customer.name || customer.customer_name || 'Client', phone: customer.phone || customer.alternatePhone || '', email: customer.email || '', address: customer.address || '', notes: customer.notes || '', vip: customer.vip === true || customer.is_vip === true || customer.customer_status === 'VIP', points: Number(customer.loyalty?.points) || 0, creditLimit: Number(customer.creditLimit) || 0, lifetime: Math.round((sales.length ? total : Number(customer.totalSpent ?? customer.total_purchases) || 0) * 100) / 100, due: Math.round(due * 100) / 100, purchases: sales.length || Number(customer.totalPurchases ?? customer.total_purchases) || 0 },
      sales: sales.map(sale => ({ id: sid(sale._id), number: sale.invoice_number || sale.sales_id || sid(sale._id).slice(-7), date: sale.created_date || sale.date || null, total: Number(sale.sales_total ?? sale.total ?? sale.grand_total) || 0, due: Number(sale.payment_pending ?? sale.due_amount ?? sale.pending ?? sale.balance) || 0, payment: sale.payment_mode || '', items: Array.isArray(sale.items) ? sale.items.length : 0 })),
      payments: ledger.map(row => ({ date: row.created_date || row.updated_date || null, sale: sid(row.sale_id), amount: Number(row.sale_total) || 0, due: Number(row.pending) || 0, description: row.description || 'Crédit' }))
    });
  } catch (error) {
    console.error('[Samarina Companion] customer detail failed:', error);
    return fail(res, 500, 'Impossible de charger la fiche client.');
  }
});
router.get('/catalogue', async (req, res) => {
  try {
    const c = req.companion;
    const q = String(req.query.q || '').trim().slice(0, 120);
    const filter = { ...branchFilter(c.branchId), ...licenseFilter(c.session.license) };
    if (q) {
      const safe = q.replace(/[.*+?^${}()|[\]\\]/g, character => '\\' + character);
      const rx = new RegExp(safe, 'i');
      filter.$or = [
        { name: rx }, { barcode_id: rx }, { barcode: rx }, { itemid: rx },
        { sku: rx }, { sku_id: rx }, { variant_value: rx }, { variantValue: rx }
      ];
    }
    const total = await req.db.collection('items').countDocuments(filter);
    const rows = await req.db.collection('items').find(filter, {
      projection: {
        name: 1, barcode_id: 1, barcode: 1, itemid: 1, sku: 1, sku_id: 1,
        selling_price: 1, price: 1, price2: 1, price3: 1,
        selling_price_2: 1, selling_price_3: 1, price_2: 1, price_3: 1,
        company_price: 1, cost_price: 1, available_quantity: 1, quantity: 1,
        image: 1, cover_image: 1, variant_value: 1, variantValue: 1,
        variant_axis: 1, variantAxis: 1, track_inventory: 1, inventory: 1,
        category_name: 1, brand: 1
      }
    }).sort({ updated_date: -1, name: 1 }).limit(q ? 80 : 60).toArray();
    return res.set('Cache-Control', 'no-store').json({
      total,
      rows: rows.map(row => ({
        id: sid(row._id), name: row.name || 'Article',
        barcode: row.barcode_id || row.barcode || '',
        sku: row.sku || row.sku_id || row.itemid || '',
        selling_price: Number(row.selling_price ?? row.price ?? 0) || 0,
        price2: Number(row.price2 ?? row.selling_price_2 ?? row.price_2 ?? 0) || 0,
        price3: Number(row.price3 ?? row.selling_price_3 ?? row.price_3 ?? 0) || 0,
        company_price: Number(row.company_price ?? row.cost_price ?? 0) || 0,
        quantity: Number(row.available_quantity ?? row.quantity ?? 0) || 0,
        image: row.image || row.cover_image || '',
        variantValue: row.variant_value || row.variantValue || '',
        variantAxis: row.variant_axis || row.variantAxis || '',
        track_inventory: row.track_inventory !== false && row.inventory !== false,
        category_name: row.category_name || '', brand: row.brand || ''
      }))
    });
  } catch (error) {
    console.error('[Samarina Companion] catalogue query failed:', error);
    return fail(res, 500, 'Impossible de charger le catalogue du magasin.');
  }
});
router.post('/basket/push', async (req, res) => {
  try {
    const c = req.companion, lines = Array.isArray(req.body?.lines) ? req.body.lines : [];
    if (!lines.length || lines.length > 100) return fail(res, 400, 'Ajoutez entre 1 et 100 lignes au panier.');
    const jobs = req.db.collection('samarina_companion_basket_jobs'), now = new Date();
    const accepted = [];
    for (const line of lines) {
      const itemId = oid(line?.itemId), quantity = Number(line?.quantity);
      if (!itemId || !Number.isFinite(quantity) || quantity <= 0 || quantity > 10000)
        return fail(res, 400, 'Une ligne du panier contient un article ou une quantité invalide.');
      const item = await req.db.collection('items').findOne({
        _id: itemId, ...branchFilter(c.branchId), ...licenseFilter(c.session.license)
      }, { projection: { name: 1 } });
      if (!item) return fail(res, 404, 'Un article du panier est introuvable dans ce magasin.');
      accepted.push({
        itemId, quantity, name: item.name || 'Article',
        branchId: oid(c.branchId) || c.branchId,
        license: oid(c.session.license) || c.session.license,
        deviceId: c.session.deviceId, staffId: c.user._id,
        state: 'pending', createdAt: now, expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000)
      });
    }
    if (accepted.length) await jobs.insertMany(accepted);
    return res.status(202).json({ ok: true, count: accepted.length, message: 'Sélection envoyée à la file du PC. La caisse reste responsable de la vente et du paiement.' });
  } catch (error) {
    console.error('[Samarina Companion] basket push failed:', error);
    return fail(res, 500, 'Impossible de transmettre la sélection au PC.');
  }
});
router.post('/print-jobs', async (req, res) => {
  try {
    const c = req.companion, jobs = req.db.collection('samarina_companion_print_jobs');
    if (Array.isArray(req.body?.items)) {
      const batchId = String(req.body?.batchId || '').trim();
      const rawItems = req.body.items;
      if (!/^[A-Za-z0-9_-]{12,100}$/.test(batchId) || !rawItems.length || rawItems.length > 200)
        return fail(res, 400, 'Sélection d’impression invalide.');
      const parsedItems = rawItems.map(row => ({
        itemId: oid(row?.itemId),
        copies: Math.max(1, Math.min(999, Number(row?.copies) || 1))
      }));
      if (parsedItems.some(row => !row.itemId)) return fail(res, 400, 'Un ou plusieurs articles sont invalides.');
      const items = [...new Map(parsedItems.map(row => [sid(row.itemId), row])).values()];
      const ids = items.map(row => row.itemId);
      const found = await req.db.collection('items').find({
        _id: { $in: ids }, ...branchFilter(c.branchId), ...licenseFilter(c.session.license)
      }, { projection: { _id: 1 } }).toArray();
      if (found.length !== ids.length) return fail(res, 404, 'Un ou plusieurs articles sont introuvables dans ce magasin.');
      await jobs.createIndex({ deviceId: 1, batchId: 1, itemId: 1 }, {
        unique: true, partialFilterExpression: { batchId: { $type: 'string' } }
      });
      const now = new Date();
      try {
        await jobs.insertMany(items.map(row => ({
          itemId: row.itemId, copies: row.copies, batchId,
          branchId: oid(c.branchId) || c.branchId,
          license: oid(c.session.license) || c.session.license,
          deviceId: c.session.deviceId, staffId: c.user._id,
          state: 'pending', createdAt: now, expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000)
        })), { ordered: false });
      } catch (error) {
        if (error?.code !== 11000 && !error?.writeErrors?.some(writeError => writeError.code === 11000)) throw error;
      }
      const accepted = await jobs.countDocuments({ deviceId: c.session.deviceId, batchId, itemId: { $in: ids } });
      if (accepted !== ids.length) return fail(res, 503, 'Sélection partiellement transmise. Réessayez sans changer la sélection.');
      return res.status(202).json({ ok: true, count: accepted, batchId, message: 'Sélection envoyée à la file d’impression du PC.' });
    }
    const itemId = oid(req.body?.itemId);
    const copies = Math.max(1, Math.min(999, Number(req.body?.copies) || 1));
    if (!itemId) return fail(res, 400, 'Article invalide.');
    const item = await req.db.collection('items').findOne({
      _id: itemId, ...branchFilter(c.branchId), ...licenseFilter(c.session.license)
    }, { projection: { _id: 1 } });
    if (!item) return fail(res, 404, 'Article introuvable dans ce magasin.');
    const now = new Date();
    const result = await jobs.insertOne({
      itemId, copies, branchId: oid(c.branchId) || c.branchId,
      license: oid(c.session.license) || c.session.license,
      deviceId: c.session.deviceId, staffId: c.user._id,
      state: 'pending', createdAt: now, expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000)
    });
    return res.status(202).json({ ok: true, id: sid(result.insertedId), message: 'Demande ajoutée à la file d’impression du PC.' });
  } catch (error) {
    console.error('[Samarina Companion] print job creation failed:', error);
    return fail(res, 500, 'Impossible d’ajouter la demande d’impression.');
  }
});

router.get('/receiving/queue', async (req, res) => {
  try {
    const c = req.companion;
    const rows = await req.db.collection('samarina_receiving_queue').find({
      branchId: oid(c.branchId) || c.branchId,
      deviceId: c.session.deviceId,
      state: 'pending'
    }).sort({ createdAt: -1 }).limit(100).toArray();
    return res.json({ rows: rows.map(row => ({
      id: sid(row._id), itemId: sid(row.itemId), name: row.name || 'Article',
      barcode: row.barcode || '', quantity: Number(row.quantity) || 0,
      unit: row.unit || 'unité', state: row.state, createdAt: row.createdAt
    })) });
  } catch (error) {
    return fail(res, 500, 'Impossible de consulter la file de réception.');
  }
});


/* Companion reports delegate the financial calculation to the exact desktop report controller. */
router.get('/reports', async (req, res) => {
  try {
    const c = req.companion;
    if (!ownerAllowed(c.user)) return fail(res, 403, 'Accès aux rapports réservé au propriétaire ou responsable.');
    const branchName = c.branch.branch_name || c.branch.name || '';
    const timezone = c.branch.time_zone || process.env.DEFAULT_TIMEZONE || 'UTC';
    const moment = require('moment-timezone');
    const today = moment().tz(moment.tz.zone(timezone) ? timezone : 'UTC').format('YYYY-MM-DD');
    const reportReq = Object.create(req);
    Object.defineProperty(reportReq, 'query', { value: Object.assign({}, req.query, {
      branch: sid(c.branchId), type: 'VIEW',
      starting_date: req.query.starting_date || today,
      ending_date: req.query.ending_date || req.query.starting_date || today
    }), writable: true, configurable: true });
    return require('../controllers/sales.controller').dailySalesReports(reportReq, res);
  } catch (error) {
    console.error('[Samarina Companion] reports failed:', error);
    return fail(res, 500, 'Impossible de charger les rapports POSNIC.');
  }
});
function companionReportPeriod(req) {
  const c = req.companion, moment = require('moment-timezone');
  const timezone = c.branch.time_zone || process.env.DEFAULT_TIMEZONE || 'UTC';
  const today = moment().tz(moment.tz.zone(timezone) ? timezone : 'UTC').format('YYYY-MM-DD');
  const starting_date = String(req.query.starting_date || today);
  const ending_date = String(req.query.ending_date || starting_date);
  const period = require('../helpers/daily-report-period').dailyReportPeriod({ starting_date, ending_date }, timezone);
  return { period, start: period.start, end: period.end };
}
router.get('/reports/purchases', async (req, res) => {
  try {
    if (!ownerAllowed(req.companion.user)) return fail(res, 403, 'Accès aux rapports réservé au propriétaire ou responsable.');
    const c = req.companion, timezone = c.branch.time_zone || process.env.DEFAULT_TIMEZONE || 'UTC';
    const moment = require('moment-timezone'), today = moment().tz(moment.tz.zone(timezone) ? timezone : 'UTC').format('YYYY-MM-DD');
    const reportReq = Object.create(req);
    Object.defineProperty(reportReq, 'query', { value: Object.assign({}, req.query, {
      branch: sid(c.branchId),
      starting_date: req.query.starting_date || today,
      ending_date: req.query.ending_date || req.query.starting_date || today
    }), writable: true, configurable: true });
    return require('../controllers/receivings.controller').receivingsGraphicalReports(reportReq, res);
  } catch (error) {
    console.error('[Samarina Companion] purchase report failed:', error);
    return fail(res, 500, 'Impossible de charger le rapport des achats.');
  }
});
router.get('/reports/tickets', async (req, res) => {
  try {
    if (!ownerAllowed(req.companion.user)) return fail(res, 403, 'Accès aux rapports réservé au propriétaire ou responsable.');
    const { period } = companionReportPeriod(req), c = req.companion;
    const match = { $and: [
      require('../helpers/reportable-sales').reportableSales(),
      period.match('date', period.start),
      { branch_id: oid(c.branchId) || c.branchId },
      ...(c.session.license ? [{ license: oid(c.session.license) || c.session.license }] : [])
    ] };
    const rows = await req.db.collection('sales').find(match, {
      projection: { invoice_number: 1, sale_number: 1, date: 1, sales_total: 1, total: 1, customer_name: 1, customer: 1, payment_mode: 1, payments: 1, payment_pending: 1, items: 1 }
    }).sort({ date: -1 }).limit(100).toArray();
    return res.json({ rows: rows.map(row => ({
      id: sid(row._id), number: row.invoice_number || row.sale_number || sid(row._id).slice(-7),
      date: row.date, total: Number(row.sales_total || row.total) || 0,
      customer: row.customer_name || row.customer?.name || 'Client de passage',
      paymentMode: row.payment_mode || '', pending: Number(row.payment_pending) || 0,
      itemCount: Array.isArray(row.items) ? row.items.length : 0
    })) });
  } catch (error) {
    console.error('[Samarina Companion] report tickets failed:', error);
    return fail(res, 500, 'Impossible de charger les tickets.');
  }
});
router.get('/reports/tickets/:id', async (req, res) => {
  try {
    if (!ownerAllowed(req.companion.user)) return fail(res, 403, 'Accès aux rapports réservé au propriétaire ou responsable.');
    const id = oid(req.params.id);
    if (!id) return fail(res, 400, 'Ticket invalide.');
    const c = req.companion;
    const sale = await req.db.collection('sales').findOne({
      _id: id, branch_id: oid(c.branchId) || c.branchId,
      ...(c.session.license ? { license: oid(c.session.license) || c.session.license } : {}),
      ...require('../helpers/reportable-sales').reportableSales()
    });
    if (!sale) return fail(res, 404, 'Ticket introuvable.');
    return res.json({ ticket: {
      id: sid(sale._id), number: sale.invoice_number || sale.sale_number || sid(sale._id).slice(-7),
      date: sale.date, total: Number(sale.sales_total || sale.total) || 0,
      customer: sale.customer_name || sale.customer?.name || 'Client de passage',
      payments: sale.payments || [], paymentMode: sale.payment_mode || '',
      pending: Number(sale.payment_pending) || 0, items: sale.items || [],
      discount: Number(sale.discount) || 0
    } });
  } catch (error) {
    console.error('[Samarina Companion] report ticket detail failed:', error);
    return fail(res, 500, 'Impossible de charger le détail du ticket.');
  }
});

router.get('/bootstrap', (req, res) => {
  const c = req.companion;
  res.set('Cache-Control', 'no-store').json({
    staffName: c.user.username || c.user.name || 'Équipe',
    branchName: c.branch.branch_name || c.branch.name || 'Magasin',
    branchId: sid(c.branchId), currency: c.branch.currency || 'DA',
    role: String(c.user.role || c.user.usertype || '').toLowerCase(),
    isOwner: ownerAllowed(c.user)
  });
});
router.post('/heartbeat', async (req, res) => { await req.db.collection('samarina_companion_sessions').updateOne({ _id: req.companion.session._id }, { $set: { lastSeenAt: new Date() } }); return res.json({ ok: true, expiresAt: req.companion.session.expiresAt }); });
router.post('/logout', async (req, res) => {
  await req.db.collection('samarina_companion_sessions').updateOne({ _id: req.companion.session._id }, { $set: { revokedAt: new Date() } });
  await recordCompanionEvent(req, { event: 'logout', userId: req.companion.user?._id, userName: req.companion.user?.username || req.companion.user?.name, deviceId: req.companion.session?.deviceId, branchId: req.companion.branchId, authMethod: req.companion.session?.authMethod });
  setCompanionCookie(res, req, '', 0);
  res.json({ ok: true });
});
router.post('/expenses/quick', (req, res) => fail(res, 410, 'La saisie des dépenses reste réservée à la caisse PC SamarinaPOS.'));

router.post('/items', async (req, res) => {
  try {
    if (!ownerAllowed(req.companion.user)) return fail(res, 403, 'Création d’article réservée à un administrateur.');
    const c = req.companion, data = Object.assign({}, req.body || {});
    data.name = String(data.name || '').trim();
    data.selling_price = Number(data.selling_price);
    if (!data.name || !Number.isFinite(data.selling_price) || data.selling_price < 0)
      return fail(res, 400, 'Nom et prix de vente valides obligatoires.');
    data.barcode_id = String(data.barcode_id || '').trim();
    data.sku_id = String(data.sku_id || data.sku || '').trim();
    data.company_price = Number(data.company_price ?? data.purchase_cost_dzd ?? 0) || 0;
    data.available_quantity = Math.max(0, Number(data.available_quantity ?? data.quantity ?? 0) || 0);
    data.inventory = data.inventory !== false && data.track_inventory !== false;
    data.tax = Number(data.tax || 0); data.tax_type = data.tax_type || 'inclusive';
    data.discount_amount = Number(data.discount_amount || 0); data.discount_percentage = Number(data.discount_percentage || 0);
    if (typeof data.image === 'string') data.image = data.image ? [{ name: data.image, size: 0, cover: 'yes' }] : [];
    if (!Array.isArray(data.image)) data.image = [];
    data.cover_image = String(data.cover_image || data.image.find(photo => photo && photo.cover === 'yes')?.name || 'item.svg');
    const result = await itemService.addItem({ data, branchId: c.branchId, licenseId: c.session.license, user: c.user });
    if (!result || result.status !== true) return fail(res, 409, result?.message || 'Impossible de créer cet article.');
    const created = result.data?.id || result.data?._id || result.data?.created?.[0] || result.data;
    return res.status(201).json({ id: sid(created), data: { id: sid(created), name: data.name, selling_price: data.selling_price, barcode: data.barcode_id } });
  } catch (error) {
    console.error('[Samarina Companion] item creation failed:', error);
    return fail(res, 500, 'Impossible de créer cet article.');
  }
});
router.post('/items/createFamily', async (req, res) => {
  try {
    if (!ownerAllowed(req.companion.user)) return fail(res, 403, 'Création de variantes réservée à un administrateur.');
    const c = req.companion, data = req.body || {};
    if (!String(data.variant_parent_name || data.name || '').trim() || !Array.isArray(data.items) || !data.items.length)
      return fail(res, 400, 'Nom du groupe et variantes obligatoires.');
    data.variant_parent_name = String(data.variant_parent_name || data.name).trim();
    const result = await itemService.createItemFamily({ data, branchId: c.branchId, licenseId: c.session.license, user: c.user });
    if (!result || result.status !== true) return fail(res, 409, result?.message || 'Impossible de créer les variantes.');
    return res.status(201).json({ id: sid(result.data?.[0]?.id || result.data?.[0]?._id || result.data?.created?.[0] || ''), data: result.data });
  } catch (error) {
    console.error('[Samarina Companion] item family creation failed:', error);
    return fail(res, 500, 'Impossible de créer la famille d’articles.');
  }
});

router.get('/items/family',async(req,res)=>{
 try{
  if(!ownerAllowed(req.companion.user))return fail(res,403,'Consultation des matrices réservée à un administrateur.');
  const groupId=oid(req.query.group_id);if(!groupId)return fail(res,400,'Famille de variantes invalide.');
  const scope={variant_group_id:groupId,...branchFilter(req.companion.branchId),...licenseFilter(req.companion.session.license)};
  const [family,variants]=await Promise.all([
   req.db.collection('item_families').findOne({_id:groupId,...branchFilter(req.companion.branchId),...licenseFilter(req.companion.session.license)}),
   req.db.collection('items').find(scope).sort({variant_value_1:1,variant_value_2:1,name:1}).limit(500).toArray()
  ]);
  return res.json({family:family?{name:family.name,axes:family.axes||[],colors:family.colors||[],sizes:family.sizes||[],variant_group_id:sid(family.variant_group_id||family._id)}:null,variants:variants.map(row=>{const safe={...row,id:sid(row._id)};delete safe.license;delete safe.branch_id;delete safe.created_by_id;delete safe.updated_by_id;return safe;})});
 }catch(error){console.error('[Samarina Companion] variant family read failed:',error);return fail(res,500,'Impossible de charger la matrice de variantes.');}
});
router.put('/items/family/:group_id',async(req,res)=>{
 try{
  if(!ownerAllowed(req.companion.user))return fail(res,403,'Modification des matrices réservée à un administrateur.');
  req.user=req.companion.user;
  return require('../controllers/items.controller').updateFamily(req,res);
 }catch(error){console.error('[Samarina Companion] variant family update failed:',error);return fail(res,500,'Impossible de modifier la matrice de variantes.');}
});

router.get('/items/:id', async (req, res) => {
  try {
    const id = oid(req.params.id);
    if (!id) return fail(res, 400, 'Référence article invalide.');
    const row = await req.db.collection('items').findOne({
      _id: id, ...branchFilter(req.companion.branchId), ...licenseFilter(req.companion.session.license)
    });
    if (!row) return fail(res, 404, 'Article introuvable.');
    const safe = Object.assign({}, row);
    delete safe.license; delete safe.branch_id; delete safe.created_by_id; delete safe.updated_by_id;
    return res.json(Object.assign(safe, { id: sid(row._id), name: row.name || '', barcode: row.barcode_id || '', sku: row.sku || row.itemid || '', selling_price: Number(row.selling_price || 0), image: row.image || '', quantity: Number(row.available_quantity ?? row.quantity ?? 0), track_inventory: row.track_inventory !== false }));
  } catch (error) { return fail(res, 500, 'Impossible de charger cet article.'); }
});
router.put('/items/:id/details', async (req, res) => {
  try {
    if (!ownerAllowed(req.companion.user)) return fail(res, 403, 'Modification d’article réservée à un administrateur.');
    const id = oid(req.params.id), c = req.companion;
    if (!id) return fail(res, 400, 'Référence article invalide.');
    const filter = { _id: id, ...branchFilter(c.branchId), ...licenseFilter(c.session.license) };
    const existing = await req.db.collection('items').findOne(filter, { projection: { _id: 1 } });
    if (!existing) return fail(res, 404, 'Article introuvable dans ce magasin.');
    const data = Object.assign({}, req.body || {});
    data.name = String(data.name || '').trim();
    data.selling_price = Number(data.selling_price);
    if (!data.name || !Number.isFinite(data.selling_price) || data.selling_price < 0)
      return fail(res, 400, 'Nom et prix de vente valides obligatoires.');
    if (typeof data.image === 'string') data.image = data.image ? [{ name: data.image, size: 0, cover: 'yes' }] : [];
    if (!Array.isArray(data.image)) data.image = [];
    const result = await itemService.updateItem({ id: sid(id), data, branchId: c.branchId, licenseId: c.session.license, user: c.user });
    if (!result || result.status !== true) return fail(res, 409, result?.message || 'Impossible de modifier cet article.');
    return res.json({ ok: true, id: sid(id) });
  } catch (error) {
    console.error('[Samarina Companion] item detail update failed:', error);
    return fail(res, 500, 'Impossible de modifier cet article.');
  }
});
router.put('/items/:id', async (req, res) => {
  try {
    if (!ownerAllowed(req.companion.user)) return fail(res, 403, 'Modification d’article réservée à un administrateur.');
    const id = oid(req.params.id);
    if (!id) return fail(res, 400, 'Référence article invalide.');
    const c = req.companion;
    const filter = { _id: id, ...branchFilter(c.branchId), ...licenseFilter(c.session.license) };
    const existing = await req.db.collection('items').findOne(filter, { projection: { itemid: 1 } });
    if (!existing) return fail(res, 404, 'Article introuvable dans ce magasin.');
    const set = { updated_date: new Date() };
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'name')) set.name = String(req.body.name || '').trim();
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'barcode_id')) {
      const barcode = String(req.body.barcode_id || '').trim();
      if (barcode) {
        const itemBarcodes = require('../utils/item-barcodes');
        const conflict = await itemBarcodes.findConflict(req.db.collection('items'), [barcode], {
          branchId: oid(c.branchId) || c.branchId,
          licenseId: oid(c.session.license) || c.session.license,
          selfId: id
        });
        if (conflict) return fail(res, 409, conflict.message || 'Ce code-barres est déjà attribué.');
      }
      set.barcode_id = barcode;
    }
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'sku')) {
      const sku = String(req.body.sku || '').trim();
      if (sku) {
        const duplicate = await req.db.collection('items').findOne({
          ...branchFilter(c.branchId), ...licenseFilter(c.session.license),
          itemid: sku, _id: { $ne: id }
        }, { projection: { _id: 1 } });
        if (duplicate) return fail(res, 409, 'Cette référence SKU existe déjà dans ce magasin.');
      }
      set.itemid = sku;
    }
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'selling_price')) {
      const price = Number(req.body.selling_price);
      if (!Number.isFinite(price) || price < 0) return fail(res, 400, 'Prix invalide.');
      set.selling_price = price;
    }
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'image')) {
      const image = String(req.body.image || '').trim();
      set.image = image;
      set.multi_image = image ? [{ name: image, size: 0, cover: 'yes' }] : [];
    }
    if (c.user?._id) set.updated_by_id = c.user._id;
    if (c.user?.username || c.user?.name) set.updated_by = c.user.username || c.user.name;
    const result = await req.db.collection('items').updateOne(filter, { $set: set });
    if (!result.matchedCount) return fail(res, 404, 'Article introuvable dans ce magasin.');
    try { require('../sync/nudge').nudgeSyncAgent(); } catch (_) {}
    return res.json({ ok: true });
  } catch (error) {
    console.error('[Samarina Companion] item update failed:', error);
    return fail(res, 500, 'Impossible de modifier cet article.');
  }
});
router.post('/items/photo', (req, res, next) => {
  if (!ownerAllowed(req.companion.user)) return fail(res, 403, 'Gestion des photos réservée à un administrateur.');
  return require('../controllers/items.controller').uploadItemMultiImage(req, res, next);
});

router.post('/receiving/queue', async (req, res) => {
  try {
    if (!ownerAllowed(req.companion.user)) return fail(res, 403, 'Réception réservée à un administrateur.');
    const itemId = oid(req.body?.itemId), quantity = Number(req.body?.quantity);
    if (!itemId || !Number.isFinite(quantity) || quantity <= 0 || quantity > 100000) return fail(res, 400, 'Article ou quantité invalide.');
    const c = req.companion;
    const item = await req.db.collection('items').findOne({ _id: itemId, ...branchFilter(c.branchId), ...licenseFilter(c.session.license) }, {
      projection: { name: 1, barcode_id: 1, itemid: 1, company_price: 1, cost_price: 1, tax: 1, tax_type: 1, quantity: 1, available_quantity: 1, unit: 1, item_unit: 1, purchase_unit: 1, conversion_factor: 1 }
    });
    if (!item) return fail(res, 404, 'Article introuvable dans ce magasin.');
    const entryId = String(req.body?.entryId || '').trim();
    if (!/^[A-Za-z0-9_-]{12,100}$/.test(entryId)) return fail(res, 400, 'Identifiant de scan invalide.');
    const queueCollection = req.db.collection('samarina_receiving_queue');
    await queueCollection.createIndex({ deviceId: 1, entryId: 1 }, { unique: true, partialFilterExpression: { entryId: { $type: 'string' } } });
    const now = new Date();
    const result = await queueCollection.updateOne(
      { deviceId: c.session.deviceId, entryId, branchId: oid(c.branchId) || c.branchId },
      { $setOnInsert: {
        itemId, branchId: oid(c.branchId) || c.branchId, license: oid(c.session.license) || c.session.license,
        name: item.name || 'Article', barcode: item.barcode_id || '', quantity,
        companyPrice: Number(item.company_price || item.cost_price || 0),
        tax: Number(item.tax || 0), taxType: item.tax_type || 'exclusive',
        availableQuantity: Number(item.available_quantity ?? item.quantity ?? 0),
        unit: item.unit || item.item_unit || 'qty', itemid: item.itemid || item.barcode_id || '',
        purchaseUnit: item.purchase_unit || '', conversionFactor: Number(item.conversion_factor || 0),
        deviceId: c.session.deviceId, entryId, state: 'pending', createdAt: now, updatedAt: now, staffId: c.user._id
      } },
      { upsert: true }
    );
    res.json({ ok: true, id: String(result.upsertedId || ''), message: 'Article ajouté à la file de réception.' });
  } catch (error) {
    console.error('[Samarina Companion] receive queue failed:', error);
    fail(res, 500, 'Impossible d’ajouter cet article à la réception.');
  }
});


router.get('/print-jobs/status',async(req,res)=>{
  try{
    const c=req.companion;
    const rows=await req.db.collection('samarina_companion_print_jobs').find({
      branchId:oid(c.branchId)||c.branchId,
      license:oid(c.session.license)||c.session.license
    }).sort({createdAt:-1}).limit(30).toArray();
    const ids=rows.map(x=>x.itemId).filter(Boolean);
    const items=ids.length?await req.db.collection('items').find({_id:{$in:ids}} ,{projection:{name:1}}).toArray():[];
    const names=new Map(items.map(x=>[sid(x._id),x.name||'Article']));
    return res.json({rows:rows.map(x=>({id:sid(x._id),name:names.get(sid(x.itemId))||'Article',copies:x.copies,state:x.state,createdAt:x.createdAt,result:x.result||''}))});
  }catch(error){return fail(res,500,'Impossible de consulter la file d’impression.');}
});
router.get('/fitting-rooms',async(req,res)=>{
  try{
    const c=req.companion;
    const events=await req.db.collection('fitting_room_events').find({
      branch_id:oid(c.branchId)||c.branchId,
      ...(c.session.license?{license:oid(c.session.license)||c.session.license}:{})
    }).sort({timestamp:1}).limit(3000).toArray();
    const cabins=[1,2,3,4].map(cabinId=>({cabinId,items:[]}));
    for(const event of events){
      const cabin=cabins.find(x=>x.cabinId===Number(event.cabinId));if(!cabin)continue;
      if(event.eventType==='cabin_add'||event.eventType==='try_on'&&event.cabinId)cabin.items.push({eventId:event.eventId,itemId:sid(event.itemId),sku:event.sku||'',name:event.name||'Article',variant:event.variant||''});
      if(['cabin_remove','cabin_sold','cabin_rejected'].includes(event.eventType)){
        const index=cabin.items.findIndex(x=>x.eventId===event.sourceEventId);
        if(index>=0)cabin.items.splice(index,1);
      }
    }
    return res.json({cabins,updatedAt:new Date().toISOString()});
  }catch(error){console.error('[Samarina Companion] cabin state failed:',error);return fail(res,500,'Impossible de charger les cabines.');}
});
router.post('/fitting-rooms/events',async(req,res)=>{
  try{
    const c=req.companion,cabinId=Number(req.body?.cabinId),eventType=String(req.body?.eventType||''),eventId=String(req.body?.eventId||'').slice(0,100);
    if(![1,2,3,4].includes(cabinId)||!/^mob-[A-Za-z0-9_-]{8,90}$/.test(eventId))return fail(res,400,'Cabine ou identifiant d’événement invalide.');
    if(!['cabin_add','cabin_remove','cabin_sold','cabin_rejected'].includes(eventType))return fail(res,400,'Action cabine invalide.');
    const now=new Date(),collection=req.db.collection('fitting_room_events');
    await collection.createIndex({branch_id:1,license:1,eventId:1},{unique:true,name:'fitting_room_event_identity'});
    let item=null;
    if(eventType==='cabin_add'){
      const itemId=oid(req.body?.itemId);if(!itemId)return fail(res,400,'Article invalide.');
      item=await req.db.collection('items').findOne({_id:itemId,...branchFilter(c.branchId),...licenseFilter(c.session.license)},{projection:{name:1,barcode_id:1,itemid:1,variant_axis:1,variant_value:1}});
      if(!item)return fail(res,404,'Article introuvable dans ce magasin.');
    }
    const sourceEventId=String(req.body?.sourceEventId||'').slice(0,100);
    if(eventType!=='cabin_add'&&!sourceEventId)return fail(res,400,'Article de cabine introuvable.');
    await collection.updateOne(
      {branch_id:oid(c.branchId)||c.branchId,license:oid(c.session.license)||c.session.license,eventId},
      {$setOnInsert:{
        branch_id:oid(c.branchId)||c.branchId,license:oid(c.session.license)||c.session.license,eventId,cabinId,
        eventType,sourceEventId:sourceEventId||'',itemId:item?item._id:null,
        sku:item?(item.barcode_id||item.itemid||sid(item._id)):'',
        name:item?(item.name||'Article'):'',variant:item?[item.variant_axis,item.variant_value].filter(Boolean).join(' / '):'',
        timestamp:now,outcome:eventType==='cabin_sold'?'sold':eventType==='cabin_rejected'?'rejected':null,
        rejectReason:eventType==='cabin_rejected'?String(req.body?.rejectReason||'Refus depuis compagnon').slice(0,160):'',createdAt:now,source:'mobile-companion'
      }},{upsert:true}
    );
    return res.json({ok:true,accepted:true});
  }catch(error){console.error('[Samarina Companion] cabin event failed:',error);return fail(res,500,'Impossible de synchroniser cette action cabine.');}
});

router.get('/dashboard', async (req, res) => {
  try {
    if (!ownerAllowed(req.companion.user)) return fail(res, 403, 'Tableau de bord réservé au propriétaire ou administrateur.');
    const branchId = oid(req.companion.branchId) || req.companion.branchId;
    const start = new Date(); start.setHours(0, 0, 0, 0);
    const sales = await req.db.collection('sales').find({ branch_id: branchId, $or: [{ created_date: { $gte: start } }, { date: { $gte: start } }] }).limit(5000).toArray();
    const totals = { revenue: 0, cash: 0, electronic: 0, debt: 0, discounts: 0, voids: 0 };
    for (const sale of sales) {
      const state = String(sale.sale_status || sale.status || '').toLowerCase();
      if (state.includes('void') || state.includes('cancel')) { totals.voids++; continue; }
      const saleTotal = Number(sale.sales_total ?? sale.total ?? sale.grand_total ?? 0) || 0;
      totals.revenue += saleTotal;
      const payments = Array.isArray(sale.payments) ? sale.payments : [];
      const paid = payments.reduce((sum, payment) => {
        const method = String(payment.method || '').toLowerCase();
        const amount = Number(payment.amount || 0);
        if (method === 'cash') totals.cash += amount;
        else if (['card','tpe','bank_transfer','baridimob','baridi mob','baridi_mob'].includes(method)) totals.electronic += amount;
        return sum + (method === 'credit' ? 0 : amount);
      }, payments.length ? 0 : (Number(sale.paid_amount ?? sale.amount_paid ?? sale.total_paid ?? 0) || 0));
      if (!payments.length) {
        const method = String(sale.payment_method || sale.payment_mode || '').toLowerCase();
        const paidAmount = Number(sale.paid_amount ?? sale.amount_paid ?? sale.total_paid ?? 0) || 0;
        if (method === 'cash') totals.cash += paidAmount;
        else if (['card','tpe','bank_transfer','baridimob','baridi mob','baridi_mob'].includes(method)) totals.electronic += paidAmount;
      }
      totals.debt += Math.max(0, Number(sale.payment_pending ?? sale.pending ?? (saleTotal - paid)) || 0);
      totals.discounts += Number(sale.discount_amount ?? sale.discount ?? sale.discount_total ?? 0) || 0;
    }
    const items = await req.db.collection('items').countDocuments({ branch_id: branchId });
    const zrSummary = await req.db.collection('zr_deliveries').aggregate([
      { $match: { branch_id: branchId, license: oid(req.companion.session.license) || req.companion.session.license, status: { $nin: ['ANNULEE', 'RETOUR'] } } },
      { $group: { _id: null, count: { $sum: 1 }, cod: { $sum: '$cod_total' } } }
    ]).toArray().catch(() => []);
    const zrExpress = Number(zrSummary[0]?.count || 0);
    const zrCod = Number(zrSummary[0]?.cod || 0);
    res.json({ date: start.toISOString().slice(0,10), currency: req.companion.branch.currency || 'DA', totals, salesCount: sales.length, itemCount: items, zrExpress, zrCod });
  } catch (error) {
    console.error('[Samarina Companion] dashboard failed:', error);
    fail(res, 500, 'Impossible de charger le tableau de bord.');
  }
});

router.get('/dashboard/daily', async (req, res) => {
  try {
    if (!ownerAllowed(req.companion.user)) return fail(res, 403, 'Tableau de bord réservé au propriétaire ou administrateur.');
    const c = req.companion, moment = require('moment-timezone');
    const timezone = c.branch.time_zone && moment.tz.zone(c.branch.time_zone) ? c.branch.time_zone : 'Africa/Algiers';
    const today = moment().tz(timezone).format('YYYY-MM-DD');
    let endDay = moment.tz(String(req.query.ending_date || today), 'YYYY-MM-DD', true, timezone);
    if (!endDay.isValid()) return fail(res, 400, 'Date de fin invalide.');
    let startDay;
    if (req.query.starting_date) {
      startDay = moment.tz(String(req.query.starting_date), 'YYYY-MM-DD', true, timezone);
      if (!startDay.isValid()) return fail(res, 400, 'Date de début invalide.');
    } else {
      const days = Math.min(90, Math.max(1, Number(req.query.days) || 30));
      startDay = endDay.clone().subtract(days - 1, 'days');
    }
    if (startDay.isAfter(endDay, 'day')) return fail(res, 400, 'La date de début doit précéder la date de fin.');
    if (endDay.diff(startDay, 'days') > 89) startDay = endDay.clone().subtract(89, 'days');
    const start = startDay.clone().startOf('day').toDate(), end = endDay.clone().endOf('day').toDate();
    const sales = await req.db.collection('sales').find({
      ...branchFilter(c.branchId), ...licenseFilter(c.session.license),
      $and: [
        { $or: [{ created_date: { $gte: start, $lte: end } }, { date: { $gte: start, $lte: end } }] },
        require('../helpers/reportable-sales').reportableSales()
      ]
    }).limit(30000).toArray();
    const grouped = new Map();
    const dayCount = endDay.diff(startDay, 'days') + 1;
    for (let offset = 0; offset < dayCount; offset++) {
      const key = startDay.clone().add(offset, 'days').format('YYYY-MM-DD');
      grouped.set(key, { date: key, revenue: 0, cash: 0, electronic: 0, debt: 0, discounts: 0, salesCount: 0, voids: 0 });
    }
    for (const sale of sales) {
      const raw = sale.created_date || sale.date || sale.createdAt;
      if (!raw) continue;
      const parsedDate = raw instanceof Date ? raw : new Date(raw);
      if (Number.isNaN(parsedDate.getTime())) continue;
      const key = moment.tz(parsedDate, timezone).format('YYYY-MM-DD'), day = grouped.get(key);
      if (!day) continue;
      const gross = Number(sale.sales_total ?? sale.total ?? sale.grand_total ?? 0) || 0;
      const returns = Number(sale.items_return_total ?? sale.return_total ?? 0) || 0;
      const total = Math.max(0, gross - returns);
      day.salesCount++;
      day.revenue += total;
      day.discounts += Number(sale.sale_extra_discount ?? sale.extra_discount ?? sale.discount ?? sale.discount_amount ?? 0) || 0;
      const payments = Array.isArray(sale.payments) ? sale.payments : [];
      let paid = 0;
      const addTender = (methodValue, amountValue) => {
        const method = String(methodValue || '').toLowerCase().replace(/[ _-]/g, '');
        const amount = Math.max(0, Number(amountValue) || 0);
        if (method === 'cash' || method.includes('espèce')) day.cash += amount;
        else if (['card','tpe','banktransfer','baridimob'].includes(method) || method.includes('baridi')) day.electronic += amount;
        if (method !== 'credit' && method !== 'crédit') paid += amount;
      };
      if (payments.length) payments.forEach(payment => addTender(payment.method || payment.payment_method || payment.payment_mode, payment.amount ?? payment.paid_amount ?? payment.value));
      else addTender(sale.payment_method || sale.payment_mode, sale.paid_amount ?? sale.amount_paid ?? sale.total_paid);
      day.debt += Math.max(0, Number(sale.payment_pending ?? sale.pending ?? (total - paid)) || 0);
    }
    return res.set('Cache-Control', 'no-store').json({ days: Array.from(grouped.values()), period: grouped.size, currency: c.branch.currency || 'DA', timezone });
  } catch (error) {
    console.error('[Samarina Companion] daily dashboard report failed:', error?.stack || error);
    return fail(res, 500, 'Impossible de charger le rapport détaillé par jour.');
  }
});

router.get('/owner/settings', async (req, res) => {
  if (!ownerAllowed(req.companion.user)) return fail(res, 403, 'Accès propriétaire requis.');
  const row = await req.db.collection('samarina_companion_settings').findOne({ branchId: oid(req.companion.branchId) || req.companion.branchId }) || {};
  res.json({ ownerPhone: row.ownerPhone || '', autoZReport: row.autoZReport === true });
});
router.put('/owner/settings', async (req, res) => {
  if (!ownerAllowed(req.companion.user)) return fail(res, 403, 'Accès propriétaire requis.');
  const ownerPhone = String(req.body?.ownerPhone || '').trim();
  if (ownerPhone && !/^\+?[0-9 ()-]{8,20}$/.test(ownerPhone)) return fail(res, 400, 'Numéro WhatsApp invalide.');
  await req.db.collection('samarina_companion_settings').updateOne(
    { branchId: oid(req.companion.branchId) || req.companion.branchId },
    { $set: { ownerPhone, autoZReport: req.body?.autoZReport === true, updatedAt: new Date() }, $setOnInsert: { createdAt: new Date() } },
    { upsert: true }
  );
  res.json({ ok: true });
});
router.post('/owner/z-report', async (req, res) => {
  try {
    if (!ownerAllowed(req.companion.user)) return fail(res, 403, 'Accès propriétaire requis.');
    const branchId = req.companion.branchId;
    const config = await req.db.collection('samarina_companion_settings').findOne({ branchId: oid(branchId) || branchId });
    if (!config?.ownerPhone) return fail(res, 400, 'Configurez le numéro WhatsApp du propriétaire dans les paramètres du compagnon.');
    const start = new Date(); start.setHours(0,0,0,0);
    const sales = await req.db.collection('sales').find({ branch_id: oid(branchId) || branchId, $or: [{ created_date: { $gte: start } }, { date: { $gte: start } }] }).limit(5000).toArray();
    const total = sales.reduce((sum, sale) => sum + (Number(sale.sales_total ?? sale.total ?? 0) || 0), 0);
    const branch = req.companion.branch, deviceId = branch.whatsapp_device_id || 'default_device';
    const sent = await require('../services/whatsapp.service').sendMessage(deviceId, branchId, config.ownerPhone,
      'Z-REPORT · ' + (branch.branch_name || branch.name || 'Magasin') + '\nVentes : ' + sales.length +
      '\nChiffre d’affaires : ' + total.toLocaleString('fr-DZ') + ' DA\nDate : ' + new Date().toLocaleString('fr-DZ'));
    if (!sent.status) return fail(res, 503, sent.message || 'Envoi WhatsApp indisponible.');
    res.json({ ok: true, message: 'Rapport Z envoyé au propriétaire.' });
  } catch (error) {
    console.error('[Samarina Companion] Z report failed:', error);
    fail(res, 500, 'Impossible d’envoyer le rapport Z.');
  }
});
module.exports = router;
