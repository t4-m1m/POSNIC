const express = require('express');
const { ObjectId } = require('mongodb');
const { protect } = require('../middleware/auth');
const BaseModel = require('../models/base.model');

const router = express.Router();
router.use(protect);

async function context(req) {
  const user = req.user || {};
  // Legacy POSNIC accounts can have usertype="staff" as a default while
  // the actual authorization role is stored in role="admin". Evaluate every
  // known role field instead of letting a truthy default mask the admin role.
  const roleValues = [
    user.usertype,
    user.role && typeof user.role === 'object'
      ? (user.role.name || user.role.role || user.role.usertype || user.role.key)
      : user.role,
    user.role_name, user.user_type, user.type, user.userType,
  ].filter(value => value !== undefined && value !== null && value !== '');
  const roles = roleValues.map(value => String(value).trim().toLowerCase().replace(/[\s-]+/g, '_'));
  const adminRoles = ['admin', 'admin_user', 'administrator', 'owner', 'manager', 'supervisor', 'super_admin', 'superadmin', 'super_administrator'];
  const permissionRows = [...(Array.isArray(user.permissions) ? user.permissions : []), ...(Array.isArray(user.permission) ? user.permission : [])];
  const permissionModules = new Set(permissionRows.filter(value => value && typeof value === 'object').map(value => String(value.module || value.resource || value.section || '').toLowerCase()));
  const fullPermissionSet = ['sales','items','purchases','customers','reports','hr','users','settings'].every(key => permissionModules.has(key));
  const accessModules = Object.entries(user.access || {}).filter(([key,value]) => key !== 'extensions' && value && typeof value === 'object' && !Array.isArray(value)).map(([,value]) => value);
  const fullAccess = user.access?.admin === true || user.access?.all === true || user.access?.full_access === true ||
    (accessModules.length >= 5 && accessModules.every(value => value.read === true && value.write === true && value.delete === true));
  const isAdmin = [user.is_admin,user.isAdmin,user.is_super_admin,user.isSuperAdmin,user.admin,user.super_admin].some(value => [true, 'true', 1, '1'].includes(value)) ||
    roles.some(role => adminRoles.includes(role)) ||
    permissionRows.some(value => ['*','all','admin','super_admin','superadmin','full_access'].includes(String(typeof value === 'object' ? (value.key || value.name || value.permission || '') : value).toLowerCase())) ||
    fullPermissionSet || fullAccess;
  const quickAdvanceRoute = req.path === '/quick-advance' || req.path === '/quick-advance/workers' || req.path === '/vendors';
  if (!isAdmin && !quickAdvanceRoute) {
    const error = new Error('Only administrators can access employee salary records.');
    error.status = 403;
    throw error;
  }
  const license = req.tenantContext?.licenseId || user.license || user.license_id || BaseModel.license;
  if (!license) {
    const error = new Error('Shop context is missing.');
    error.status = 400;
    throw error;
  }
  let branchRaw = req.session?.selectedBranchId || req.session?.branch_id || req.tenantContext?.branchId || user.branch_id || user.default_branch_id || user.branch?._id || user.branch_access?.[0]?.branch_id || BaseModel.currentBranch;
  if (!branchRaw || !ObjectId.isValid(String(branchRaw))) {
    // Some legacy desktop sessions omit selectedBranchId despite having one
    // unambiguous shop branch. Resolve it so HR create/list work consistently.
    const availableBranches = await (await collection('branches'))
      .find({ license }).project({ _id: 1 }).limit(2).toArray();
    if (availableBranches.length === 1) branchRaw = availableBranches[0]._id;
    else if (availableBranches.length > 1 && !/^\/vendors(?:\/|$)/.test(req.path)) {
      const error = new Error('Plusieurs agences existent. Sélectionnez une agence active avant d’enregistrer l’employé.');
      error.status = 400;
      throw error;
    } else {
      // Local single-store installs without a branch collection retain a
      // consistent unscoped HR namespace rather than blocking employee setup.
      branchRaw = null;
    }
  }
  return { license, branchId: branchRaw ? new ObjectId(String(branchRaw)) : null, userId: user._id || null, username: user.username || user.name || user.email || 'system' };
}
async function branchScope(req) {
  if (!req.hrContext.branchId) return { branch_id: { $exists: false } };
  const branches = await collection('branches');
  const count = await branches.countDocuments({ license: req.hrContext.license });
  return count === 1
    ? { $or: [{ branch_id: req.hrContext.branchId }, { branch_id: { $exists: false } }] }
    : { branch_id: req.hrContext.branchId };
}
async function collection(name) {
  const model = new BaseModel(name);
  return model.getCollection(name);
}
function amount(value, field) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1e12) {
    const error = new Error(field + ' must be a non-negative amount.');
    error.status = 400;
    throw error;
  }
  return Math.round((n + Number.EPSILON) * 100) / 100;
}
function dateValue(value, field = 'date') {
  const d = value ? new Date(value) : new Date();
  if (!Number.isFinite(d.getTime())) {
    const error = new Error('Invalid ' + field + '.');
    error.status = 400;
    throw error;
  }
  return d;
}
function payrollPeriod(value, fallbackDate) {
  const period = String(value || fallbackDate.toISOString().slice(0, 7)).slice(0, 7);
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(period) === false) {
    const error = new Error('Period must use a valid YYYY-MM month.');
    error.status = 400;
    throw error;
  }
  return period;
}
function sendError(res, error) {
  return res.status(error.status || 500).json({ status: false, message: error.message || 'HR operation failed.' });
}
router.use(async (req, res, next) => { try { req.hrContext = await context(req); next(); } catch (e) { sendError(res, e); } });

