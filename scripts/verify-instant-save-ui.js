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
  ['frontend-v2/core/app.js', 'installAdminRecordCrudController(root'],
  ['frontend-v2/core/app.js', './admin-record-crud-controller.js?v=independent-submit-20261210c'],
  ['frontend-v2/core/app.js', './api.js?v=admin-record-crud-independent-20261210c'],
  ['frontend-v2/core/app.js', 'admin-record-editor-20261210c'],
  ['frontend-v2/core/admin-record-crud-controller.js', 'root.addEventListener(\'submit\''],
  ['frontend-v2/core/admin-record-crud-controller.js', 'event.stopImmediatePropagation()'],
  ['frontend-v2/core/admin-record-crud-controller.js', 'Promise.resolve().then(() => persist(kind, id, body))'],
  ['frontend-v2/core/admin-record-crud-controller.js', 'button?.dataset.saveTask'],
  ['frontend-v2/core/admin-record-crud-controller.js', 'après 15 secondes'],
  ['frontend-v2/core/hr.js', "adminRecordCrudEditorHtml('employee',selected)"],
  ['frontend-v2/core/hr.js', 'export function closeHRWorkerEditor()'],
  ['frontend-v2/core/app.js', 'cleanupHRState,closeHRWorkerEditor'],
  ['frontend-v2/core/app.js', "hr.js?v=hr-admin-record-crud-20261210a"],
  ['frontend-v2/core/admin-record-crud-editor.js', 'admin-record-crud-form'],
  ['frontend-v2/core/admin-record-crud-editor.js', 'const dateInput=value=>'],
  ['frontend-v2/core/app.js', './admin-record-crud-editor.js'],
  ['frontend-v2/core/api.js', "admin-record-crud/'+resource"],
  ['frontend-v2/core/api.js', "method:recordId?'PUT':'POST'"],
  ['frontend-v2/core/api.js', 'timeout:12000'],
  ['api/src/routes/index.js', "router.use('/admin-record-crud', adminRecordCrudRoutes)"],
  ['api/src/routes/admin-record-crud.routes.js', "router.post('/:kind'"],
  ['api/src/routes/admin-record-crud.routes.js', "router.put('/:kind/:id'"],
  ['api/src/routes/admin-record-crud.routes.js', 'persistAdminRecord(req, kind, id)'],
  ['api/src/services/admin-record-crud.service.js', 'async function writeWorker'],
  ['api/src/services/admin-record-crud.service.js', 'async function writeUser'],
  ['api/src/services/admin-record-crud.service.js', 'async function persistAdminRecord'],
  ['api/src/services/admin-record-crud.service.js', 'await users.updateOne(filter, { $set: fields }'],
  ['api/tests/unit/routes/admin-record-crud.routes.test.js', "creates %s with a server-confirmed ID"],
  ['api/tests/unit/services/admin-record-crud.service.test.js', 'creates then edits a vendor in place'],
  ['api/tests/unit/services/admin-record-crud.service.test.js', 'creates then edits an employee'],
  ['api/tests/unit/services/admin-record-crud.service.test.js', 'creates user with branch membership'],
  ['api/tests/unit/services/admin-record-crud.service.test.js', 'rebuilds permission grants when an existing user changes role'],
  ['frontend-v2/core/app.js', "form.id==='checkout-form'"],
  ['frontend-v2/core/app.js', "form.id==='bulk-stock-form'"],
  ['frontend-v2/core/app.js', "form.id==='bulk-price-form'"],
  ['frontend-v2/core/app.js', "form.id==='return-form'"],
  ['frontend-v2/core/app.js', "form.id==='versement-form'"],
  ['frontend-v2/core/app.js', "form.id==='zr-quick-form'"],
  ['frontend-v2/core/app.js', 'saleObjectId:String(saleObjectId)'],
  ['frontend-v2/styles/app.css', '.topbar-shortcuts button{min-height:44px'],
  ['api/src/controllers/versements.controller.js', 'exports.adjustInitial = async (req,res) => {'],
  ['api/src/controllers/versements.controller.js', "reason:String(req.body?.reason||'').trim().slice(0,300)"],
  ['api/src/routes/versements.routes.js', "router.post('/:id/adjust-initial', controller.adjustInitial)"],
  ['frontend-v2/core/app.js', "action==='versement-adjust-initial'"],
  ['frontend-v2/core/app.js', "form.id==='versement-initial-adjust-form'"],
  ['frontend-v2/core/app.js', 'data-adjust-remaining'],
  ['api/tests/unit/controllers/versements.controller.test.js', 'increases an under-recorded initial deposit'],
  ['api/tests/unit/controllers/versements.controller.test.js', 'decreases an over-recorded initial deposit'],
];
for (const [file, marker] of checks) {
  if (!read(file).includes(marker)) throw new Error('Required V2 implementation missing: ' + file + ' :: ' + marker);
}
const routeIndex = read('api/src/routes/index.js');
if (routeIndex.includes('admin-save-v2') || routeIndex.includes('admin-records.routes')) {
  throw new Error('Obsolete administrative save routes are still mounted.');
}
const hrRoutes = read('api/src/routes/hr.routes.js');
if (hrRoutes.includes("router.post('/workers/create'") || hrRoutes.includes("router.post('/vendors/save'") ||
    hrRoutes.includes("router.put('/workers/:id'") || hrRoutes.includes("router.put('/vendors/:id'")) {
  throw new Error('Legacy HR create/edit persistence endpoints are still active.');
}
const app = read('frontend-v2/core/app.js');
if (app.includes("form.id==='admin-record-crud-form'")) {
  throw new Error('Administrative CRUD is still handled by the legacy global submit dispatcher.');
}
if (app.includes("form.id==='vendor-form'") || app.includes("form.id==='admin-user-form'")) {
  throw new Error('Obsolete vendor/user form submit handlers are still active.');
}
if (fs.existsSync(path.join(root, 'frontend-v2/core/admin-record-editor.js'))) throw new Error('Superseded admin editor is still packaged.');
const index = read('frontend-v2/index.html');
if (!index.includes(expected)) throw new Error('Packaged frontend build stamp mismatch; expected ' + expected);
if (!index.includes('./core/app.js?v=' + assetStamp)) throw new Error('V2 app.js cache token does not match this build.');
console.log('Verified dedicated V2 vendor/employee/user submit controller, legacy write-path removal, versement correction, and unique frontend build stamp: ' + expected);
