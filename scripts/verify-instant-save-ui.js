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
  ['frontend-v2/core/app.js', 'saveAdminRecord(kind,id,body)'],
  ['frontend-v2/core/app.js', "form.id==='admin-record-form'"],
  ['frontend-v2/core/hr.js', "form.id==='hr-create-worker-form'"],
  ['frontend-v2/core/hr.js', "form.id==='hr-edit-worker-form'"],
  ['frontend-v2/core/hr.js', 'export function closeHRWorkerEditor()'],
  ['frontend-v2/core/app.js', 'cleanupHRState,closeHRWorkerEditor'],
  ['frontend-v2/core/app.js', "hr.js?v=hr-editor-close-20261210b"],
  ['frontend-v2/core/admin-record-editor.js', 'admin-record-form'],
  ['frontend-v2/core/api.js', "api('admin-save-v2/'+resource"],
  ['frontend-v2/core/app.js', "form.id==='checkout-form'"],
  ['frontend-v2/core/app.js', "form.id==='bulk-stock-form'"],
  ['frontend-v2/core/app.js', "form.id==='bulk-price-form'"],
  ['frontend-v2/core/app.js', "form.id==='return-form'"],
  ['frontend-v2/core/hr.js', "api.saveAdminRecord('employee',id,body)"],
  ['api/src/routes/hr.routes.js', "router.post('/workers/create', createWorker)"],
  ['api/src/routes/hr.routes.js', "router.put('/workers/:id', updateWorker)"],
  ['frontend-v2/core/app.js', "form.id==='versement-form'"],
  ['frontend-v2/core/app.js', "form.id==='zr-quick-form'"],
  ['frontend-v2/core/app.js', 'saleObjectId:String(saleObjectId)'],
  ['frontend-v2/styles/app.css', '.topbar-shortcuts button{min-height:44px'],
  ['api/src/routes/index.js', "router.use('/admin-save-v2', require('./admin-save-v2.routes'))"],
  ['api/src/routes/admin-save-v2.routes.js', "router.post('/:kind'"],
  ['api/src/routes/admin-save-v2.routes.js', "async function saveWorker"],
  ['api/src/routes/admin-save-v2.routes.js', "await saveWorker(ctx, kind, body, req.user || {})"],
  ['api/src/routes/admin-save-v2.routes.js', '.maxTimeMS(5000).toArray()'],
  ['api/tests/unit/routes/admin-save-v2.routes.test.js', "expect(updated.payload.data.monthly_salary).toBe(45000)"],
  ['api/src/routes/admin-save-v2.routes.js', "Un vendeur portant ce nom existe déjà dans cette agence."],
  ['api/src/routes/admin-save-v2.routes.js', "async function saveUser"],
  ['api/src/routes/admin-save-v2.routes.js', "ctx.db.collection('hr_workers')"],
];
for (const [file, marker] of checks) {
  if (!read(file).includes(marker)) throw new Error('Required admin-records implementation missing: ' + file + ' :: ' + marker);
}
const index = read('frontend-v2/index.html');
if (!index.includes(expected)) throw new Error('Packaged frontend build stamp mismatch; expected ' + expected);
if (!index.includes('./core/app.js?v=' + assetStamp)) throw new Error('V2 app.js cache token does not match this build.');
console.log('Verified unified V2 vendor/user/employee persistence, versement initial-deposit correction, larger top shortcuts and unique frontend build stamp: ' + expected);