// Cashier-safe quick advance: employee names only; payroll data remains admin-only.
router.get('/quick-advance/workers', async (req, res) => {
  try {
    const rows = await (await collection('hr_workers')).find({
      license: req.hrContext.license, ...(await branchScope(req)), active: { $ne: false }, deleted: { $ne: true }
    }).project({ name: 1 }).sort({ name: 1 }).toArray();
    res.json({ status: true, data: rows.map(w => ({ _id: String(w._id), name: w.name })) });
  } catch (e) { sendError(res, e); }
});
router.post('/quick-advance', async (req, res) => {
  try {
    const { license, username, userId } = req.hrContext, b = req.body || {};
    if (!ObjectId.isValid(String(b.worker_id || ''))) return res.status(400).json({ status: false, message: 'Choisissez un employé valide.' });
    const workerId = new ObjectId(String(b.worker_id));
    const worker = await (await collection('hr_workers')).findOne({ _id: workerId, license, ...(await branchScope(req)), active: { $ne: false } });
    if (!worker) return res.status(404).json({ status: false, message: 'Employé actif introuvable.' });
    const value = amount(b.amount, 'Montant');
    if (value <= 0) return res.status(400).json({ status: false, message: 'Le montant doit être supérieur à zéro.' });
    const d = dateValue(b.date), period = payrollPeriod(b.period, d);
    const existing = await (await collection('hr_transactions')).find({
      license, ...(await branchScope(req)), worker_id: workerId, period, cancelled_at: { $exists: false }, is_cancelled: { $ne: true },
      type: { $in: ['salary_payment', 'advance', 'overtime', 'prime_weekly', 'prime_monthly', 'adjustment'] }
    }).toArray();
    const advances = existing.filter(t => t.type === 'advance').reduce((sum,t) => sum + Number(t.amount || 0), 0);
    const paid = existing.filter(t => t.type === 'salary_payment').reduce((sum,t) => sum + Number(t.amount || 0), 0);
    const overtime = existing.filter(t => t.type === 'overtime').reduce((sum,t) => sum + Number(t.amount || 0), 0);
    const adjustments = existing.filter(t => t.type === 'adjustment').reduce((sum,t) => sum + Number(t.amount || 0), 0);
    const gross = Math.max(0, Number(worker.monthly_salary || 0) + overtime + adjustments);
    const remaining = Math.max(0, gross - advances - paid);
    if (value > remaining) return res.status(400).json({ status: false, message: 'Le montant dépasse le solde de salaire disponible.' });
    const doc = { worker_id: workerId, worker_name: worker.name, type: 'advance', amount: value,
      date: d, period, method: String(b.method || 'cash'), reference: '',
      notes: String(b.notes || 'Acompte rapide depuis la caisse').trim(), license, branch_id: req.hrContext.branchId,
      created_at: new Date(), created_by: userId, created_by_name: username };
    const result = await (await collection('hr_transactions')).insertOne(doc);
    res.status(201).json({ status: true, data: { ...doc, _id: String(result.insertedId), worker_id: String(workerId) }, message: 'Acompte enregistré.' });
  } catch (e) { sendError(res, e); }
});

router.get('/summary', async (req, res) => {
  try {
    const { license } = req.hrContext;
    const scope = await branchScope(req);
    const [workers, tx] = await Promise.all([
      (await collection('hr_workers')).find({ license, ...scope, active: { $ne: false }, deleted: { $ne: true } }).toArray(),
      (await collection('hr_transactions')).find({ license, ...scope, cancelled_at: { $exists: false }, is_cancelled: { $ne: true } }).sort({ date: -1 }).limit(5000).toArray()
    ]);
    const now = new Date(), period = String(now.getFullYear()) + '-' + String(now.getMonth() + 1).padStart(2, '0');
    const monthTx = tx.filter(t => String(t.period || '').startsWith(period));
    const advances = monthTx.filter(t => t.type === 'advance').reduce((s,t)=>s+t.amount,0);
    const overtime = monthTx.filter(t => t.type === 'overtime').reduce((s,t)=>s+t.amount,0);
    const payments = monthTx.filter(t => t.type === 'salary_payment').reduce((s,t)=>s+t.amount,0);
    const activeWorkerIds = new Set(workers.map(w => String(w._id)));
    const additions = monthTx.filter(t => activeWorkerIds.has(String(t.worker_id)) && ['overtime','adjustment'].includes(t.type)).reduce((s,t)=>s+Number(t.amount||0),0);
    res.json({ status:true, data:{ workers:workers.length, monthlyPayroll:workers.reduce((s,w)=>s+Number(w.monthly_salary||0),0)+additions, advances, overtime, payments, period } });
  } catch(e) { sendError(res,e); }
});
router.get('/vendors', async (req,res) => {
  try {
    const { license, branchId } = req.hrContext;
    const branches = await collection('branches');
    let branch = null;
    if (branchId) {
      branch = await branches.findOne({ _id:branchId, license });
    } else {
      const candidates = await branches.find({ license }).project({ _id:1, cashier_names:1 }).limit(2).toArray();
      if (candidates.length === 1) branch = candidates[0];
    }

    // Use the same resolved branch as POST /vendors. Include old branchless
    // V2 rows only for a single-branch shop, without leaking other branches.
    const scope = branch
      ? { $or:[{ branch_id:branch._id }, { branch_id:{ $exists:false } }] }
      : { branch_id:{ $exists:false } };
    const rows = await (await collection('hr_workers')).find({
      license, ...scope, deleted:{ $ne:true }
    }).project({ name:1, job_title:1, badge_color:1, phone:1, active:1, created_at:1, updated_at:1 })
      .sort({ name:1 }).toArray();

    const known = new Set(rows.map(row => String(row.name || '').trim().toLocaleLowerCase('fr')).filter(Boolean));
    const legacy = (Array.isArray(branch?.cashier_names) ? branch.cashier_names : [])
      .map(value => String(value || '').trim().slice(0,80))
      .filter((name,index,names) => name && !known.has(name.toLocaleLowerCase('fr')) &&
        names.findIndex(other => String(other || '').trim().toLocaleLowerCase('fr') === name.toLocaleLowerCase('fr')) === index)
      .map(name => ({
        _id:'legacy-cashier:'+encodeURIComponent(name),
        name,
        job_title:'Vendeur historique V1',
        phone:'',
        active:true,
        legacy_cashier_name:true
      }));
    res.json({ status:true, data:[...rows.map(w => ({ ...w, _id:String(w._id) })), ...legacy] });
  } catch (e) { sendError(res,e); }
});
router.get('/workers', async (req,res) => {
  try {
    const rows = await (await collection('hr_workers')).find({ license:req.hrContext.license, ...(await branchScope(req)), deleted: { $ne: true } }).sort({ name:1 }).toArray();
    res.json({status:true,data:rows.map(w=>({...w,_id:String(w._id)}))});
  } catch(e) { sendError(res,e); }
});
const createWorker = async (req,res) => {
  try {
    const {license,branchId,username,userId}=req.hrContext, b=req.body||{};
    const name=String(b.name||'').trim();
    if (!name) return res.status(400).json({status:false,message:'Worker name is required.'});
    const now=new Date(), worker={name,job_title:String(b.job_title||'').trim(),phone:String(b.phone||'').trim(),badge_color:String(b.badge_color||'#2563eb').slice(0,32),start_date:dateValue(b.start_date,'start date'),monthly_salary:amount(b.monthly_salary,'Monthly salary'),hourly_rate:amount(b.hourly_rate||0,'Hourly rate'),active:b.active!==false,notes:String(b.notes||'').trim(),license,...(branchId?{branch_id:branchId}:{}),created_at:now,updated_at:now,created_by:userId,created_by_name:username};
    const result=await (await collection('hr_workers')).insertOne(worker);
    res.status(201).json({status:true,data:{...worker,_id:String(result.insertedId)},message:'Worker saved.'});
  } catch(e) { sendError(res,e); }
};
router.post('/workers/create', createWorker);

