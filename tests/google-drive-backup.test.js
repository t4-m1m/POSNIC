'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const GoogleDriveBackup = require('../src/google-drive-backup');

function fixture(t) {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'samarina-drive-backup-'));
  t.after(() => fs.rmSync(userDataPath, { recursive: true, force: true }));
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from('encrypted:' + value, 'utf8'),
    decryptString: value => {
      const text = Buffer.from(value).toString('utf8');
      if (!text.startsWith('encrypted:')) throw new Error('bad encrypted value');
      return text.slice('encrypted:'.length);
    },
  };
  return { userDataPath, manager: new GoogleDriveBackup({ userDataPath, safeStorage, shell: { openExternal: async () => {} } }) };
}

test('Google OAuth credentials are validated and client secret is encrypted at rest', t => {
  const { userDataPath, manager } = fixture(t);
  assert.throws(() => manager.configure({ clientId: 'wrong', clientSecret: 'secret' }), /Client ID/);
  assert.throws(() => manager.configure({ clientId: '123.apps.googleusercontent.com', clientSecret: '' }), /Client Secret/);
  manager.configure({ clientId: '123.apps.googleusercontent.com', clientSecret: 'top-secret-value' });
  const saved = fs.readFileSync(path.join(userDataPath, 'google-drive-backup.json'), 'utf8');
  assert.ok(saved.includes('123.apps.googleusercontent.com'));
  assert.ok(!saved.includes('top-secret-value'));
  assert.equal(manager.status().then ? true : false, true);
});

test('recovery key is generated, encrypted on disk and can be imported on another PC', t => {
  const first = fixture(t);
  const generated = first.manager.getRecoveryKey();
  assert.equal(generated.success, true);
  assert.equal(Buffer.from(generated.recoveryKey, 'base64').length, 32);
  const stored = fs.readFileSync(path.join(first.userDataPath, 'google-drive-recovery-key.enc'), 'utf8');
  assert.ok(!stored.includes(generated.recoveryKey));

  const second = fixture(t);
  assert.throws(() => second.manager.setAutoUpload(true), /Clé de récupération absente/);
  assert.equal(second.manager.importRecoveryKey(generated.recoveryKey).success, true);
  assert.equal(second.manager.setAutoUpload(true).autoUpload, true);
  assert.equal(second.manager.isAutoUploadEnabled(), true);
  assert.throws(() => second.manager.importRecoveryKey('not-a-key'), /Clé de récupération invalide/);
});

test('disconnect revokes local Google token and disables automatic cloud upload', t => {
  const { userDataPath, manager } = fixture(t);
  manager.configure({ clientId: '123.apps.googleusercontent.com', clientSecret: 'secret' });
  manager.getRecoveryKey();
  manager.setAutoUpload(true);
  fs.writeFileSync(path.join(userDataPath, 'google-drive-token.enc'), 'encrypted-token');
  assert.equal(manager.disconnect().connected, false);
  assert.equal(fs.existsSync(path.join(userDataPath, 'google-drive-token.enc')), false);
  assert.equal(manager.isAutoUploadEnabled(), false);
});
