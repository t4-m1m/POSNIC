'use strict';

const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function safeSegment(value, label) {
  const text = String(value == null ? '' : value);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(text)) throw new Error(label + ' is not a valid identifier');
  return text;
}

function normalizePhoneNumber(value, defaultCountryCode = '213') {
  let digits = String(value || '').trim().replace(/[^\d+]/g, '');
  if (digits.startsWith('00')) digits = '+' + digits.slice(2);
  digits = digits.replace(/\D/g, '');
  if (!digits) throw new Error('Customer phone number is missing.');
  if (digits.startsWith(defaultCountryCode + '0')) {
    digits = defaultCountryCode + digits.slice(defaultCountryCode.length + 1);
  } else if (String(value || '').trim().startsWith('+')) {
    // Explicit international number.
  } else if (digits.startsWith('0')) {
    digits = defaultCountryCode + digits.slice(1);
  } else if (digits.length === 9 && /^[5-7]/.test(digits)) {
    digits = defaultCountryCode + digits;
  }
  if (digits.length < 8 || digits.length > 15) throw new Error('Customer phone number is invalid.');
  return digits;
}

class WhatsAppService extends EventEmitter {
  constructor() {
    super();
    this.clients = new Map();
    this.qrCodes = new Map();
    this.connectionStatus = new Map();
    this.phoneNumbers = new Map();
    this.connectionErrors = new Map();
    this.connecting = new Map();
    this.reconnectTimers = new Map();
    this.reconnectAttempts = new Map();
    this.queues = new Map();
    this.lastSentAt = new Map();
    const legacyUserDataPath = process.env.APPDATA
      ? path.join(process.env.APPDATA, 'POSNIC')
      : path.join(require('os').homedir(), '.posnic');
    const userDataPath = process.env.POSNIC_USER_DATA_PATH ||
      process.env.POSNIC_USER_DATA || legacyUserDataPath;
    this.sessionRoot = path.join(userDataPath, 'whatsapp-auth');

    // Older builds used APPDATA/POSNIC even when Electron had a custom
    // userData directory. Merge missing session entries; never move, overwrite,
    // or delete existing credentials.
    const legacySessionRoot = path.join(legacyUserDataPath, 'whatsapp-auth');
    const sameSessionRoot = path.resolve(legacySessionRoot).toLowerCase() ===
      path.resolve(this.sessionRoot).toLowerCase();
    if (!sameSessionRoot && fs.existsSync(legacySessionRoot)) {
      try {
        fs.mkdirSync(this.sessionRoot, { recursive: true });
        for (const entry of fs.readdirSync(legacySessionRoot, { withFileTypes: true })) {
          const source = path.join(legacySessionRoot, entry.name);
          const target = path.join(this.sessionRoot, entry.name);
          if (!fs.existsSync(target)) {
            fs.cpSync(source, target, { recursive: true, errorOnExist: false, force: false });
          }
        }
      } catch (error) {
        console.warn('[WhatsApp] Could not copy the legacy session into userData:', error.message);
      }
    }
    fs.mkdirSync(this.sessionRoot, { recursive: true });
  }

  _key(deviceId, branchId) {
    return safeSegment(branchId, 'Branch ID') + '_' + safeSegment(deviceId, 'Device ID');
  }

  _authDir(deviceId, branchId) {
    return path.join(this.sessionRoot, this._key(deviceId, branchId));
  }

  _loadBaileys() {
    try {
      return require('@whiskeysockets/baileys');
    } catch (error) {
      const wrapped = new Error('WhatsApp WebSocket dependency is not installed. Reinstall POSNIC or update its API dependencies.');
      wrapped.cause = error;
      throw wrapped;
    }
  }

  _scheduleReconnect(deviceId, branchId, preferredDelay) {
    const key = this._key(deviceId, branchId);
    if (['closing', 'logged_out'].includes(this.getConnectionStatus(deviceId, branchId))) return;
    const existing = this.reconnectTimers.get(key);
    if (existing) clearTimeout(existing);
    const attempt = Math.min(8, (this.reconnectAttempts.get(key) || 0) + 1);
    this.reconnectAttempts.set(key, attempt);
    const delay = Number.isFinite(preferredDelay) ? preferredDelay : Math.min(60000, 3000 * (2 ** (attempt - 1)));
    this.connectionStatus.set(key, 'reconnecting');
    const timer = setTimeout(async () => {
      this.reconnectTimers.delete(key);
      if (['closing', 'logged_out'].includes(this.getConnectionStatus(deviceId, branchId))) return;
      try {
        const result = await this.initializeClient(deviceId, branchId);
        if (!result?.status && this.hasSavedSession(deviceId, branchId)) this._scheduleReconnect(deviceId, branchId);
      } catch (error) {
        console.warn('[WhatsApp] Reconnect attempt failed:', error.message);
        if (this.hasSavedSession(deviceId, branchId)) this._scheduleReconnect(deviceId, branchId);
      }
    }, delay);
    if (timer.unref) timer.unref();
    this.reconnectTimers.set(key, timer);
  }