// Vendors are branch-owned records. Resolve a missing session branch only when
// the shop has exactly one branch; never create an invisible unscoped vendor.
const createVendor = async (req,res) => {
  try {
    const { license, branchId, username, userId } = req.hrContext;
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0,160);
    if (!name) return res.status(400).json({ status:false, message:'Le nom du vendeur est obligatoire.' });

    const branches = await collection('branches');
    let targetBranchId = branchId;
    let branch = null;
    if (targetBranchId) {
      branch = await branches.findOne({ _id:targetBranchId, license });
      if (!branch) return res.status(400).json({ status:false, message:'La branche active du vendeur est introuvable.' });
    } else {
      const candidates = await branches.find({ license }).project({ _id:1, cashier_names:1 }).limit(2).toArray();
      if (candidates.length !== 1) {
        return res.status(400).json({ status:false, message:candidates.length ? 'Sélectionnez une branche avant de créer un vendeur.' : 'Aucune branche active trouvée pour cette boutique.' });
      }
      branch = candidates[0];
      targetBranchId = branch._id;
    }

    const col = await collection('hr_workers');
    const existing = await col.find({ license, branch_id:targetBranchId, deleted:{$ne:true} }).project({ name:1 }).toArray();
    const key = value => String(value || '').trim().toLocaleLowerCase('fr');
    if (existing.some(row => key(row.name) === key(name)) ||
        (Array.isArray(branch.cashier_names) && branch.cashier_names.some(value => key(value) === key(name)))) {
      return res.status(409).json({ status:false, message:'Un vendeur portant ce nom existe déjà dans cette branche.' });
    }

    const now = new Date();
    const worker = {
      name,
      job_title:String(b.job_title || 'Vendeur').trim().slice(0,80),
      phone:String(b.phone || '').trim().slice(0,60),
      badge_color:String(b.badge_color || '#2563eb').slice(0,32),
      start_date:dateValue(b.start_date, 'start date'),
      monthly_salary:0,
      hourly_rate:0,
      active:b.active !== false,
      notes:'',
      license,
      branch_id:targetBranchId,
      created_at:now,
      updated_at:now,
      created_by:userId,
      created_by_name:username
    };
    const result = await col.insertOne(worker);
    return res.status(201).json({
      status:true,
      data:{ ...worker, _id:String(result.insertedId), branch_id:String(targetBranchId) },
      message:'Vendeur enregistré.'
    });
  } catch (e) { sendError(res,e); }
};
router.post('/vendors', createVendor);

const updateWorker = async (req,res) => {
  try {
    const requestedId=String(req.params.id||'');
    if(requestedId.startsWith('legacy-cashier:')){
      let oldName='';try{oldName=decodeURIComponent(requestedId.slice('legacy-cashier:'.length)).trim();}catch(_){return res.status(400).json({status:false,message:'Invalid legacy vendor ID.'});}
      const b=req.body||{},newName=String(b.name||'').trim();if(!newName)return res.status(400).json({status:false,message:'Worker name is required.'});
      const {license,username,userId}=req.hrContext,branches=await collection('branches'),branchId=req.hrContext.branchId;let branch=null;
      if(branchId)branch=await branches.findOne({_id:branchId,license});else if(await branches.countDocuments({license})===1)branch=await branches.findOne({license});
      if(!branch)return res.status(404).json({status:false,message:'Legacy vendor branch not found.'});
      const names=Array.isArray(branch.cashier_names)?branch.cashier_names.map(value=>String(value||'').trim()).filter(Boolean):[];
      const index=names.findIndex(value=>value.toLocaleLowerCase('fr')===oldName.toLocaleLowerCase('fr'));
      if(index<0)return res.status(404).json({status:false,message:'Legacy vendor not found.'});
      if(names.some((value,i)=>i!==index&&value.toLocaleLowerCase('fr')===newName.toLocaleLowerCase('fr')))return res.status(409).json({status:false,message:'A vendor with this name already exists.'});
      const workerCol=await collection('hr_workers'),existing=await workerCol.find({license,...(branchId?{$or:[{branch_id:branchId},{branch_id:{$exists:false}}]}:{branch_id:{$exists:false}}),deleted:{$ne:true}}).project({name:1}).toArray();
      if(existing.some(worker=>String(worker.name||'').trim().toLocaleLowerCase('fr')===newName.toLocaleLowerCase('fr')))return res.status(409).json({status:false,message:'A vendor with this name already exists.'});
      names[index]=newName;await branches.updateOne({_id:branch._id,license},{$set:{cashier_names:names,updated_at:new Date()}});
      const now=new Date(),worker={name:newName,job_title:String(b.job_title||'Vendeur').trim(),phone:String(b.phone||'').trim(),badge_color:String(b.badge_color||'#2563eb').slice(0,32),start_date:dateValue(b.start_date||now,'start date'),monthly_salary:amount(b.monthly_salary??0,'Monthly salary'),hourly_rate:amount(b.hourly_rate||0,'Hourly rate'),active:b.active!==false,notes:String(b.notes||'').trim(),license,branch_id:branch._id,created_at:now,updated_at:now,created_by:userId,created_by_name:username};
      const inserted=await workerCol.insertOne(worker);
      return res.json({status:true,data:{...worker,_id:String(inserted.insertedId)},message:'Legacy vendor converted to an editable V2 vendor. Sales history was not changed.'});
    }
    if (!ObjectId.isValid(requestedId)) return res.status(400).json({status:false,message:'Invalid worker ID.'});
    const {license,username}=req.hrContext,b=req.body||{},set={updated_at:new Date(),updated_by_name:username};
    if (b.name!==undefined) {set.name=String(b.name).trim();if(!set.name)return res.status(400).json({status:false,message:'Worker name is required.'});}
    if (b.job_title!==undefined)set.job_title=String(b.job_title).trim();
    if (b.phone!==undefined)set.phone=String(b.phone).trim();
    if (b.badge_color!==undefined)set.badge_color=String(b.badge_color||'#2563eb').slice(0,32);
    if (b.notes!==undefined)set.notes=String(b.notes).trim();
    if (b.monthly_salary!==undefined)set.monthly_salary=amount(b.monthly_salary,'Monthly salary');
    if (b.hourly_rate!==undefined)set.hourly_rate=amount(b.hourly_rate,'Hourly rate');
    if (b.start_date!==undefined)set.start_date=dateValue(b.start_date,'start date');
    if (b.active!==undefined)set.active=!!b.active;
    const col=await collection('hr_workers');
    let scope;
    if (req.path.startsWith('/vendors/')) {
      const branches=await collection('branches');
      let targetBranchId=req.hrContext.branchId;
      if (targetBranchId) {
        const branch=await branches.findOne({_id:targetBranchId,license});
        if(!branch)return res.status(400).json({status:false,message:'La branche active du vendeur est introuvable.'});
      } else {
        const candidates=await branches.find({license}).project({_id:1}).limit(2).toArray();
        if(candidates.length!==1)return res.status(400).json({status:false,message:'Sélectionnez une branche avant de modifier ce vendeur.'});
        targetBranchId=candidates[0]._id;
      }
      const branchCount=await branches.countDocuments({license});
      scope=branchCount===1?{$or:[{branch_id:targetBranchId},{branch_id:{$exists:false}}]}:{branch_id:targetBranchId};
    } else {
      scope=await branchScope(req);
    }
    const result=await col.findOneAndUpdate({_id:new ObjectId(req.params.id),license,...scope,deleted:{$ne:true}},{$set:set},{returnDocument:'after'});
    const updated = result && Object.prototype.hasOwnProperty.call(result, 'value') ? result.value : result;
    if(!updated)return res.status(404).json({status:false,message:'Worker not found.'});
    res.json({status:true,data:{...updated,_id:String(updated._id)},message:'Worker updated.'});
  } catch(e) { sendError(res,e); }
};
router.put('/workers/:id', updateWorker);
router.put('/vendors/:id', updateWorker);

