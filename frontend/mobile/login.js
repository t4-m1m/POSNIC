(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const params = new URLSearchParams(location.hash.slice(1));
  const deviceId = localStorage.getItem('samarina_device') ||
    ((crypto.randomUUID && crypto.randomUUID()) || ('web-' + Date.now() + '-' + Math.random().toString(36).slice(2)));
  localStorage.setItem('samarina_device', deviceId);

  function cleanBase(value) {
    let base = String(value || '').trim();
    while (base.endsWith('/')) base = base.slice(0, -1);
    if (!base) base = location.origin;
    if (!(base.startsWith('https://') || base.startsWith('http://'))) throw new Error('Adresse serveur invalide.');
    const suffix = '/api/samarina/v1';
    if (!base.toLowerCase().endsWith(suffix)) {
      if (base.toLowerCase().endsWith('/api')) base = base.slice(0, -4);
      base += suffix;
    }
    return base;
  }

  const presetServer = params.get('server') || localStorage.getItem('samarina_server') || '';
  $('server').value = presetServer.toLowerCase().endsWith('/api/samarina/v1')
    ? presetServer.slice(0, -'/api/samarina/v1'.length) : presetServer;
  $('identifier').value = params.get('identifier') || '';

  $('login-form').addEventListener('submit', async event => {
    event.preventDefault();
    const button = $('login-submit'), error = $('connect-error');
    error.textContent = '';
    button.disabled = true;
    button.textContent = 'Connexion…';
    try {
      const base = cleanBase($('server').value || location.origin);
      const response = await fetch(base + '/login', {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          identifier: $('identifier').value.trim(),
          password: $('password').value,
          deviceId
        })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok || !data.profile) {
        throw new Error(data.error?.message || data.message || 'Connexion refusée. Vérifiez vos identifiants.');
      }
      localStorage.setItem('samarina_server', base);
      localStorage.setItem('samarina_authenticated', '1');
      localStorage.removeItem('samarina_token');
      localStorage.setItem('samarina_profile', JSON.stringify(data.profile));
      const serverOrigin = base.slice(0, -'/api/samarina/v1'.length);
      location.replace(serverOrigin + '/mobile/');
    } catch (err) {
      error.textContent = err.message || 'Connexion impossible. Vérifiez le réseau du magasin.';
      button.disabled = false;
      button.textContent = 'Se connecter';
    }
  });
})();
