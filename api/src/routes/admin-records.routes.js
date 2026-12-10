'use strict';
const express = require('express');
const { ObjectId } = require('mongodb');
const { protect } = require('../middleware/auth');
const BaseModel = require('../models/base.model');
const userController = require('../controllers/users.controller');
const { saveAdminVendor, saveAdminEmployee, saveAdminUser } = require('../services/admin-records.service');

const router = express.Router();
router.use(protect);
const idOf = value => {
  if (value instanceof ObjectId) return value;
  if (value && typeof value === 'object') value = value.$oid || value._id || value.id || value.branch_id;
  return value && ObjectId.isValid(String(value)) ? new ObjectId(String(value)) : null;
};
function isElevated(user = {}) {
  const values = [user.usertype,user.role?.name||user.role?.role||user.role,user.role_name,user.user_type,user.userType,user.type]
    .filter(v => v !== undefined && v !== null && v !== '')
    .map(v => String(v).trim().toLowerCase().replace(/[\s-]+/g,'_'));
  return [user.is_admin,user.isAdmin,user.is_super_admin,user.isSuperAdmin,user.admin,user.super_admin]
    .some(v => [true,'true',1,'1'].includes(v)) ||
    values.some(v => ['admin','administrator','owner','super_admin','superadmin','super_administrator','manager','store_manager'].includes(v));
}
function allowed(user,resource) {
  if (isElevated(user)) return true;
  try {
    if (resource === 'user') return userController.checkPermission('user','write',user) === true;
    return userController.checkPermission('hr','write',user) === true ||
      userController.checkPermission('user','write',user) === true;
  } catch (_) { return false; }
}
async function attachTenant(req) {
  const user=req.user||{};
  const license=idOf(req.tenantContext?.licenseId||req.session?.licenseId||user.license||user.license_id||BaseModel.license);
  if(!license) { const e=new Error('Contexte boutique introuvable. Reconnectez-vous puis réessayez.');e.status=400;throw e; }
  let branchId=idOf(req.session?.selectedBranchId||req.session?.branch_id||req.tenantContext?.branchId||
    req.body?.branch_id||user.branch_id||user.default_branch_id||user.branch?._id||user.branch_access?.[0]?.branch_id||BaseModel.currentBranch);
  if(!branchId) {
    const branches=await (await BaseModel.getDb()).collection('branches').find({license}).project({_id:1}).limit(2).toArray();
    if(branches.length===1)branchId=branches[0]._id;
  }
  req.tenantContext={...(req.tenantContext||{}),licenseId:license,branchId};
  req.hrContext={license,branchId,userId:user._id||null,username:String(user.username||user.name||user.email||'system')};
}
async function persist(req,res,kind,id) {
  try {
    if(!['vendor','employee','user'].includes(kind))return res.status(404).json({success:false,status:false,message:'Type de fiche inconnu.'});
    if(!allowed(req.user,kind))return res.status(403).json({success:false,status:false,message:'Accès refusé pour gérer cette fiche.'});
    if(kind!=='user') await attachTenant(req);
    else {
      const license=idOf(req.tenantContext?.licenseId||req.session?.licenseId||req.user?.license||req.user?.license_id||BaseModel.license);
      if(license)req.tenantContext={...(req.tenantContext||{}),licenseId:license};
    }
    req.body={...(req.body||{}),...(id?{id}: {})};
    const save=kind==='vendor'?saveAdminVendor:kind==='employee'?saveAdminEmployee:saveAdminUser;
    const record=await save(req);
    const recordId=String(record?._id||record?.id||'');
    if(!recordId)throw Object.assign(new Error('La base n’a pas retourné l’identifiant du document enregistré.'),{status:500});
    return res.status(id?200:201).json({success:true,status:true,id:recordId,data:record,message:id?'Fiche modifiée et confirmée en base.':'Fiche créée et confirmée en base.'});
  } catch(error) {
    console.error('[admin-records] persistence error:',{kind,id,message:error.message,stack:error.stack});
    return res.status(error.status||500).json({success:false,status:false,message:error.message||'Échec de sauvegarde.'});
  }
}
router.post('/:kind',(req,res)=>persist(req,res,String(req.params.kind||'').toLowerCase(),''));
router.put('/:kind/:id',(req,res)=>persist(req,res,String(req.params.kind||'').toLowerCase(),String(req.params.id||'')));
module.exports=router;