// Single fast-save endpoint used by the V2 vendor editor for both create and edit.
// It writes directly to the tenant-scoped collection and returns the persisted row.
router.post('/vendors/save', async (req,res) => {
  try {
    const { license, branchId, username, userId } = req.hrContext;
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0,160);
    const id = String(b.id || '').trim();
    if (!name) return res.status(400).json({status:false,message:'Le nom du vendeur est obligatoire.'});
    const branches = await collection('branches');
    let targetBranchId = branchId;
    let branch = targetBranchId ? await branches.findOne({_id:targetBranchId,license}) : null;
    if (!targetBranchId) {
      const candidates = await branches.find({license}).project({_id:1,cashier_names:1}).limit(2).toArray();
      if (candidates.length !== 1) return res.status(400).json({status:false,message:candidates.length ? 'Sélectionnez une agence avant d’enregistrer le vendeur.' : 'Aucune agence active trouvée.'});
      branch = candidates[0]; targetBranchId = branch._id;
    }
    if (!branch) return res.status(400).json({status:false,message:'Agence active introuvable.'});
    const col = await collection('hr_workers');
    const key = value => String(value || '').trim().toLocaleLowerCase('fr');
    const set = {name,job_title:String(b.job_title || 'Vendeur').trim().slice(0,80),phone:String(b.phone || '').trim().slice(0,60),badge_color:String(b.badge_color || '#2563eb').slice(0,32),active:b.active !== false,updated_at:new Date(),updated_by_name:username};
    if (id && id.startsWith('legacy-cashier:')) { req.params.id = id; return updateWorker(req,res); }
    const branchCount = await branches.countDocuments({license});
    const scope = branchCount === 1 ? {$or:[{branch_id:targetBranchId},{branch_id:{$exists:false}}]} : {branch_id:targetBranchId};
    const duplicateFilter = {license,...scope,deleted:{$ne:true},name};
    if (id) {
      if (!ObjectId.isValid(id)) return res.status(400).json({status:false,message:'Identifiant vendeur invalide.'});
      const duplicate = await col.findOne({...duplicateFilter,_id:{$ne:new ObjectId(id)}},{projection:{_id:1},maxTimeMS:1500});
      if (duplicate) return res.status(409).json({status:false,message:'Un vendeur portant ce nom existe déjà dans cette agence.'});
      const result = await col.findOneAndUpdate({_id:new ObjectId(id),license,...scope,deleted:{$ne:true}},{$set:set},{returnDocument:'after',maxTimeMS:2500});
      const updated = result && Object.prototype.hasOwnProperty.call(result,'value') ? result.value : result;
      if (!updated) return res.status(404).json({status:false,message:'Vendeur introuvable.'});
      return res.json({status:true,data:{...updated,_id:String(updated._id)},message:'Vendeur modifié.'});
    }
    const duplicate = await col.findOne(duplicateFilter,{projection:{_id:1},maxTimeMS:1500});
    if (duplicate || (Array.isArray(branch.cashier_names) && branch.cashier_names.some(value=>key(value)===key(name)))) return res.status(409).json({status:false,message:'Un vendeur portant ce nom existe déjà dans cette agence.'});
    const now = new Date();
    const worker = {...set,monthly_salary:0,hourly_rate:0,notes:'',license,branch_id:targetBranchId,created_at:now,created_by:userId,created_by_name:username};
    const inserted = await col.insertOne(worker,{maxTimeMS:2500});
    return res.status(201).json({status:true,data:{...worker,_id:String(inserted.insertedId),branch_id:String(targetBranchId)},message:'Vendeur enregistré.'});
  } catch (e) { sendError(res,e); }
});
router.put('/workers/:id', updateWorker);
router.put('/vendors/:id', updateWorker);
router.post('/workers/:id/delete', async (req,res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({status:false,message:'Invalid worker ID.'});
    const {license,username}=req.hrContext;
    const col=await collection('hr_workers');
    const result=await col.updateOne({_id:new ObjectId(req.params.id),license,...(await branchScope(req)),deleted:{$ne:true}},{$set:{active:false,deleted:true,deleted_at:new Date(),deleted_by_name:username,updated_at:new Date()}});
    if (!result.matchedCount) return res.status(404).json({status:false,message:'Employee not found or already deleted.'});
    res.json({status:true,message:'Employee removed from the active list. Payroll history has been preserved.'});
  } catch(e) { sendError(res,e); }
});
router.get('/transactions', async (req,res) => {
  try {
    const q={license:req.hrContext.license,...(await branchScope(req))};
    if(req.query.worker_id){if(!ObjectId.isValid(req.query.worker_id))return res.status(400).json({status:false,message:'Invalid worker ID.'});q.worker_id=new ObjectId(req.query.worker_id);}
    if(req.query.period)q.period=String(req.query.period).slice(0,7);
    const rows=await (await collection('hr_transactions')).find(q).sort({date:-1,created_at:-1}).limit(5000).toArray();
    res.json({status:true,data:rows.map(t=>({...t,_id:String(t._id),worker_id:String(t.worker_id)}))});
  } catch(e) { sendError(res,e); }
});
router.post('/transactions', async (req,res) => {
  try {
    const {license,branchId,username,userId}=req.hrContext,b=req.body||{};
    if(!ObjectId.isValid(String(b.worker_id||'')))return res.status(400).json({status:false,message:'Select a valid worker.'});
    const workerId=new ObjectId(String(b.worker_id)), worker=await (await collection('hr_workers')).findOne({_id:workerId,license,...(await branchScope(req)),active:{$ne:false}});
    if(!worker)return res.status(404).json({status:false,message:'Active worker not found.'});
    const type=String(b.type||'');
    if(!['salary_payment','advance','overtime','prime_weekly','prime_monthly','adjustment'].includes(type))return res.status(400).json({status:false,message:'Invalid transaction type.'});
    const d=dateValue(b.date), period=payrollPeriod(b.period, d);
    let value;
    if(type==='overtime') {
      const hours=amount(b.hours,'Overtime hours'), rate=amount(b.hourly_rate===undefined?worker.hourly_rate:b.hourly_rate,'Hourly rate');
      if(hours<=0)return res.status(400).json({status:false,message:'Overtime hours must be greater than zero.'});
      value={hours,hourly_rate:rate,amount:amount(hours*rate,'Overtime amount')};
    } else value={amount:amount(b.amount,'Amount')};
    if(value.amount<=0)return res.status(400).json({status:false,message:'Amount must be greater than zero.'});
    if (type === 'salary_payment' || type === 'advance') {
      // Prevent both advances and salary payments from exceeding the unpaid balance.
      const existing = await (await collection('hr_transactions'))
        .find({ license, ...(await branchScope(req)), worker_id: workerId, period, cancelled_at: { $exists: false }, is_cancelled: { $ne: true }, type: { $in: ['salary_payment', 'advance', 'overtime', 'prime_weekly', 'prime_monthly', 'adjustment'] } })
        .toArray();
      const advances = existing.filter(t => t.type === 'advance').reduce((sum, t) => sum + Number(t.amount || 0), 0);
      const paid = existing.filter(t => t.type === 'salary_payment').reduce((sum, t) => sum + Number(t.amount || 0), 0);
      const overtime = existing.filter(t => t.type === 'overtime').reduce((sum, t) => sum + Number(t.amount || 0), 0);
      const adjustments = existing.filter(t => t.type === 'adjustment').reduce((sum, t) => sum + Number(t.amount || 0), 0);
      const gross = Math.max(0, Number(worker.monthly_salary || 0) + overtime + adjustments);
      const remaining = Math.max(0, gross - advances - paid);
      if (value.amount > remaining) {
        return res.status(400).json({
          status: false,
          message: (type === 'advance' ? 'Advance' : 'Payment') + ' exceeds the remaining salary balance of ' + remaining.toFixed(2) + ' DA.'
        });
      }
    }
    const doc={worker_id:workerId,worker_name:worker.name,type,...value,date:d,period,method:String(b.method||'cash'),reference:String(b.reference||'').trim(),notes:String(b.notes||'').trim(),license,branch_id:branchId,created_at:new Date(),created_by:userId,created_by_name:username};
    const result=await (await collection('hr_transactions')).insertOne(doc);
    res.status(201).json({status:true,data:{...doc,_id:String(result.insertedId),worker_id:String(workerId)},message:'Transaction recorded.'});
  } catch(e) { sendError(res,e); }
});
router.post('/transactions/:id/delete', async (req,res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({status:false,message:'Invalid transaction ID.'});
    const col=await collection('hr_transactions');
    const result=await col.deleteOne({
      _id:new ObjectId(req.params.id),
      license:req.hrContext.license,...(await branchScope(req)),
      type:{$in:['salary_payment','advance']}
    });
    if (!result.deletedCount) {
      const existing=await col.findOne({_id:new ObjectId(req.params.id),license:req.hrContext.license,...(await branchScope(req))});
      if (!existing) return res.status(404).json({status:false,message:'Payroll transaction not found.'});
      return res.status(400).json({status:false,message:'Only salary payments and advances can be deleted here.'});
    }
    res.json({status:true,message:'Payroll transaction deleted. Payroll and cash closing totals are recalculated from the remaining records.'});
  } catch(e) { sendError(res,e); }
});