  async initializeClient(deviceId, branchId) {
    const key = this._key(deviceId, branchId);
    if (this.connecting.has(key)) return this.connecting.get(key);
    if (this.clients.has(key) && this.getConnectionStatus(deviceId, branchId) === 'connected') {
      return { status: true, connected: true, message: 'WhatsApp is already connected.' };
    }
    const retryWithLatestVersion = Number(this.connectionErrors.get(key)?.code) === 405;
    const promise = (async () => {
      if (this.clients.has(key)) await this._destroySocket(key, false);
      // Keep all existing auth material. Only explicit logout or a server-reported
      // logged-out state may remove a linked-device session. A WhatsApp Web 405
      // means its handshake rejected the pinned version; retry with Baileys' latest.
      return this._connect(deviceId, branchId, null, retryWithLatestVersion);
    })().finally(() => this.connecting.delete(key));
    this.connecting.set(key, promise);
    return promise;
  }

  async connectWithPairingCode(deviceId, branchId, phoneNumber) {
    const key = this._key(deviceId, branchId);
    const phone = normalizePhoneNumber(phoneNumber);
    if (this.connecting.has(key)) return this.connecting.get(key);
    if (this.clients.has(key) && this.getConnectionStatus(deviceId, branchId) === 'connected') {
      return { status: true, connected: true, message: 'WhatsApp is already connected.' };
    }

    const authDir = this._authDir(deviceId, branchId);
    let registered = false;
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(authDir, 'creds.json'), 'utf8'));
      registered = saved.registered === true;
    } catch (_) {}

    const retryWithLatestVersion = Number(this.connectionErrors.get(key)?.code) === 405;
    const promise = (async () => {
      if (this.clients.has(key)) await this._destroySocket(key, false);
      // Reuse the existing auth directory; pairing attempts must not erase
      // credentials as a side effect of a transient or incomplete connection.
      // Apply the same 405 recovery to phone-number pairing as to QR reconnect.
      return this._connect(deviceId, branchId, registered ? null : phone, retryWithLatestVersion);
    })().finally(() => this.connecting.delete(key));
    this.connecting.set(key, promise);
    return promise;
  }

  async _connect(deviceId, branchId, pairingPhone, retryWithLatestVersion = false) {
    const key = this._key(deviceId, branchId);
    let socket;
    let pairingTimer;
    let pairingCodeReady;
    try {
      const baileys = this._loadBaileys();
      const makeWASocket = baileys.default || baileys.makeWASocket;
      const { state, saveCreds } = await baileys.useMultiFileAuthState(this._authDir(deviceId, branchId));

      // Keep the known-compatible package version for normal launches. Only
      // when WhatsApp explicitly rejects the handshake with HTTP 405 do we
      // resolve a fresh supported Web version and retry without touching auth.
      let webVersion = null;
      if (retryWithLatestVersion && typeof baileys.fetchLatestBaileysVersion === 'function') {
        try {
          const latest = await baileys.fetchLatestBaileysVersion();
          if (Array.isArray(latest?.version)) webVersion = latest.version;
        } catch (error) {
          console.warn('[WhatsApp] Could not fetch the current Web version after 405; using the package-pinned version:', error.message);
        }
      }
      socket = makeWASocket({
        ...(webVersion ? { version: webVersion } : {}),
        auth: state,
        printQRInTerminal: false,
        // WhatsApp rejects some pairing-code requests when the client
        // advertises a Windows/POSNIC browser identity. Use a valid desktop
        // browser identity for both linking methods.
        browser: (baileys.Browsers && baileys.Browsers.macOS && baileys.Browsers.macOS('Chrome')) || ['Mac OS', 'Chrome', '10.15.7'],
        markOnlineOnConnect: false,
        syncFullHistory: false,
        generateHighQualityLinkPreview: false,
        getMessage: async () => undefined,
        logger: require('pino')({ level: 'silent' }),
      });

      this.clients.set(key, socket);
      this.connectionStatus.set(key, pairingPhone ? 'pairing_requested' : 'connecting');
      this.connectionErrors.delete(key);
      this.qrCodes.delete(key);

      let pairingRequested = false;
      let resolvePairingCode;
      let rejectPairingCode;
      if (pairingPhone && !state.creds.registered) {
        pairingCodeReady = new Promise((resolve, reject) => {
          resolvePairingCode = resolve;
          rejectPairingCode = reject;
        });
        // The socket must emit its first QR/connection.update before the
        // pairing-code IQ is sent. A fixed sleep is not a readiness signal.
        pairingTimer = setTimeout(() => {
          rejectPairingCode(new Error('WhatsApp did not become ready for pairing. Check the internet connection and try again.'));
        }, 30000);
      }

      // Serialize credential writes. A successful pairing is followed by a
      // restart-required close; reconnect only after the pair-success creds
      // have been durably written to disk.
      let credsSavePromise = Promise.resolve();
      socket.ev.on('creds.update', (update) => {
        credsSavePromise = credsSavePromise
          .then(() => saveCreds(update))
          .catch((error) => console.warn('[WhatsApp] Could not persist credentials:', error.message));
      });
      socket.ev.on('connection.update', (update) => {
        if (update.qr) {
          this.qrCodes.set(key, update.qr);
          this.connectionStatus.set(key, 'qr_ready');
          this.emit('qr', { deviceId, branchId, clientKey: key, qrCode: update.qr });

          if (pairingCodeReady && !pairingRequested) {
            pairingRequested = true;
            Promise.resolve(socket.requestPairingCode(pairingPhone)).then((code) => {
              clearTimeout(pairingTimer);
              this.connectionStatus.set(key, 'pairing_code_ready');
              resolvePairingCode(code);
            }).catch((error) => rejectPairingCode(error));
          }
        }

        if (update.connection === 'open') {
          const userId = socket.user && socket.user.id ? socket.user.id : '';
          const number = userId.split(':')[0].split('@')[0];
          this.phoneNumbers.set(key, number || '');
          this.connectionStatus.set(key, 'connected');
          this.reconnectAttempts.delete(key);
          const pendingReconnect = this.reconnectTimers.get(key);
          if (pendingReconnect) clearTimeout(pendingReconnect);
          this.reconnectTimers.delete(key);
          this.qrCodes.delete(key);
          this.connectionErrors.delete(key);
          this.emit('ready', { deviceId, branchId, clientKey: key, phoneNumber: number });
        }

        if (update.connection === 'close') {
          const disconnectError = update.lastDisconnect && update.lastDisconnect.error;
          const statusCode = disconnectError && disconnectError.output && disconnectError.output.statusCode;
          const loggedOut = statusCode === baileys.DisconnectReason.loggedOut;
          const intentional = this.getConnectionStatus(deviceId, branchId) === 'closing';
          if (this.clients.has(key) && this.clients.get(key) !== socket) return;
          const reason = disconnectError && disconnectError.message ? disconnectError.message : 'WhatsApp connection closed';
          this.connectionErrors.set(key, { code: statusCode || null, message: reason });
          this.qrCodes.delete(key);
          if (this.clients.get(key) === socket) this.clients.delete(key);

          if (pairingCodeReady && !pairingRequested) {
            rejectPairingCode(new Error(reason + (statusCode ? ' (code ' + statusCode + ')' : '')));
          }

          const hasCredentials = fs.existsSync(path.join(this._authDir(deviceId, branchId), 'creds.json'));
          if (!intentional && !loggedOut && hasCredentials) {
            const restartRequired = statusCode === (baileys.DisconnectReason.restartRequired || 515);
            Promise.resolve(credsSavePromise).finally(() => this._scheduleReconnect(deviceId, branchId, (statusCode === 405 || restartRequired) ? 1000 : undefined));
          } else {
            if (loggedOut) {
              try { fs.rmSync(this._authDir(deviceId, branchId), { recursive: true, force: true }); }
              catch (error) { console.warn('[WhatsApp] Could not remove logged-out auth directory:', error.message); }
            }
            this.connectionStatus.set(key, loggedOut ? 'logged_out' : 'disconnected');
            if (loggedOut) this.reconnectAttempts.delete(key);
          }
          this.emit('disconnected', { deviceId, branchId, clientKey: key, reason: statusCode });
        }
      });

      if (pairingCodeReady) {
        const code = await pairingCodeReady;
        return { status: true, connected: false, pairingCode: code, message: 'Enter this code in WhatsApp → Linked devices → Link with phone number instead.' };
      }
      return { status: true, connected: false, message: 'WhatsApp connection is starting.' };
    } catch (error) {
      if (pairingTimer) clearTimeout(pairingTimer);
      this.connectionStatus.set(key, 'error');
      this.connectionErrors.set(key, { code: error.output && error.output.statusCode || null, message: error.message });
      console.error('[WhatsApp] Connection initialization failed:', error.message);
      if (socket) {
        this.connectionStatus.set(key, 'closing');
        try { socket.end(new Error('POSNIC pairing initialization failed')); } catch (_) {}
        if (this.clients.get(key) === socket) this.clients.delete(key);
      }
      // Keep authentication material and retry transient startup failures for linked accounts.
      if (this.hasSavedSession(deviceId, branchId)) this._scheduleReconnect(deviceId, branchId);
      return { status: false, connected: false, message: error.message };
    }
  }

  getConnectionError(deviceId, branchId) {
    return this.connectionErrors.get(this._key(deviceId, branchId)) || null;
  }

  hasSavedSession(deviceId, branchId) {
    try {
      const creds = path.join(this._authDir(deviceId, branchId), 'creds.json');
      if (!fs.existsSync(creds) || !fs.statSync(creds).isFile()) return false;
      const saved = JSON.parse(fs.readFileSync(creds, 'utf8'));
      return saved.registered === true;
    } catch (_) { return false; }
  }

  getQRCode(deviceId, branchId) {
    return this.qrCodes.get(this._key(deviceId, branchId)) || null;
  }

  getConnectionStatus(deviceId, branchId) {
    return this.connectionStatus.get(this._key(deviceId, branchId)) || 'not_initialized';
  }

  getConnectedPhone(deviceId, branchId) {
    return this.phoneNumbers.get(this._key(deviceId, branchId)) || '';
  }

  async _destroySocket(key, logout) {
    const socket = this.clients.get(key);
    this.connectionStatus.set(key, 'closing');
    this.clients.delete(key);
    this.qrCodes.delete(key);
    const timer = this.reconnectTimers.get(key);
    if (timer) clearTimeout(timer);
    this.reconnectTimers.delete(key);
    if (socket) {
      try {
        if (logout && socket.logout) await socket.logout();
        else if (socket.end) socket.end(new Error('POSNIC WhatsApp socket closed'));
      } catch (_) {}
    }
  }

  async logout(deviceId, branchId) {
    const key = this._key(deviceId, branchId);
    await this._destroySocket(key, true);
    this.phoneNumbers.delete(key);
    this.reconnectAttempts.delete(key);
    this.connectionStatus.set(key, 'disconnected');
    try {
      fs.rmSync(this._authDir(deviceId, branchId), { recursive: true, force: true });
    } catch (error) {
      console.warn('[WhatsApp] Could not remove auth directory:', error.message);
      return { status: false, message: 'Could not remove the saved WhatsApp session.' };
    }
    return { status: true, message: 'WhatsApp disconnected. The saved linked-device session was removed.' };
  }

  async sendDocument(deviceId, branchId, phoneNumber, documentBuffer, fileName, caption = '') {
    if (require('../config/demo-mode').isDemoMode()) {
      return { status: false, message: require('../config/demo-mode').DEMO_BLOCKED_MESSAGE };
    }
    const buffer = Buffer.isBuffer(documentBuffer) ? documentBuffer : Buffer.from(documentBuffer || []);
    if (!buffer.length || buffer.length > 12 * 1024 * 1024) return { status: false, message: 'PDF invalide ou supérieur à 12 Mo.' };
    if (buffer.subarray(0, 5).toString('ascii') !== '%PDF-') return { status: false, message: 'Le document transmis n’est pas un PDF valide.' };
    const key = this._key(deviceId, branchId);
    let socket = this.clients.get(key);
    if (!socket || this.getConnectionStatus(deviceId, branchId) !== 'connected') {
      const status = this.getConnectionStatus(deviceId, branchId);
      if (this.hasSavedSession(deviceId, branchId) && ['not_initialized', 'disconnected', 'error'].includes(status)) {
        const restored = await this.initializeClient(deviceId, branchId);
        if (!restored.status) return { status: false, message: restored.message || 'Reconnexion WhatsApp impossible.' };
      }
      const deadline = Date.now() + 25000;
      while (Date.now() < deadline && this.getConnectionStatus(deviceId, branchId) !== 'connected') await wait(250);
      socket = this.clients.get(key);
      if (!socket || this.getConnectionStatus(deviceId, branchId) !== 'connected') return { status: false, message: 'WhatsApp n’est pas connecté. Vérifiez le statut de la session puis réessayez.' };
    }
    let phone;
    try { phone = normalizePhoneNumber(phoneNumber); }
    catch (error) { return { status: false, message: error.message }; }
    const jid = phone + '@s.whatsapp.net';
    const safeName = String(fileName || 'SamarinaPOS-Rapport-Cloture.pdf').replace(/[\\/:*?"<>|\x00-\x1f]/g, '-').slice(0, 120);
    const previous = this.queues.get(key) || Promise.resolve();
    const task = previous.catch(() => undefined).then(async () => {
      const active = this.clients.get(key);
      if (!active || this.getConnectionStatus(deviceId, branchId) !== 'connected') throw new Error('La connexion WhatsApp a été perdue avant l’envoi du PDF.');
      const lastSentAt = this.lastSentAt.get(key) || 0;
      if (lastSentAt) await wait(2000 + Math.floor(Math.random() * 2001));
      const sent = await active.sendMessage(jid, {
        document: buffer,
        mimetype: 'application/pdf',
        fileName: safeName,
        caption: String(caption || '').slice(0, 1000),
      });
      this.lastSentAt.set(key, Date.now());
      return { status: true, message: 'Rapport PDF envoyé avec succès.', messageId: sent && sent.key && sent.key.id };
    });
    this.queues.set(key, task);
    try { return await task; }
    catch (error) { return { status: false, message: error.message }; }
    finally { if (this.queues.get(key) === task) this.queues.delete(key); }
  }

  async sendMessage(deviceId, branchId, phoneNumber, message) {
    if (require('../config/demo-mode').isDemoMode()) {
      return { status: false, message: require('../config/demo-mode').DEMO_BLOCKED_MESSAGE };
    }
    const key = this._key(deviceId, branchId);
    let socket = this.clients.get(key);
    if (!socket || this.getConnectionStatus(deviceId, branchId) !== 'connected') {
      const status = this.getConnectionStatus(deviceId, branchId);
      if (this.hasSavedSession(deviceId, branchId) && ['not_initialized', 'disconnected', 'error'].includes(status)) {
        const restored = await this.initializeClient(deviceId, branchId);
        if (!restored.status) return { status: false, message: restored.message || 'WhatsApp reconnection failed.' };
      }
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline && this.getConnectionStatus(deviceId, branchId) !== 'connected') await wait(250);
      socket = this.clients.get(key);
      if (!socket || this.getConnectionStatus(deviceId, branchId) !== 'connected') return { status: false, message: 'WhatsApp is reconnecting. Wait for the connection to become ready, then retry sending.' };
    }
    let phone;
    try { phone = normalizePhoneNumber(phoneNumber); }
    catch (error) { return { status: false, message: error.message }; }
    const jid = phone + '@s.whatsapp.net';
    const previous = this.queues.get(key) || Promise.resolve();
    const task = previous.catch(() => undefined).then(async () => {
      const active = this.clients.get(key);
      if (!active || this.getConnectionStatus(deviceId, branchId) !== 'connected') {
        throw new Error('WhatsApp connection was lost before sending.');
      }
      const lastSentAt = this.lastSentAt.get(key) || 0;
      if (lastSentAt) await wait(2000 + Math.floor(Math.random() * 2001));
      const sent = await active.sendMessage(jid, { text: String(message || '') });
      this.lastSentAt.set(key, Date.now());
      return { status: true, message: 'Message sent successfully', messageId: sent && sent.key && sent.key.id };
    });
    this.queues.set(key, task);
    try { return await task; }
    catch (error) { return { status: false, message: error.message }; }
    finally { if (this.queues.get(key) === task) this.queues.delete(key); }
  }
}

WhatsAppService.normalizePhoneNumber = normalizePhoneNumber;
module.exports = new WhatsAppService();
