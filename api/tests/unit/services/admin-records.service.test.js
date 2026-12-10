'use strict';
const {ObjectId}=require('mongodb');
jest.mock('../../../src/models/base.model',()=>({license:null,currentBranch:null,getDb:jest.fn()}));
const BaseModel=require('../../../src/models/base.model');
const {saveAdminRecord}=require('../../../src/services/admin-records.service');

function matches(doc,filter={}){
 for(const [key,value] of Object.entries(filter)){
  if(key==='$or'){if(!value.some(part=>matches(doc,part)))return false;continue;}
  if(key==='$and'){if(!value.every(part=>matches(doc,part)))return false;continue;}
  const actual=doc[key];
  if(value&&typeof value==='object'&&!Array.isArray(value)&&!(value instanceof ObjectId)){
   if('$exists'in value){if((actual!==undefined)!==value.$exists)return false;}
   if('$ne'in value&&String(actual)===String(value.$ne))return false;
   if('$in'in value&&!value.$in.some(x=>String(x)===String(actual)))return false;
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
   find:filter=>{let result=docs.filter(doc=>matches(doc,filter));return {project(){return this;},limit(n){result=result.slice(0,n);return this;},toArray:async()=>result};},
   countDocuments:async filter=>docs.filter(doc=>matches(doc,filter)).length,
   insertOne:async record=>{const insertedId=new ObjectId();docs.push({...record,_id:insertedId});return {acknowledged:true,insertedId};},
   updateOne:async(filter,update)=>{const doc=docs.find(row=>matches(row,filter));if(!doc)return {acknowledged:true,matchedCount:0,modifiedCount:0};Object.assign(doc,update.$set||{});return {acknowledged:true,matchedCount:1,modifiedCount:1};},
   updateMany:async()=>({acknowledged:true,matchedCount:0,modifiedCount:0})
  };
 };
 return {stores,collection};
}
const license=new ObjectId(),branchId=new ObjectId(),actorId=new ObjectId();
const admin={_id:actorId,license,role:'admin',username:'owner'};
const branch={_id:branchId,license,branch_name:'Boutique test',logo:'store.png'};
function hrReq(body={}){return {body,user:admin,hrContext:{license,branchId,userId:actorId,username:'owner'}};}
describe('admin-records direct persistence service',()=>{
 let database;
 beforeEach(()=>{database=makeDb({branches:[{...branch}]});BaseModel.getDb.mockResolvedValue(database);});
 test('creates and updates a vendor using acknowledged Mongo writes',async()=>{
  const created=await saveAdminRecord(hrReq({name:'Vendeur A',phone:'0550',active:true}),'vendor');
  expect(created._id).toBeTruthy();expect(database.stores.hr_workers[0].name).toBe('Vendeur A');
  const updated=await saveAdminRecord(hrReq({id:created._id,name:'Vendeur B',phone:'0551',active:true}),'vendor');
  expect(updated.name).toBe('Vendeur B');expect(database.stores.hr_workers).toHaveLength(1);
 });
 test('creates and updates an employee without replacing its record identity',async()=>{
  const created=await saveAdminRecord(hrReq({name:'Employé A',monthly_salary:42000,hourly_rate:200,start_date:'2026-12-01',active:true}),'employee');
  const updated=await saveAdminRecord(hrReq({id:created._id,name:'Employé B',monthly_salary:45000,hourly_rate:210,start_date:'2026-12-01',active:true}),'employee');
  expect(updated._id).toBe(created._id);expect(updated.name).toBe('Employé B');expect(database.stores.hr_workers).toHaveLength(1);
 });
 test('creates a user with branch membership and hashed credentials',async()=>{
  const req={user:admin,tenantContext:{licenseId:license,branchId},body:{username:'cashier1',firstname:'Sara',lastname:'Ali',email:'sara@example.com',password:'secret123',role:'cashier',activate:true,branch_id:String(branchId)}};
  const saved=await saveAdminRecord(req,'user');
  expect(saved._id).toBeTruthy();expect(saved.branch_id).toBe(String(branchId));expect(saved.password).toBeUndefined();
  expect(database.stores.users[0].password).not.toBe('secret123');
 });
 test('updates a user while preserving permissions and branch assignments when omitted',async()=>{
  const userId=new ObjectId(),existing={_id:userId,license,username:'cashier1',email:'old@example.com',access:{sales:{read:true,write:true}},branch_id:branchId,branch:branchId,branch_access:[{branch_id:branchId,branch_name:'Boutique test'}]};
  database.stores.users.push(existing);
  const req={user:admin,tenantContext:{licenseId:license},body:{id:String(userId),username:'cashier1',firstname:'Sara',lastname:'Ali',email:'new@example.com',role:'cashier',activate:true}};
  const saved=await saveAdminRecord(req,'user');
  expect(saved._id).toBe(String(userId));expect(saved.email).toBe('new@example.com');
  expect(database.stores.users[0].access).toEqual(existing.access);
  expect(database.stores.users[0].branch_access).toEqual(existing.branch_access);
 });
});