router.post('/transactions/:id/cancel', async (req,res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({status:false,message:'Invalid transaction ID.'});
    const {license,username,userId}=req.hrContext;
    const col=await collection('hr_transactions');
    const now=new Date();
    const result=await col.updateOne(
      {_id:new ObjectId(req.params.id),license,...(await branchScope(req)),type:'salary_payment',cancelled_at:{$exists:false},is_cancelled:{$ne:true}},
      {$set:{cancelled_at:now,cancelled_by:userId,cancelled_by_name:username,cancellation_note:String((req.body||{}).reason||'').trim(),updated_at:now}}
    );
    if (!result.matchedCount) {
      const existing=await col.findOne({_id:new ObjectId(req.params.id),license,...(await branchScope(req))});
      if (!existing) return res.status(404).json({status:false,message:'Salary payment not found.'});
      if (existing.type!=='salary_payment') return res.status(400).json({status:false,message:'Only salary payments can be cancelled here.'});
      return res.status(409).json({status:false,message:'This salary payment is already cancelled.'});
    }
    res.json({status:true,message:'Salary payment cancelled. Payroll and cash closing totals have been recalculated.'});
  } catch(e) { sendError(res,e); }
});

router.get('/payroll/:period', async (req,res) => {
  try {
    const period=String(req.params.period||'');
    if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(period))return res.status(400).json({status:false,message:'Period must use a valid YYYY-MM month.'});
    const {license}=req.hrContext;
    const [workers,tx]=await Promise.all([
      (await collection('hr_workers')).find({license,...(await branchScope(req)),active:{$ne:false},deleted:{$ne:true}}).toArray(),
      (await collection('hr_transactions')).find({license,...(await branchScope(req)),period,cancelled_at:{$exists:false},is_cancelled:{$ne:true}}).toArray()
    ]);
    const rows=workers.map(w=>{
      const entries=tx.filter(t=>String(t.worker_id)===String(w._id) && !t.cancelled_at && t.is_cancelled!==true);
      const advances=entries.filter(t=>t.type==='advance').reduce((s,t)=>s+t.amount,0);
      const overtime=entries.filter(t=>t.type==='overtime').reduce((s,t)=>s+t.amount,0);
      const weekly_primes=entries.filter(t=>t.type==='prime_weekly').reduce((s,t)=>s+t.amount,0);
      const monthly_primes=entries.filter(t=>t.type==='prime_monthly').reduce((s,t)=>s+t.amount,0);
      const primes=weekly_primes+monthly_primes;
      const adjustments=entries.filter(t=>t.type==='adjustment').reduce((s,t)=>s+t.amount,0);
      const paid=entries.filter(t=>t.type==='salary_payment').reduce((s,t)=>s+t.amount,0);
      const gross=Math.max(0,Number(w.monthly_salary||0)+overtime+adjustments);
      return {_id:String(w._id),name:w.name,monthly_salary:Number(w.monthly_salary||0),overtime,weekly_primes,monthly_primes,primes,adjustments,advances,paid,gross,remaining:Math.max(0,gross-advances-paid)};
    });
    res.json({status:true,data:rows});
  } catch(e) { sendError(res,e); }
});
module.exports=router;
,$options:'i'},_id:{$ne:new ObjectId(id)}},{projection:{_id:1},maxTimeMS:1500});
      if (duplicate) return res.status(409).json({status:false,message:'Un vendeur portant ce nom existe déjà dans cette agence.'});
      const result = await col.findOneAndUpdate(
        {_id:new ObjectId(id),license,...scope,deleted:{$ne:true}},
        {$set:set},
        {returnDocument:'after',maxTimeMS:2500}
      );
      const updated = result && Object.prototype.hasOwnProperty.call(result,'value') ? result.value : result;
      if (!updated) return res.status(404).json({status:false,message:'Vendeur introuvable.'});
      return res.json({status:true,data:{...updated,_id:String(updated._id)},message:'Vendeur modifié.'});
    }

    const duplicate = await col.findOne({
      license,branch_id:targetBranchId,deleted:{$ne:true},
      name:{$regex:'^'+name.replace(/[.*+?^${}()|[\]\\]/g,'\\router.put('/workers/:id', updateWorker);
router.put('/vendors/:id', updateWorker);')+'

router.post('/workers/:id/delete', async (req,res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({status:false,message:'Invalid worker ID.'});
    const {license,username}=req.hrContext;
    const col=await collection('hr_workers');
    const result=await col.updateOne({_id:new ObjectId(req.params.id),license,...(await branchScope(req)),deleted:{$ne:true}},{$set:{active:false,deleted:true,deleted_at:new Date(),deleted_by_name:username,updated_at:new Date()}});
    if (!result.matchedCount) return res.status(404).json({status:false,message:'Employee not found or already deleted.'});
    res.json({status:true,message:'Employee removed from the active list. Payroll history has been preserved.'});
  } catch(e) { sendError(res,e); }
});
router.get('/transactions', async (req,res) => {
  try {
    const q={license:req.hrContext.license,...(await branchScope(req))};
    if(req.query.worker_id){if(!ObjectId.isValid(req.query.worker_id))return res.status(400).json({status:false,message:'Invalid worker ID.'});q.worker_id=new ObjectId(req.query.worker_id);}
    if(req.query.period)q.period=String(req.query.period).slice(0,7);
    const rows=await (await collection('hr_transactions')).find(q).sort({date:-1,created_at:-1}).limit(5000).toArray();
    res.json({status:true,data:rows.map(t=>({...t,_id:String(t._id),worker_id:String(t.worker_id)}))});
  } catch(e) { sendError(res,e); }
});
router.post('/transactions', async (req,res) => {
  try {
    const {license,branchId,username,userId}=req.hrContext,b=req.body||{};
    if(!ObjectId.isValid(String(b.worker_id||'')))return res.status(400).json({status:false,message:'Select a valid worker.'});
    const workerId=new ObjectId(String(b.worker_id)), worker=await (await collection('hr_workers')).findOne({_id:workerId,license,...(await branchScope(req)),active:{$ne:false}});
    if(!worker)return res.status(404).json({status:false,message:'Active worker not found.'});
    const type=String(b.type||'');
    if(!['salary_payment','advance','overtime','prime_weekly','prime_monthly','adjustment'].includes(type))return res.status(400).json({status:false,message:'Invalid transaction type.'});
    const d=dateValue(b.date), period=payrollPeriod(b.period, d);
    let value;
    if(type==='overtime') {
      const hours=amount(b.hours,'Overtime hours'), rate=amount(b.hourly_rate===undefined?worker.hourly_rate:b.hourly_rate,'Hourly rate');
      if(hours<=0)return res.status(400).json({status:false,message:'Overtime hours must be greater than zero.'});
      value={hours,hourly_rate:rate,amount:amount(hours*rate,'Overtime amount')};
    } else value={amount:amount(b.amount,'Amount')};
    if(value.amount<=0)return res.status(400).json({status:false,message:'Amount must be greater than zero.'});
    if (type === 'salary_payment' || type === 'advance') {
      // Prevent both advances and salary payments from exceeding the unpaid balance.
      const existing = await (await collection('hr_transactions'))
        .find({ license, ...(await branchScope(req)), worker_id: workerId, period, cancelled_at: { $exists: false }, is_cancelled: { $ne: true }, type: { $in: ['salary_payment', 'advance', 'overtime', 'prime_weekly', 'prime_monthly', 'adjustment'] } })
        .toArray();
      const advances = existing.filter(t => t.type === 'advance').reduce((sum, t) => sum + Number(t.amount || 0), 0);
      const paid = existing.filter(t => t.type === 'salary_payment').reduce((sum, t) => sum + Number(t.amount || 0), 0);
      const overtime = existing.filter(t => t.type === 'overtime').reduce((sum, t) => sum + Number(t.amount || 0), 0);
      const adjustments = existing.filter(t => t.type === 'adjustment').reduce((sum, t) => sum + Number(t.amount || 0), 0);
      const gross = Math.max(0, Number(worker.monthly_salary || 0) + overtime + adjustments);
      const remaining = Math.max(0, gross - advances - paid);
      if (value.amount > remaining) {
        return res.status(400).json({
          status: false,
          message: (type === 'advance' ? 'Advance' : 'Payment') + ' exceeds the remaining salary balance of ' + remaining.toFixed(2) + ' DA.'
        });
      }
    }
    const doc={worker_id:workerId,worker_name:worker.name,type,...value,date:d,period,method:String(b.method||'cash'),reference:String(b.reference||'').trim(),notes:String(b.notes||'').trim(),license,branch_id:branchId,created_at:new Date(),created_by:userId,created_by_name:username};
    const result=await (await collection('hr_transactions')).insertOne(doc);
    res.status(201).json({status:true,data:{...doc,_id:String(result.insertedId),worker_id:String(workerId)},message:'Transaction recorded.'});
  } catch(e) { sendError(res,e); }
});
router.post('/transactions/:id/delete', async (req,res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({status:false,message:'Invalid transaction ID.'});
    const col=await collection('hr_transactions');
    const result=await col.deleteOne({
      _id:new ObjectId(req.params.id),
      license:req.hrContext.license,...(await branchScope(req)),
      type:{$in:['salary_payment','advance']}
    });
    if (!result.deletedCount) {
      const existing=await col.findOne({_id:new ObjectId(req.params.id),license:req.hrContext.license,...(await branchScope(req))});
      if (!existing) return res.status(404).json({status:false,message:'Payroll transaction not found.'});
      return res.status(400).json({status:false,message:'Only salary payments and advances can be deleted here.'});
    }
    res.json({status:true,message:'Payroll transaction deleted. Payroll and cash closing totals are recalculated from the remaining records.'});
  } catch(e) { sendError(res,e); }
});

router.post('/transactions/:id/cancel', async (req,res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({status:false,message:'Invalid transaction ID.'});
    const {license,username,userId}=req.hrContext;
    const col=await collection('hr_transactions');
    const now=new Date();
    const result=await col.updateOne(
      {_id:new ObjectId(req.params.id),license,...(await branchScope(req)),type:'salary_payment',cancelled_at:{$exists:false},is_cancelled:{$ne:true}},
      {$set:{cancelled_at:now,cancelled_by:userId,cancelled_by_name:username,cancellation_note:String((req.body||{}).reason||'').trim(),updated_at:now}}
    );
    if (!result.matchedCount) {
      const existing=await col.findOne({_id:new ObjectId(req.params.id),license,...(await branchScope(req))});
      if (!existing) return res.status(404).json({status:false,message:'Salary payment not found.'});
      if (existing.type!=='salary_payment') return res.status(400).json({status:false,message:'Only salary payments can be cancelled here.'});
      return res.status(409).json({status:false,message:'This salary payment is already cancelled.'});
    }
    res.json({status:true,message:'Salary payment cancelled. Payroll and cash closing totals have been recalculated.'});
  } catch(e) { sendError(res,e); }
});

router.get('/payroll/:period', async (req,res) => {
  try {
    const period=String(req.params.period||'');
    if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(period))return res.status(400).json({status:false,message:'Period must use a valid YYYY-MM month.'});
    const {license}=req.hrContext;
    const [workers,tx]=await Promise.all([
      (await collection('hr_workers')).find({license,...(await branchScope(req)),active:{$ne:false},deleted:{$ne:true}}).toArray(),
      (await collection('hr_transactions')).find({license,...(await branchScope(req)),period,cancelled_at:{$exists:false},is_cancelled:{$ne:true}}).toArray()
    ]);
    const rows=workers.map(w=>{
      const entries=tx.filter(t=>String(t.worker_id)===String(w._id) && !t.cancelled_at && t.is_cancelled!==true);
      const advances=entries.filter(t=>t.type==='advance').reduce((s,t)=>s+t.amount,0);
      const overtime=entries.filter(t=>t.type==='overtime').reduce((s,t)=>s+t.amount,0);
      const weekly_primes=entries.filter(t=>t.type==='prime_weekly').reduce((s,t)=>s+t.amount,0);
      const monthly_primes=entries.filter(t=>t.type==='prime_monthly').reduce((s,t)=>s+t.amount,0);
      const primes=weekly_primes+monthly_primes;
      const adjustments=entries.filter(t=>t.type==='adjustment').reduce((s,t)=>s+t.amount,0);
      const paid=entries.filter(t=>t.type==='salary_payment').reduce((s,t)=>s+t.amount,0);
      const gross=Math.max(0,Number(w.monthly_salary||0)+overtime+adjustments);
      return {_id:String(w._id),name:w.name,monthly_salary:Number(w.monthly_salary||0),overtime,weekly_primes,monthly_primes,primes,adjustments,advances,paid,gross,remaining:Math.max(0,gross-advances-paid)};
    });
    res.json({status:true,data:rows});
  } catch(e) { sendError(res,e); }
});
module.exports=router;
,$options:'i'}
    },{projection:{_id:1},maxTimeMS:1500});
    if (duplicate || (Array.isArray(branch.cashier_names) && branch.cashier_names.some(value=>key(value)===key(name))))
      return res.status(409).json({status:false,message:'Un vendeur portant ce nom existe déjà dans cette agence.'});
    const now = new Date();
    const worker = {
      ...set, monthly_salary:0, hourly_rate:0, notes:'',
      license, branch_id:targetBranchId, created_at:now,
      created_by:userId, created_by_name:username,
    };
    const inserted = await col.insertOne(worker,{maxTimeMS:2500});
    return res.status(201).json({status:true,data:{...worker,_id:String(inserted.insertedId),branch_id:String(targetBranchId)},message:'Vendeur enregistré.'});
  } catch (e) { sendError(res,e); }
});

