'use strict';
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
const run = process.env.GITHUB_RUN_NUMBER || 'local';
const version = require(path.join(root, 'package.json')).version;
const assetStamp = `${version}-build-${run}-instant-admin-save`;
const expected = `SamarinaPOS v${assetStamp}`;
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');
const checks = [
  ['frontend-v2/core/app.js', 'hr/admin-records/instant-save'],
  ['frontend-v2/core/app.js', 'users/instant-save'],
  ['frontend-v2/core/hr.js', 'hr/admin-records/instant-save'],
  ['api/src/routes/hr.routes.js', "router.post('/admin-records/instant-save'"],
  ['api/src/routes/users.routes.js', "router.post('/instant-save'"],
  ['api/src/services/instant-admin-save.service.js', 'async function saveHrRecord'],
  ['api/src/services/instant-admin-save.service.js', 'async function saveUserRecord'],
];
for (const [file, marker] of checks) {
  if (!read(file).includes(marker)) throw new Error('Required instant-save implementation missing: ' + file + ' :: ' + marker);
}
const index = read('frontend-v2/index.html');
if (!index.includes(expected)) throw new Error('Packaged frontend build stamp mismatch; expected ' + expected);
if (!index.includes('./core/app.js?v=' + assetStamp)) throw new Error('V2 app.js cache token does not match this build.');
console.log('Verified V2 instant-save UI routes, HR employee form, API persistence routes and unique frontend build stamp: ' + expected);
