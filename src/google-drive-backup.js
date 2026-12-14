'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const ROOT_NAME = 'SamarinaPOS Backups';
const SCOPES = ['https://www.googleapis.com/auth/drive.file', 'openid', 'email'];

class GoogleDriveBackup {
  constructor({ userDataPath, safeStorage, shell } = {}) {
    this.userDataPath = userDataPath || process.cwd();
    this.safeStorage = safeStorage;
    this.shell = shell;
    this.configPath = path.join(this.userDataPath, 'google-drive-backup.json');
    this.tokenPath = path.join(this.userDataPath, 'google-drive-token.enc');
    this.keyPath = path.join(this.userDataPath, 'google-drive-recovery-key.enc');
    this.historyPath = path.join(this.userDataPath, 'google-drive-history.json');
    this.busy = false;
  }

  _readConfig() {
    try { return { autoUpload: false, rootFolderId: '', ...(JSON.parse(fs.readFileSync(this.configPath, 'utf8')) || {}) }; }
    catch (_) { return { autoUpload: false, rootFolderId: '' }; }
  }

  _writeConfig(patch) {
    const next = { ...this._readConfig(), ...patch };
    fs.mkdirSync(this.userDataPath, { recursive: true });
    fs.writeFileSync(this.configPath, JSON.stringify(next, null, 2), { mode: 0o600 });
    return next;
  }

  _encrypt(value) {
    if (!this.safeStorage || !this.safeStorage.isEncryptionAvailable()) {
      throw new Error('Le stockage sécurisé Windows est indisponible. Impossible de conserver les identifiants Google.');
    }
    return this.safeStorage.encryptString(String(value || '')).toString('base64');
  }

  _decrypt(value) {
    if (!value) return '';
    if (!this.safeStorage || !this.safeStorage.isEncryptionAvailable()) {
      throw new Error('Le stockage sécurisé Windows est indisponible.');
    }
    return this.safeStorage.decryptString(Buffer.from(value, 'base64'));
  }

  _credentials() {
    const cfg = this._readConfig();
    return { clientId: String(cfg.clientId || ''), clientSecret: this._decrypt(cfg.clientSecretEnc || '') };
  }

