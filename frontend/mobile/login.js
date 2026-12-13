(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const params = new URLSearchParams(location.hash.slice(1));
  const deviceId = localStorage.getItem('samarina_device') ||
    ((window.crypto && crypto.randomUUID) ? crypto.randomUUID() :
      ('web-' + Date.now() + '-' + Math.random().toString(36).slice(2)));
  localStorage.setItem('samarina_device', deviceId);
  let cameraControls = null, pairingInProgress = false;

  function cleanBase(value) {
    let base = String(value || '').trim();
    while (base.endsWith('/')) base = base.slice(0, -1);
    if (!base) base = location.origin;
    if (!(base.startsWith('https://') || base.startsWith('http://'))) {
      throw new Error('Adresse du serveur invalide. Exemple : http://192.168.1.10:5555');
    }
    const suffix = '/api/samarina/v1';
    if (!base.toLowerCase().endsWith(suffix)) {
      if (base.toLowerCase().endsWith('/api')) base = base.slice(0, -4);
      base += suffix;
    }
    return base;
  }

  function currentBase() {
    return cleanBase($('server').value || params.get('server') ||
      localStorage.getItem('samarina_server') || location.origin);
  }

  function showError(message) {
    $('connect-error').textContent = message || 'Connexion impossible. Réessayez.';
  }

  function setBusy(button, busy, label) {
    button.disabled = busy;
    if (busy) {
      button.dataset.oldLabel = button.textContent;
      button.textContent = label || 'Connexion…';
    } else {
      button.textContent = button.dataset.oldLabel || label || 'Réessayer';
      delete button.dataset.oldLabel;
    }
  }

  function switchMode(mode) {
    const account = mode === 'account';
    $('account-panel').hidden = !account;
    $('qr-panel').hidden = account;
    $('account-tab').classList.toggle('active', account);
    $('qr-tab').classList.toggle('active', !account);
    $('account-tab').setAttribute('aria-selected', String(account));
    $('qr-tab').setAttribute('aria-selected', String(!account));
    showError('');
    if (!account) $('pair-code').focus();
  }

  function enterCompanion(base, data, paired) {
    localStorage.setItem('samarina_server', base);
    localStorage.setItem('samarina_authenticated', '1');
    if (data.token) localStorage.setItem('samarina_token', data.token);
    else localStorage.removeItem('samarina_token');
    localStorage.setItem('samarina_profile', JSON.stringify(data.profile || {}));
    const origin = base.slice(0, -'/api/samarina/v1'.length);
    location.replace(origin + '/mobile/');
  }

  async function postAuth(path, payload) {
    const base = currentBase();
    const response = await fetch(base + path, {
      method: 'POST', credentials: 'include', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok || !data.profile) {
      const error = data.error || {};
      const messages = {
        INVALID_CREDENTIALS: 'Identifiant ou mot de passe incorrect. Utilisez le même nom d’utilisateur ou e-mail et mot de passe que sur la caisse.',
        ACCOUNT_INACTIVE: 'Ce compte est désactivé dans SamarinaPOS.',
        NO_BRANCH_ACCESS: 'Ce compte ne possède aucun accès à un magasin. Vérifiez ses affectations dans SamarinaPOS.',
        BRANCH_NOT_FOUND: 'Le magasin affecté à ce compte est introuvable. Vérifiez les accès magasin.',
        PAIRING_EXPIRED: 'Le QR code a expiré ou a déjà été utilisé. Générez un nouveau QR sur le PC.',
        PAIRING_ACCESS_REVOKED: 'L’accès du compte ou du magasin a été retiré. Reconnectez-vous depuis la caisse.'
      };
      throw new Error(messages[error.code] || error.message || data.message ||
        ('Connexion refusée (HTTP ' + response.status + ').'));
    }
    return { base, data };
  }

  async function signInWithPassword(event) {
    event.preventDefault();
    showError('');
    const button = $('login-submit');
    setBusy(button, true, 'Vérification…');
    try {
      const result = await postAuth('/login', {
        identifier: $('identifier').value.trim(),
        password: $('password').value,
        deviceId
      });
      enterCompanion(result.base, result.data, false);
    } catch (error) {
      showError(error.message || 'Connexion impossible. Vérifiez le réseau du magasin.');
      setBusy(button, false);
    }
  }

  async function pairWithCode(rawCode) {
    if (pairingInProgress) return;
    const code = String(rawCode || '').split('')
      .filter(character => character !== '-' && character.trim() !== '')
      .join('').toUpperCase();
    if (!/^[A-F0-9]{12}$/.test(code)) {
      showError('Le code doit contenir 12 caractères hexadécimaux. Scannez le QR affiché sur le PC ou recopiez le code.');
      return;
    }
    pairingInProgress = true;
    showError('');
    const button = $('pair-submit');
    setBusy(button, true, 'Jumelage sécurisé…');
    try {
      const result = await postAuth('/pair', { code, deviceId });
      stopCamera();
      enterCompanion(result.base, result.data, true);
    } catch (error) {
      showError(error.message || 'Le jumelage a échoué. Générez un nouveau QR sur le PC.');
    } finally {
      pairingInProgress = false;
      setBusy(button, false);
    }
  }

  function acceptQrPayload(value) {
    const text = String(value || '').trim();
    if (!text) return;
    try {
      const url = new URL(text);
      const qrParams = new URLSearchParams(url.hash.slice(1));
      const code = qrParams.get('code') || url.searchParams.get('code');
      const server = qrParams.get('server') || url.searchParams.get('server');
      if (server) {
        $('server').value = server.toLowerCase().endsWith('/api/samarina/v1')
          ? server.slice(0, -'/api/samarina/v1'.length) : server;
      }
      if (code) {
        switchMode('qr');
        $('pair-code').value = code;
        void pairWithCode(code);
        return;
      }
    } catch (_) {}
    $('pair-code').value = text.split('')
      .filter(character => 'abcdefABCDEF0123456789-'.includes(character))
      .slice(0, 14).join('');
    void pairWithCode($('pair-code').value);
  }

  async function startCamera() {
    showError('');
    if (!window.isSecureContext && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
      showError('Le navigateur exige HTTPS pour ouvrir la caméra. Sur iPhone, scannez le QR avec l’app Appareil photo : le lien ouvre directement le jumelage.');
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showError('Caméra indisponible. Utilisez l’appareil photo du téléphone ou saisissez le code affiché sur le PC.');
      return;
    }
    if (!window.ZXingBrowser || !window.ZXingBrowser.BrowserQRCodeReader) {
      showError('Lecteur QR indisponible. Connectez le téléphone à Internet une première fois ou utilisez le code manuel.');
      return;
    }
    try {
      $('camera-wrap').hidden = false;
      $('camera-start').hidden = true;
      const reader = new window.ZXingBrowser.BrowserQRCodeReader();
      cameraControls = await reader.decodeFromVideoDevice(undefined, $('qr-video'), result => {
        if (result && !pairingInProgress) acceptQrPayload(result.getText());
      });
    } catch (_) {
      stopCamera();
      showError('Impossible d’ouvrir la caméra. Autorisez son accès ou utilisez le code manuel.');
    }
  }

  function stopCamera() {
    try { if (cameraControls && cameraControls.stop) cameraControls.stop(); } catch (_) {}
    cameraControls = null;
    try {
      const video = $('qr-video');
      if (video && video.srcObject) video.srcObject.getTracks().forEach(track => track.stop());
      if (video) video.srcObject = null;
    } catch (_) {}
    $('camera-wrap').hidden = true;
    $('camera-start').hidden = false;
  }

  const presetServer = params.get('server') || localStorage.getItem('samarina_server') || '';
  $('server').value = presetServer.toLowerCase().endsWith('/api/samarina/v1')
    ? presetServer.slice(0, -'/api/samarina/v1'.length) : presetServer;
  $('identifier').value = params.get('identifier') || '';

  $('account-tab').addEventListener('click', () => switchMode('account'));
  $('qr-tab').addEventListener('click', () => switchMode('qr'));
  $('login-form').addEventListener('submit', signInWithPassword);
  $('pair-form').addEventListener('submit', event => {
    event.preventDefault();
    void pairWithCode($('pair-code').value);
  });
  $('camera-start').addEventListener('click', startCamera);
  $('camera-stop').addEventListener('click', stopCamera);
  window.addEventListener('pagehide', stopCamera);

  if ('serviceWorker' in navigator) {\n    navigator.serviceWorker.register('/mobile/sw.js', { scope: '/mobile/' }).catch(() => {});\n  }\n\n  // The desktop QR contains the server URL and a one-use code. Exchange it
  // immediately when the phone camera opens that URL: no second tap is needed.
  const directCode = params.get('code');
  if (directCode) {
    switchMode('qr');
    $('pair-code').value = directCode;
    void pairWithCode(directCode);
  }
})();