router.post('/workers/:id/delete', async (req,res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({status:false,message:'Invalid worker ID.'});
    const {license,username}=req.hrContext;
    const col=await collection('hr_workers');
    const result=await col.updateOne({_id:new ObjectId(req.params.id),license,...(await branchScope(req)),deleted:{$ne:true}},{$set:{active:false,deleted:true,deleted_at:new Date(),deleted_by_name:username,updated_at:new Date()}});
    if (!result.matchedCount) return res.status(404).json({status:false,message:'Employee not found or already deleted.'});
    res.json({status:true,message:'Employee removed from the active list. Payroll history has been preserved.'});
  } catch(e) { sendError(res,e); }
});
router.get('/transactions', async (req,res) => {
  try {
    const q={license:req.hrContext.license,...(await branchScope(req))};
    if(req.query.worker_id){if(!ObjectId.isValid(req.query.worker_id))return res.status(400).json({status:false,message:'Invalid worker ID.'});q.worker_id=new ObjectId(req.query.worker_id);}
    if(req.query.period)q.period=String(req.query.period).slice(0,7);
    const rows=await (await collection('hr_transactions')).find(q).sort({date:-1,created_at:-1}).limit(5000).toArray();
    res.json({status:true,data:rows.map(t=>({...t,_id:String(t._id),worker_id:String(t.worker_id)}))});
  } catch(e) { sendError(res,e); }
});
router.post('/transactions', async (req,res) => {
  try {
    const {license,branchId,username,userId}=req.hrContext,b=req.body||{};
    if(!ObjectId.isValid(String(b.worker_id||'')))return res.status(400).json({status:false,message:'Select a valid worker.'});
    const workerId=new ObjectId(String(b.worker_id)), worker=await (await collection('hr_workers')).findOne({_id:workerId,license,...(await branchScope(req)),active:{$ne:false}});
    if(!worker)return res.status(404).json({status:false,message:'Active worker not found.'});
    const type=String(b.type||'');
    if(!['salary_payment','advance','overtime','prime_weekly','prime_monthly','adjustment'].includes(type))return res.status(400).json({status:false,message:'Invalid transaction type.'});
    const d=dateValue(b.date), period=payrollPeriod(b.period, d);
    let value;
    if(type==='overtime') {
      const hours=amount(b.hours,'Overtime hours'), rate=amount(b.hourly_rate===undefined?worker.hourly_rate:b.hourly_rate,'Hourly rate');
      if(hours<=0)return res.status(400).json({status:false,message:'Overtime hours must be greater than zero.'});
      value={hours,hourly_rate:rate,amount:amount(hours*rate,'Overtime amount')};
    } else value={amount:amount(b.amount,'Amount')};
    if(value.amount<=0)return res.status(400).json({status:false,message:'Amount must be greater than zero.'});
    if (type === 'salary_payment' || type === 'advance') {
      // Prevent both advances and salary payments from exceeding the unpaid balance.
      const existing = await (await collection('hr_transactions'))
        .find({ license, ...(await branchScope(req)), worker_id: workerId, period, cancelled_at: { $exists: false }, is_cancelled: { $ne: true }, type: { $in: ['salary_payment', 'advance', 'overtime', 'prime_weekly', 'prime_monthly', 'adjustment'] } })
        .toArray();
      const advances = existing.filter(t => t.type === 'advance').reduce((sum, t) => sum + Number(t.amount || 0), 0);
      const paid = existing.filter(t => t.type === 'salary_payment').reduce((sum, t) => sum + Number(t.amount || 0), 0);
      const overtime = existing.filter(t => t.type === 'overtime').reduce((sum, t) => sum + Number(t.amount || 0), 0);
      const adjustments = existing.filter(t => t.type === 'adjustment').reduce((sum, t) => sum + Number(t.amount || 0), 0);
      const gross = Math.max(0, Number(worker.monthly_salary || 0) + overtime + adjustments);
      const remaining = Math.max(0, gross - advances - paid);
      if (value.amount > remaining) {
        return res.status(400).json({
          status: false,
          message: (type === 'advance' ? 'Advance' : 'Payment') + ' exceeds the remaining salary balance of ' + remaining.toFixed(2) + ' DA.'
        });
      }
    }
    const doc={worker_id:workerId,worker_name:worker.name,type,...value,date:d,period,method:String(b.method||'cash'),reference:String(b.reference||'').trim(),notes:String(b.notes||'').trim(),license,branch_id:branchId,created_at:new Date(),created_by:userId,created_by_name:username};
    const result=await (await collection('hr_transactions')).insertOne(doc);
    res.status(201).json({status:true,data:{...doc,_id:String(result.insertedId),worker_id:String(workerId)},message:'Transaction recorded.'});
  } catch(e) { sendError(res,e); }
});
router.post('/transactions/:id/delete', async (req,res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({status:false,message:'Invalid transaction ID.'});
    const col=await collection('hr_transactions');
    const result=await col.deleteOne({
      _id:new ObjectId(req.params.id),
      license:req.hrContext.license,...(await branchScope(req)),
      type:{$in:['salary_payment','advance']}
    });
    if (!result.deletedCount) {
      const existing=await col.findOne({_id:new ObjectId(req.params.id),license:req.hrContext.license,...(await branchScope(req))});
      if (!existing) return res.status(404).json({status:false,message:'Payroll transaction not found.'});
      return res.status(400).json({status:false,message:'Only salary payments and advances can be deleted here.'});
    }
    res.json({status:true,message:'Payroll transaction deleted. Payroll and cash closing totals are recalculated from the remaining records.'});
  } catch(e) { sendError(res,e); }
});

