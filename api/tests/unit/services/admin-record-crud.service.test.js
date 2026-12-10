'use strict';
const {ObjectId}=require('mongodb');
jest.mock('../../../src/models/base.model',()=>({license:null,currentBranch:null,getDb:jest.fn()}));
jest.mock('bcryptjs',()=>({hash:jest.fn(async value=>'hashed:'+String(value).slice(0,8))}));
const BaseModel=require('../../../src/models/base.model');
const {persistAdminRecord}=require('../../../src/services/admin-record-crud.service');

function matches(doc,filter={}){
 for(const [key,value] of Object.entries(filter)){
  if(key==='$or'){if(!value.some(part=>matches(doc,part)))return false;continue;}
  if(key==='$and'){if(!value.every(part=>matches(doc,part)))return false;continue;}
  const actual=doc[key];
  if(value&&typeof value==='object'&&!Array.isArray(value)&&!(value instanceof ObjectId)){
   if('$exists'in value&&(actual!==undefined)!==value.$exists)return false;
   if('$ne'in value&&String(actual)===String(value.$ne))return false;
   if('$in'in value&&!value.$in.some(item=>String(item)===String(actual)))return false;
   continue;
  }
  if(String(actual)!==String(value))return false;
 }
 return true;
}
function makeDb(seed={}){
 const stores={branches:seed.branches||[],hr_workers:seed.hr_workers||[],users:seed.users||[]};
 const collection=name=>{
  const docs=stores[name]||(stores[name]=[]);
  return {
   findOne:async(filter)=>docs.find(doc=>matches(doc,filter))||null,
   find:filter=>{let rows=docs.filter(doc=>matches(doc,filter));return {project(){return this;},limit(n){rows=rows.slice(0,n);return this;},toArray:async()=>rows};},
   countDocuments:async filter=>docs.filter(doc=>matches(doc,filter)).length,
   insertOne:async record=>{const insertedId=new ObjectId();docs.push({...record,_id:insertedId});return {acknowledged:true,insertedId};},
   updateOne:async(filter,update)=>{const doc=docs.find(row=>matches(row,filter));if(!doc)return {acknowledged:true,matchedCount:0,modifiedCount:0};Object.assign(doc,update.$set||{});return {acknowledged:true,matchedCount:1,modifiedCount:1};}
  };
 };
 return {stores,collection};
}
const license=new ObjectId(),branchId=new ObjectId(),actorId=new ObjectId();
const actor={_id:actorId,license,role:'admin',username:'owner',plan:{name:'premium'}};
const branch={_id:branchId,license,branch_name:'Boutique test',logo:'store.png'};
const workerRequest=body=>({body,user:actor,hrContext:{license,branchId,userId:actorId,username:'owner'}});
describe('isolated admin record persistence',()=>{
 let database;
 beforeEach(()=>{database=makeDb({branches:[{...branch}]});BaseModel.getDb.mockResolvedValue(database);});
 test('creates then edits a vendor in place and confirms each database read',async()=>{
  const created=await persistAdminRecord(workerRequest({name:'Vendeur A',phone:'0550',active:true}),'vendor');
  expect(created._id).toBeTruthy();
  expect(database.stores.hr_workers).toHaveLength(1);
  const updated=await persistAdminRecord(workerRequest({name:'Vendeur B',phone:'0551',active:true}),'vendor',created._id);
  expect(updated._id).toBe(created._id);
  expect(updated.name).toBe('Vendeur B');
  expect(database.stores.hr_workers).toHaveLength(1);
 });
 test('creates then edits an employee without replacing payroll history or identity',async()=>{
  const created=await persistAdminRecord(workerRequest({name:'Employé A',monthly_salary:42000,hourly_rate:200,start_date:'2026-12-01',active:true}),'employee');
  database.stores.hr_workers[0].payroll_history=[{period:'2026-11',paid:42000}];
  const updated=await persistAdminRecord(workerRequest({name:'Employé B',monthly_salary:45000,hourly_rate:210,start_date:'2026-12-01',active:true}),'employee',created._id);
  expect(updated._id).toBe(created._id);
  expect(updated.name).toBe('Employé B');
  expect(database.stores.hr_workers).toHaveLength(1);
  expect(database.stores.hr_workers[0].payroll_history).toEqual([{period:'2026-11',paid:42000}]);
 });
 test('creates user with branch membership and hashed credentials',async()=>{
  const req={user:actor,tenantContext:{licenseId:license,branchId},body:{username:'cashier1',firstname:'Sara',lastname:'Ali',email:'sara@example.com',password:'secret123',role:'cashier',activate:true,branch_id:String(branchId)}};
  const saved=await persistAdminRecord(req,'user');
  expect(saved._id).toBeTruthy();
  expect(saved.branch_id).toBe(String(branchId));
  expect(saved.password).toBeUndefined();
  expect(database.stores.users[0].password).toMatch(/^hashed:/);
  expect(database.stores.users[0].access.sales.write).toBe(true);
 });
 test('edits a user while preserving existing access and branch assignments when omitted',async()=>{
  const userId=new ObjectId(),existing={_id:userId,license,username:'cashier1',email:'old@example.com',access:{sales:{read:true,write:true}},branch_id:branchId,branch:branchId,branch_access:[{branch_id:branchId,branch_name:'Boutique test'}]};
  database.stores.users.push(existing);
  const req={user:actor,tenantContext:{licenseId:license},body:{username:'cashier1',firstname:'Sara',lastname:'Ali',email:'new@example.com',role:'cashier',activate:true}};
  const saved=await persistAdminRecord(req,'user',String(userId));
  expect(saved._id).toBe(String(userId));
  expect(saved.email).toBe('new@example.com');
  expect(database.stores.users[0].access).toEqual(existing.access);
  expect(database.stores.users[0].branch_access).toEqual(existing.branch_access);
 });
 test('rebuilds permission grants when an existing user changes role',async()=>{
  const userId=new ObjectId(),existing={_id:userId,license,username:'cashier1',email:'sara@example.com',role:'cashier',usertype:'cashier',access:{sales:{read:true,write:true,delete:false}},access_overrides:{sales:{write:true}}};
  database.stores.users.push(existing);
  const req={user:actor,tenantContext:{licenseId:license},body:{username:'cashier1',firstname:'Sara',lastname:'Ali',email:'sara@example.com',role:'admin',activate:true}};
  const saved=await persistAdminRecord(req,'user',String(userId));
  expect(saved.role).toBe('admin');
  expect(database.stores.users[0].access.dashboard.write).toBe(true);
  expect(database.stores.users[0].access.user.write).toBe(true);
  expect(database.stores.users[0].access_overrides).toEqual(existing.access_overrides);
 });
 test('rejects duplicate usernames and emails without inserting',async()=>{
  database.stores.users.push({_id:new ObjectId(),license,username:'taken',email:'taken@example.com'});
  const req={user:actor,tenantContext:{licenseId:license,branchId},body:{username:'taken',firstname:'Sara',lastname:'Ali',email:'new@example.com',password:'secret123'}};
  await expect(persistAdminRecord(req,'user')).rejects.toThrow('identifiant est déjà utilisé');
  expect(database.stores.users).toHaveLength(1);
 });
});