  configure({ clientId, clientSecret } = {}) {
    const id = String(clientId || '').trim();
    const secret = String(clientSecret || '').trim();
    if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(id)) {
      throw new Error('Client ID Google invalide. Utilisez un identifiant OAuth de type application de bureau.');
    }
    if (!secret || secret.length > 500) throw new Error('Client Secret Google manquant ou invalide.');
    this._writeConfig({ clientId: id, clientSecretEnc: this._encrypt(secret) });
    return { success: true, configured: true };
  }

  _readToken() {
    try { return JSON.parse(this._decrypt(fs.readFileSync(this.tokenPath, 'utf8'))); }
    catch (_) { return null; }
  }

  _writeToken(token) {
    fs.writeFileSync(this.tokenPath, this._encrypt(JSON.stringify(token)), { mode: 0o600 });
  }

  _backupKey(create = false) {
    if (fs.existsSync(this.keyPath)) {
      let encoded;
      try { encoded = this._decrypt(fs.readFileSync(this.keyPath, 'utf8')); }
      catch (_) { throw new Error('La clé de récupération locale existe mais ne peut pas être déchiffrée. Ne la régénérez pas : importez la copie de récupération sauvegardée.'); }
      const key = Buffer.from(encoded, 'base64');
      if (key.length !== 32) throw new Error('La clé de récupération locale est corrompue. Importez la copie de récupération sauvegardée.');
      return key;
    }
    if (!create) throw new Error('Clé de récupération absente. Générez-la et conservez-la avant le premier envoi Google Drive.');
    const key = crypto.randomBytes(32);
    fs.writeFileSync(this.keyPath, this._encrypt(key.toString('base64')), { mode: 0o600 });
    return key;
  }

  getRecoveryKey() {
    return { success: true, recoveryKey: this._backupKey(true).toString('base64') };
  }

  importRecoveryKey(value) {
    const encoded = String(value || '').trim();
    let key;
    try { key = Buffer.from(encoded, 'base64'); } catch (_) { key = Buffer.alloc(0); }
    if (key.length !== 32 || key.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) {
      throw new Error('Clé de récupération invalide. La clé doit contenir 32 octets encodés en Base64.');
    }
    fs.writeFileSync(this.keyPath, this._encrypt(key.toString('base64')), { mode: 0o600 });
    return { success: true, hasRecoveryKey: true };
  }

  async _encryptFile(source, destination, key) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    fs.writeFileSync(destination, Buffer.concat([Buffer.from('SPGB1'), iv, Buffer.alloc(16)]), { flag: 'w' });
    try {
      await pipeline(fs.createReadStream(source), cipher, fs.createWriteStream(destination, { flags: 'a' }));
      const tag = cipher.getAuthTag();
      const fd = fs.openSync(destination, 'r+');
      try { fs.writeSync(fd, tag, 0, tag.length, 17); } finally { fs.closeSync(fd); }
    } catch (error) {
      try { fs.rmSync(destination, { force: true }); } catch (_) {}
      throw error;
    }
  }

  async _decryptFile(source, destination, key) {
    const fd = fs.openSync(source, 'r');
    const header = Buffer.alloc(33);
    let read;
    try { read = fs.readSync(fd, header, 0, 33, 0); } finally { fs.closeSync(fd); }
    if (read !== 33 || header.subarray(0, 5).toString() !== 'SPGB1') throw new Error('Format de sauvegarde chiffrée invalide.');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, header.subarray(5, 17));
    decipher.setAuthTag(header.subarray(17, 33));
    try {
      await pipeline(fs.createReadStream(source, { start: 33 }), decipher, fs.createWriteStream(destination, { flags: 'wx' }));
    } catch (error) {
      try { fs.rmSync(destination, { force: true }); } catch (_) {}
      throw new Error('Déchiffrement impossible : clé incorrecte ou fichier endommagé.');
    }
  }

  _history() {
    try { return JSON.parse(fs.readFileSync(this.historyPath, 'utf8')); }
    catch (_) { return []; }
  }

  _record(entry) {
    const rows = [entry, ...this._history()].slice(0, 100);
    fs.writeFileSync(this.historyPath, JSON.stringify(rows, null, 2), { mode: 0o600 });
  }

  async _json(url, options = {}) {
    const response = await fetch(url, {
      ...options,
      headers: { ...(options.headers || {}), ...(options.token ? { Authorization: 'Bearer ' + options.token } : {}) },
      signal: options.signal || AbortSignal.timeout(60000),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = body?.error?.message || ('Google Drive HTTP ' + response.status);
      throw new Error(message);
    }
    return { body, response };
  }

  async _refreshToken(token) {
    if (!token?.refresh_token) throw new Error('La session Google a expiré. Reconnectez Google Drive.');
    const { clientId, clientSecret } = this._credentials();
    const body = new URLSearchParams({
      client_id: clientId, client_secret: clientSecret,
      refresh_token: token.refresh_token, grant_type: 'refresh_token',
    });
    const { body: result } = await this._json('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body,
    });
    const next = { ...token, ...result, refresh_token: result.refresh_token || token.refresh_token,
      expires_at: Date.now() + Number(result.expires_in || 3600) * 1000 };
    this._writeToken(next);
    return next;
  }

  async _accessToken() {
    let token = this._readToken();
    if (!token?.access_token) throw new Error('Google Drive n’est pas connecté.');
    if (Number(token.expires_at || 0) < Date.now() + 60000) token = await this._refreshToken(token);
    return token.access_token;
  }

  async connect() {
    const { clientId, clientSecret } = this._credentials();
    if (!clientId || !clientSecret) throw new Error('Configurez d’abord le Client ID et le Client Secret Google.');
    const state = crypto.randomBytes(24).toString('hex');
    const verifier = crypto.randomBytes(48).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const server = http.createServer();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    const redirectUri = 'http://127.0.0.1:' + address.port + '/oauth2callback';
    const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    authUrl.search = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: 'code',
      scope: SCOPES.join(' '), access_type: 'offline', prompt: 'consent',
      state, code_challenge: challenge, code_challenge_method: 'S256',
    }).toString();

    const callback = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Délai de connexion Google dépassé. Réessayez.')), 180000);
      server.on('request', (req, res) => {
        let url;
        try { url = new URL(req.url, redirectUri); } catch (_) { res.writeHead(400).end('Invalid request'); return; }
        if (url.pathname !== '/oauth2callback') { res.writeHead(404).end('Not found'); return; }
        if (url.searchParams.get('state') !== state) {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Invalid OAuth state.');
          clearTimeout(timeout); reject(new Error('Réponse OAuth invalide.')); return;
        }
        const code = url.searchParams.get('code');
        const error = url.searchParams.get('error');
        res.writeHead(error ? 400 : 200, { 'Content-Type': 'text/html; charset=utf-8' })
          .end(error ? 'Connexion Google annulée. Vous pouvez fermer cette fenêtre.' : 'Google Drive connecté. Vous pouvez revenir à SamarinaPOS.');
        clearTimeout(timeout);
        if (error || !code) reject(new Error('Connexion Google annulée ou refusée.'));
        else resolve(code);
      });
    });

    try {
      await this.shell.openExternal(authUrl.toString());
      const code = await callback;
      const form = new URLSearchParams({
        code, client_id: clientId, client_secret: clientSecret,
        redirect_uri: redirectUri, grant_type: 'authorization_code', code_verifier: verifier,
      });
      const { body: token } = await this._json('https://oauth2.googleapis.com/token', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form,
      });
      if (!token.access_token) throw new Error('Google n’a pas retourné de jeton d’accès.');
      this._writeToken({ ...token, expires_at: Date.now() + Number(token.expires_in || 3600) * 1000 });
      const account = await this._account();
      return { success: true, connected: true, email: account.email || '' };
    } finally {
      try { server.close(); } catch (_) {}
    }
  }

  async _account() {
    const token = await this._accessToken();
    const { body } = await this._json('https://www.googleapis.com/oauth2/v2/userinfo', { token });
    return { email: String(body.email || '') };
  }

  async status() {
    const cfg = this._readConfig();
    const token = this._readToken();
    let email = '';
    let connected = false;
    let error = '';
    if (token?.access_token) {
      try { email = (await this._account()).email; connected = true; }
      catch (e) { error = e.message; }
    }
    const history = this._history();
    return {
      configured: !!(cfg.clientId && cfg.clientSecretEnc), clientId: cfg.clientId || '',
      connected, email, autoUpload: !!cfg.autoUpload, hasRecoveryKey: fs.existsSync(this.keyPath),
      lastBackup: history[0] || null, history: history.slice(0, 10), error,
    };
  }

  isAutoUploadEnabled() { return !!this._readConfig().autoUpload; }
  hasRefreshToken() { return !!this._readToken()?.refresh_token; }
  needsRetry() { const last = this._history()[0]; return !last || last.success !== true; }

  setAutoUpload(enabled) {
    if (enabled) {
      this._backupKey(false);
      if (!this.hasRefreshToken()) throw new Error('Connectez Google Drive avant d’activer les envois automatiques.');
    }
    this._writeConfig({ autoUpload: !!enabled });
    return { success: true, autoUpload: !!enabled };
  }

  disconnect() {
    try { fs.rmSync(this.tokenPath, { force: true }); } catch (_) {}
    this._writeConfig({ autoUpload: false, rootFolderId: '' });
    return { success: true, connected: false };
  }

  async _driveJson(endpoint, token, options = {}) {
    return this._json(DRIVE_API + endpoint, { ...options, token });
  }

  async _createFolder(name, parentId, token) {
    const metadata = { name, mimeType: FOLDER_MIME, ...(parentId ? { parents: [parentId] } : {}) };
    const { body } = await this._driveJson('/files?fields=id,name', token, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(metadata),
    });
    return body;
  }

  async _rootFolder(token) {
    const cfg = this._readConfig();
    if (cfg.rootFolderId) {
      try {
        const { body } = await this._driveJson('/files/' + encodeURIComponent(cfg.rootFolderId) + '?fields=id,mimeType,trashed', token);
        if (body.id && body.mimeType === FOLDER_MIME && !body.trashed) return body.id;
      } catch (_) {}
    }
    const q = "name = '" + ROOT_NAME.replace(/'/g, "\\'") + "' and mimeType = '" + FOLDER_MIME + "' and trashed = false";
    const { body } = await this._driveJson('/files?q=' + encodeURIComponent(q) + '&pageSize=10&fields=files(id,name)', token);
    const folder = body.files?.[0] || await this._createFolder(ROOT_NAME, null, token);
    this._writeConfig({ rootFolderId: folder.id });
    return folder.id;
  }

  async _uploadFile(filePath, name, parentId, token) {
    const stat = fs.statSync(filePath);
    const mime = name.endsWith('.enc') ? 'application/octet-stream' : name.endsWith('.gz') ? 'application/gzip' : 'application/json';
    const metadata = { name, parents: [parentId] };
    const init = await fetch(UPLOAD_API + '/files?uploadType=resumable&fields=id,name,size,createdTime', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mime,
        'X-Upload-Content-Length': String(stat.size),
      },
      body: JSON.stringify(metadata),
      signal: AbortSignal.timeout(60000),
    });
    if (!init.ok) throw new Error('Google Drive upload initialization failed (HTTP ' + init.status + ').');
    const uploadUrl = init.headers.get('location');
    if (!uploadUrl || !uploadUrl.startsWith('https://www.googleapis.com/')) throw new Error('Google returned an invalid upload URL.');
    const stream = fs.createReadStream(filePath);
    const response = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': mime, 'Content-Length': String(stat.size) },
      body: stream, duplex: 'half', signal: AbortSignal.timeout(30 * 60 * 1000),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result?.error?.message || ('Google Drive upload failed (HTTP ' + response.status + ').'));
    return result;
  }

  async uploadBackup(folderPath) {
    if (this.busy) throw new Error('Un transfert Google Drive est déjà en cours.');
    this.busy = true;
    const started = Date.now();
    let temporaryDirectory = '';
    try {
      const token = await this._accessToken();
      const encryptionKey = this._backupKey(false);
      const resolved = path.resolve(folderPath);
      const manifest = path.join(resolved, 'manifest.json');
      if (!fs.existsSync(manifest) || !fs.statSync(manifest).isFile()) throw new Error('Dossier de sauvegarde invalide.');
      const rootId = await this._rootFolder(token);
      const name = path.basename(resolved).slice(0, 120);
      const q = "'" + rootId + "' in parents and name = '" + name.replace(/'/g, "\\'") + "' and trashed = false";
      const existing = await this._driveJson('/files?q=' + encodeURIComponent(q) + '&pageSize=5&fields=files(id,name)', token);
      let remote = existing.body.files?.[0];
      if (!remote) remote = await this._createFolder(name, rootId, token);
      const files = fs.readdirSync(resolved, { withFileTypes: true })
        .filter(entry => entry.isFile() && !entry.name.startsWith('.') && !entry.name.endsWith('.tmp'))
        .map(entry => path.join(resolved, entry.name));
      temporaryDirectory = path.join(this.userDataPath, 'drive-upload-' + Date.now());
      fs.mkdirSync(temporaryDirectory, { recursive: true });
      let uploaded = 0, bytes = 0;
      for (const file of files) {
        const originalName = path.basename(file);
        const encryptedPath = path.join(temporaryDirectory, originalName + '.enc');
        await this._encryptFile(file, encryptedPath, encryptionKey);
        const qFile = "'" + remote.id + "' in parents and name = '" + (originalName + '.enc').replace(/'/g, "\\'") + "' and trashed = false";
        const oldFiles = await this._driveJson('/files?q=' + encodeURIComponent(qFile) + '&pageSize=20&fields=files(id)', token);
        for (const old of oldFiles.body.files || []) {
          await this._driveJson('/files/' + encodeURIComponent(old.id), token, { method: 'DELETE' });
        }
        const result = await this._uploadFile(encryptedPath, originalName + '.enc', remote.id, token);
        uploaded += 1; bytes += Number(result.size || fs.statSync(encryptedPath).size);
      }
      const result = { success: true, folderId: remote.id, name, files: uploaded, size: bytes, timestamp: new Date().toISOString(), duration: Date.now() - started };
      this._record(result);
      return result;
    } catch (error) {
      const result = { success: false, error: String(error.message || error), timestamp: new Date().toISOString(), duration: Date.now() - started };
      this._record(result);
      throw error;
    } finally {
      if (temporaryDirectory) { try { fs.rmSync(temporaryDirectory, { recursive: true, force: true }); } catch (_) {} }
      this.busy = false;
    }
  }

  async listRemoteBackups() {
    const token = await this._accessToken();
    const rootId = await this._rootFolder(token);
    const q = "'" + rootId + "' in parents and mimeType = '" + FOLDER_MIME + "' and trashed = false";
    const { body } = await this._driveJson('/files?q=' + encodeURIComponent(q) + '&pageSize=100&orderBy=createdTime desc&fields=files(id,name,createdTime,webViewLink)', token);
    return body.files || [];
  }

  async deleteRemoteBackup(folderId) {
    const id = String(folderId || '');
    if (!/^[A-Za-z0-9_-]{10,200}$/.test(id)) throw new Error('Référence de sauvegarde distante invalide.');
    const token = await this._accessToken();
    await this._driveJson('/files/' + encodeURIComponent(id), token, { method: 'DELETE' });
    this._record({ success: true, action: 'delete', folderId: id, timestamp: new Date().toISOString() });
    return { success: true };
  }

  async restoreRemoteBackup(folderId, backupManager) {
    const id = String(folderId || '');
    if (!/^[A-Za-z0-9_-]{10,200}$/.test(id)) throw new Error('Référence de sauvegarde distante invalide.');
    const token = await this._accessToken();
    const { body } = await this._driveJson('/files?q=' + encodeURIComponent("'" + id + "' in parents and trashed = false") + '&pageSize=100&fields=files(id,name,mimeType)', token);
    const files = body.files || [];
    if (!files.some(file => file.name === 'manifest.json.enc')) throw new Error('Cette sauvegarde Google Drive ne contient pas de manifeste chiffré valide.');
    const encryptionKey = this._backupKey(false);
    const staging = path.join(this.userDataPath, 'cloud-restore-' + Date.now());
    fs.mkdirSync(staging, { recursive: true });
    try {
      for (const file of files) {
        if (!/^[A-Za-z0-9._-]{1,180}\.enc$/.test(file.name)) throw new Error('Nom de fichier de sauvegarde distant invalide.');
        const encryptedPath = path.join(staging, file.name);
        const response = await fetch(DRIVE_API + '/files/' + encodeURIComponent(file.id) + '?alt=media', {
          headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(30 * 60 * 1000),
        });
        if (!response.ok || !response.body) throw new Error('Impossible de télécharger ' + file.name + ' depuis Google Drive.');
        const { Readable } = require('stream');
        await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(encryptedPath, { flags: 'wx' }));
        await this._decryptFile(encryptedPath, path.join(staging, file.name.slice(0, -4)), encryptionKey);
        fs.rmSync(encryptedPath, { force: true });
      }
      backupManager.grantRestorePath(staging);
      return await backupManager.restoreBackup(staging, { dropExisting: true });
    } catch (error) {
      throw error;
    } finally {
      try { fs.rmSync(staging, { recursive: true, force: true }); } catch (_) {}
    }
  }
}

module.exports = GoogleDriveBackup;