router.post('/transactions/:id/cancel', async (req,res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({status:false,message:'Invalid transaction ID.'});
    const {license,username,userId}=req.hrContext;
    const col=await collection('hr_transactions');
    const now=new Date();
    const result=await col.updateOne(
      {_id:new ObjectId(req.params.id),license,...(await branchScope(req)),type:'salary_payment',cancelled_at:{$exists:false},is_cancelled:{$ne:true}},
      {$set:{cancelled_at:now,cancelled_by:userId,cancelled_by_name:username,cancellation_note:String((req.body||{}).reason||'').trim(),updated_at:now}}
    );
    if (!result.matchedCount) {
      const existing=await col.findOne({_id:new ObjectId(req.params.id),license,...(await branchScope(req))});
      if (!existing) return res.status(404).json({status:false,message:'Salary payment not found.'});
      if (existing.type!=='salary_payment') return res.status(400).json({status:false,message:'Only salary payments can be cancelled here.'});
      return res.status(409).json({status:false,message:'This salary payment is already cancelled.'});
    }
    res.json({status:true,message:'Salary payment cancelled. Payroll and cash closing totals have been recalculated.'});
  } catch(e) { sendError(res,e); }
});

router.get('/payroll/:period', async (req,res) => {
  try {
    const period=String(req.params.period||'');
    if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(period))return res.status(400).json({status:false,message:'Period must use a valid YYYY-MM month.'});
    const {license}=req.hrContext;
    const [workers,tx]=await Promise.all([
      (await collection('hr_workers')).find({license,...(await branchScope(req)),active:{$ne:false},deleted:{$ne:true}}).toArray(),
      (await collection('hr_transactions')).find({license,...(await branchScope(req)),period,cancelled_at:{$exists:false},is_cancelled:{$ne:true}}).toArray()
    ]);
    const rows=workers.map(w=>{
      const entries=tx.filter(t=>String(t.worker_id)===String(w._id) && !t.cancelled_at && t.is_cancelled!==true);
      const advances=entries.filter(t=>t.type==='advance').reduce((s,t)=>s+t.amount,0);
      const overtime=entries.filter(t=>t.type==='overtime').reduce((s,t)=>s+t.amount,0);
      const weekly_primes=entries.filter(t=>t.type==='prime_weekly').reduce((s,t)=>s+t.amount,0);
      const monthly_primes=entries.filter(t=>t.type==='prime_monthly').reduce((s,t)=>s+t.amount,0);
      const primes=weekly_primes+monthly_primes;
      const adjustments=entries.filter(t=>t.type==='adjustment').reduce((s,t)=>s+t.amount,0);
      const paid=entries.filter(t=>t.type==='salary_payment').reduce((s,t)=>s+t.amount,0);
      const gross=Math.max(0,Number(w.monthly_salary||0)+overtime+adjustments);
      return {_id:String(w._id),name:w.name,monthly_salary:Number(w.monthly_salary||0),overtime,weekly_primes,monthly_primes,primes,adjustments,advances,paid,gross,remaining:Math.max(0,gross-advances-paid)};
    });
    res.json({status:true,data:rows});
  } catch(e) { sendError(res,e); }
});
module.exports=router;
