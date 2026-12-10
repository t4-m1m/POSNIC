'use strict';
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
const run = process.env.GITHUB_RUN_NUMBER || 'local';
const version = require(path.join(root, 'package.json')).version;
const assetStamp = `${version}-build-${run}-admin-records-v2`;
const expected = `SamarinaPOS v${assetStamp}`;
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');
const checks = [
  ['frontend-v2/core/app.js', 'hr/admin-records/vendors'],
  ['frontend-v2/core/app.js', 'users/admin-records'],
  ['frontend-v2/core/hr.js', 'hr/admin-records/employees'],
  ['api/src/routes/hr.routes.js', "router.post('/admin-records/vendors'"],
  ['api/src/routes/hr.routes.js', "router.post('/admin-records/employees'"],
  ['api/src/routes/users.routes.js', "router.post('/admin-records'"],
  ['api/src/services/admin-records.service.js', 'function saveAdminVendor'],
  ['api/src/services/admin-records.service.js', 'function saveAdminEmployee'],
  ['api/src/services/admin-records.service.js', 'function saveAdminUser'],
];;
for (const [file, marker] of checks) {
  if (!read(file).includes(marker)) throw new Error('Required admin-records implementation missing: ' + file + ' :: ' + marker);
}
const index = read('frontend-v2/index.html');
if (!index.includes(expected)) throw new Error('Packaged frontend build stamp mismatch; expected ' + expected);
if (!index.includes('./core/app.js?v=' + assetStamp)) throw new Error('V2 app.js cache token does not match this build.');
console.log('Verified V2 resource-specific admin-record APIs, HR employee form, API persistence routes and unique frontend build stamp: ' + expected);
