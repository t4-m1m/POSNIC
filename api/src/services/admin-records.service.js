'use strict';
const { ObjectId } = require('mongodb');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const BaseModel = require('../models/base.model');

function fail(message,status=400){const error=new Error(message);error.status=status;throw error;}
function idOf(value){if(value instanceof ObjectId)return value;if(value&&typeof value==='object')value=value.$oid||value._id||value.id||value.branch_id;return value&&ObjectId.isValid(String(value))?new ObjectId(String(value)):null;}
function text(value,max=160){return String(value??'').trim().slice(0,max);}
function amount(value,label){const n=Number(value??0);if(!Number.isFinite(n)||n<0||n>1e12)fail(label+' invalide.');return Math.round((n+Number.EPSILON)*100)/100;}
function date(value,label){const d=value?new Date(value):new Date();if(!Number.isFinite(d.getTime()))fail(label+' invalide.');return d;}
function active(value){return ![false,'false',0,'0'].includes(value);}
async function db(req){
 // The authenticated request already carries the tenant-selected Mongo Db.
 // Re-initializing BaseModel here can open a second connection and lose the
 // request's tenant context; use that exact database for every CRUD operation.
 return req?.db || BaseModel.getDb();
}
async function tenantLicense(req){const user=req.user||{},license=idOf(req.tenantContext?.licenseId||req.hrContext?.license||req.session?.licenseId||user.license||user.license_id||BaseModel.license);if(!license)fail('Contexte boutique introuvable. Reconnectez-vous puis réessayez.',400);return license;}
async function branchContext(req,license,database){
 const user=req.user||{},body=req.body||{};
 let branchId=idOf(req.hrContext?.branchId||req.tenantContext?.branchId||req.session?.selectedBranchId||req.session?.branch_id||body.branch_id||user.branch_id||user.default_branch_id||user.branch?._id||user.branch_access?.[0]?.branch_id||BaseModel.currentBranch);
 const branches=database.collection('branches');
 if(!branchId){const choices=await branches.find({license},{maxTimeMS:2000}).project({_id:1}).limit(2).toArray();if(choices.length===1)branchId=choices[0]._id;else if(choices.length>1)fail('Sélectionnez une agence active avant d’enregistrer.',400);}
 const branch=branchId?await branches.findOne({_id:branchId,license},{maxTimeMS:2500}):null;
 if(branchId&&!branch)fail('Agence active introuvable dans cette boutique.',404);
 const count=branchId?await branches.countDocuments({license},{maxTimeMS:2000}):0;
 const scope=branchId?(count===1?{$or:[{branch_id:branchId},{branch_id:{$exists:false}}]}:{branch_id:branchId}):{branch_id:{$exists:false}};
 return {branchId,branch,branches,scope};
}
async function saveWorker(req,kind,database,license){
 const body=req.body||{},id=text(body.id,80),username=text(req.user?.username||req.user?.name||req.user?.email||'system',100),userId=idOf(req.user?._id);
 const {branchId,branch,branches,scope}=await branchContext(req,license,database);
 const workers=database.collection('hr_workers'),isVendor=kind==='vendor',name=text(body.name);
 if(!name)fail('Le nom complet est obligatoire.');
 const now=new Date();
 const fields=isVendor?{
  name,job_title:text(body.job_title||'Vendeur',80),phone:text(body.phone,60),
  badge_color:text(body.badge_color||'#2563eb',32),active:active(body.active),
  updated_at:now,updated_by_name:username,
 }:{
  name,job_title:text(body.job_title,80),phone:text(body.phone,60),
  monthly_salary:amount(body.monthly_salary,'Salaire mensuel'),
  hourly_rate:amount(body.hourly_rate,'Taux horaire'),
  start_date:date(body.start_date,'Date d’embauche'),active:active(body.active),
  notes:text(body.notes,2000),updated_at:now,updated_by_name:username,
 };
 if(id&&!id.startsWith('legacy-cashier:')){
  if(!ObjectId.isValid(id))fail('Identifiant '+(isVendor?'vendeur':'employé')+' invalide.');
  const filter={_id:new ObjectId(id),license,...scope,deleted:{$ne:true}};
  const result=await workers.updateOne(filter,{$set:fields},{maxTimeMS:4000});
  if(!(result.matchedCount??result.n??0))fail((isVendor?'Vendeur':'Employé')+' introuvable dans cette agence.',404);
  const saved=await workers.findOne(filter,{maxTimeMS:2500});
  if(!saved)fail('La fiche a été modifiée mais la relecture de confirmation a échoué.',503);
  return {...saved,_id:String(saved._id),...(saved.branch_id?{branch_id:String(saved.branch_id)}:{})};
 }
 const record={...fields,license,...(branchId?{branch_id:branchId}:{}),
  ...(isVendor?{monthly_salary:0,hourly_rate:0,notes:'',start_date:now}:{}),
  created_at:now,created_by:userId,created_by_name:username};
 if(id.startsWith('legacy-cashier:')){
  if(!isVendor||!branch)fail('Vendeur historique introuvable.',404);
  let oldName;try{oldName=decodeURIComponent(id.slice('legacy-cashier:'.length)).trim();}catch(_){fail('Identifiant vendeur historique invalide.');}
  const names=Array.isArray(branch.cashier_names)?branch.cashier_names.map(v=>String(v||'').trim()).filter(Boolean):[];
  const index=names.findIndex(v=>v.toLocaleLowerCase('fr')===oldName.toLocaleLowerCase('fr'));
  if(index<0)fail('Vendeur historique introuvable.',404);
  const inserted=await workers.insertOne(record,{maxTimeMS:4000});
  if(!inserted.insertedId)fail('La base n’a pas confirmé la création du vendeur.',503);
  names.splice(index,1);
  await branches.updateOne({_id:branchId,license},{$set:{cashier_names:names,updated_at:now}},{maxTimeMS:2500});
  return {...record,_id:String(inserted.insertedId),branch_id:String(branchId)};
 }
 const inserted=await workers.insertOne(record,{maxTimeMS:4000});
 if(!inserted.insertedId)fail('La base n’a pas confirmé la création de la fiche.',503);
 const saved=await workers.findOne({_id:inserted.insertedId,license,...scope},{maxTimeMS:4000});
 if(!saved)fail('La fiche a été envoyée mais sa relecture de confirmation a échoué. Réessayez sans créer de doublon.',503);
 return {...saved,_id:String(saved._id),...(saved.branch_id?{branch_id:String(saved.branch_id)}:{})};
}
async function saveUser(req,database,license){
 const body=req.body||{},id=text(body.id,80),user=req.user||{};
 if(id&&!ObjectId.isValid(id))fail('Identifiant utilisateur invalide.');
 const username=text(body.username||body.name,30),firstname=text(body.firstname,40),lastname=text(body.lastname,40),email=text(body.email,160).toLowerCase();
 const roleInput=text(body.role||body.usertype||'cashier',40).toLowerCase(),role=['admin','manager','cashier','staff'].includes(roleInput)?roleInput:'cashier';
 const enabled=body.activate!==undefined?[true,'true',1,'1','on'].includes(body.activate):String(body.user_status||'active').toLowerCase()==='active';
 const password=typeof body.password==='string'?body.password.trim():'';
 if(!/^[a-zA-Z0-9_-]{3,30}$/.test(username))fail('Identifiant invalide : 3 à 30 lettres, chiffres, tirets ou underscores.');
 if(firstname.length<3)fail('Le prénom doit contenir au moins 3 caractères.');
 if(lastname.length>40)fail('Le nom de famille ne peut pas dépasser 40 caractères.');
 if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))fail('Adresse e-mail invalide.');
 if(!id&&(password.length<6||password.length>72))fail('Un mot de passe de 6 caractères minimum est obligatoire pour créer un compte.');
 if(password&&(password.length<6||password.length>72))fail('Le mot de passe doit contenir entre 6 et 72 caractères.');
 const users=database.collection('users'),branches=database.collection('branches'),userId=id?idOf(id):null;
 const branchInput=Array.isArray(body.branch_data)?body.branch_data:[];
 let branchIds=branchInput.map(row=>idOf(row?.branch_id||row?.id)).filter(Boolean);
 if(!branchIds.length&&body.branch_id){const branchId=idOf(body.branch_id);if(branchId)branchIds=[branchId];}
 if(!branchIds.length&&!id){const fallback=idOf(req.tenantContext?.branchId||req.session?.selectedBranchId||req.session?.branch_id||user.branch_id||user.default_branch_id||user.branch?._id||user.branch_access?.[0]?.branch_id||BaseModel.currentBranch);if(fallback)branchIds=[fallback];}
 let branchDocs=[];
 if(branchIds.length){branchIds=[...new Map(branchIds.map(value=>[String(value),value])).values()];branchDocs=await branches.find({_id:{$in:branchIds},license},{maxTimeMS:2500}).toArray();if(branchDocs.length!==branchIds.length)fail('Une agence sélectionnée est introuvable dans cette boutique.',400);}
 else if(!id){branchDocs=await branches.find({license},{maxTimeMS:2500}).limit(2).toArray();if(branchDocs.length!==1)fail(branchDocs.length?'Sélectionnez une agence avant de créer cet utilisateur.':'Aucune agence trouvée pour cette boutique.',400);branchIds=[branchDocs[0]._id];}
 const duplicate=await users.findOne({license,$or:[{username},{user_name:username},{email}],...(userId?{_id:{$ne:userId}}:{})},{projection:{_id:1,email:1},maxTimeMS:2000});
 if(duplicate)fail(duplicate.email===email?'Cette adresse e-mail est déjà utilisée.':'Cet identifiant est déjà utilisé.',409);
 const now=new Date(),actor=text(user.username||user.name||user.email||'system',100);
 const fields={name:[firstname,lastname].filter(Boolean).join(' '),username,user_name:username,firstname,lastname,email,usertype:role,role,activate:enabled,isActive:enabled,status:enabled?'active':'inactive',updated_date:now,updated_by:actor};
 if(branchDocs.length){const accessRows=branchDocs.map(branch=>({branch_id:branch._id,branch_name:String(branch.branch_name||'Boutique'),branch_image:String(branch.logo||'store.png')}));fields.branch_id=branchDocs[0]._id;fields.branch=branchDocs[0]._id;fields.branch_access=accessRows;fields.printing_design=branchDocs.map(branch=>({branch_id:branch._id,printing_design:branch.print_type!==undefined?true:'standard',printing_max_char:branch.print_character!==undefined?true:'default',printing_size:branch.print_size!==undefined?true:'receipt_medium'}));}
 if(password){fields.password=await bcrypt.hash(Buffer.from(password).toString('base64'),10);fields.passwordChangedAt=new Date(Date.now()-1000);}
 let saved;
 if(userId){
  const filter={_id:userId,license};
  const result=await users.updateOne(filter,{$set:fields},{maxTimeMS:4000});
  if(!(result.matchedCount??result.n??0))fail('Utilisateur introuvable dans cette boutique.',404);
  saved=await users.findOne(filter,{projection:{password:0,userkey:0,apikey:0},maxTimeMS:2500});
  if(!saved)fail('La fiche utilisateur a été modifiée mais la relecture de confirmation a échoué.',503);
 }else{
  const names=['dashboard','sales','receiving','customer','supplier','category','item','expense','branch','report','user'],access={};
  for(const key of names){const allow=role==='admin'||(role==='manager'&&!['branch','user'].includes(key));access[key]={read:allow,write:allow,delete:allow};}
  if(role==='cashier'||role==='staff'){access.dashboard={read:true,write:false,delete:false};access.sales={read:true,write:true,delete:false};access.customer={read:true,write:true,delete:false};access.item={read:true,write:false,delete:false};}
  access.extensions={read:false,write:false,manage:false};access.pos={};
  const record={...fields,license,access,access_overrides:{},role_id:null,registers:[],plan:user.plan||{name:'premium',max_sales:'unlimited'},image:'',phone:'',apikey:'',register_status:'Closed',created_date:now,created_by:actor,userkey:await bcrypt.hash(crypto.randomBytes(32).toString('hex'),10)};
  const inserted=await users.insertOne(record,{maxTimeMS:4000});
  if(!inserted.insertedId)fail('La base n’a pas confirmé la création du compte.',503);
  saved=await users.findOne({_id:inserted.insertedId,license},{projection:{password:0,userkey:0,apikey:0},maxTimeMS:4000});
  if(!saved)fail('Le compte a été envoyé mais sa relecture de confirmation a échoué. Réessayez sans créer de doublon.',503);
 }
 if(branchDocs.length&&saved?._id){Promise.all(branchDocs.map(branch=>branches.updateOne({_id:branch._id,license},{$addToSet:{user_access:{user_id:saved._id,user_name:username,user_image:saved.image||''}}},{maxTimeMS:1500}))).catch(error=>console.warn('[admin-records] branch mirror:',error.message));}
 const output={...saved,_id:String(saved._id),...(saved.branch_id?{branch_id:String(saved.branch_id)}:{}),...(saved.branch?{branch:String(saved.branch)}:{})};
 delete output.password;delete output.userkey;delete output.apikey;
 return output;
}
async function saveAdminRecord(req,kind){
 const resource=String(kind||'').toLowerCase();
 if(!['vendor','employee','user'].includes(resource))fail('Type de fiche administrative invalide.',404);
 const database=await db(req),license=await tenantLicense(req);
 return resource==='user'?saveUser(req,database,license):saveWorker(req,resource,database,license);
}
module.exports={saveAdminRecord};
