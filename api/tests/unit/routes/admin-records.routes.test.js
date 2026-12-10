'use strict';
jest.mock('../../../src/middleware/auth',()=>({protect:(req,res,next)=>next()}));
jest.mock('../../../src/models/base.model',()=>({
  license:'507f1f77bcf86cd799439011',
  currentBranch:'507f1f77bcf86cd799439012',
  getDb:jest.fn(async()=>({collection:jest.fn(()=>({find:()=>({project:()=>({limit:()=>({toArray:async()=>[{_id:'507f1f77bcf86cd799439012'}]})})})}))}))
}));
jest.mock('../../../src/controllers/users.controller',()=>({checkPermission:jest.fn(()=>true)}));
jest.mock('../../../src/services/admin-records.service',()=>({
  saveAdminVendor:jest.fn(async()=>({_id:'507f1f77bcf86cd799439021',name:'Vendor'})),
  saveAdminEmployee:jest.fn(async()=>({_id:'507f1f77bcf86cd799439022',name:'Employee'})),
  saveAdminUser:jest.fn(async()=>({_id:'507f1f77bcf86cd799439023',username:'user'}))
}));
const router=require('../../../src/routes/admin-records.routes');
const makeResponse=()=>({statusCode:200,payload:null,status(code){this.statusCode=code;return this;},json(payload){this.payload=payload;return this;}});
const routes=()=>router.stack.filter(layer=>layer.route).map(layer=>layer.route);
const admin={_id:'507f1f77bcf86cd799439030',license:'507f1f77bcf86cd799439011',role:'admin'};
describe('unified admin record API',()=>{
 beforeEach(()=>jest.clearAllMocks());
 test.each(['vendor','employee','user'])('creates %s through the same acknowledged route',async kind=>{
  const route=routes().find(r=>r.path==='/:kind'&&r.methods.post),res=makeResponse();
  await route.stack[0].handle({params:{kind},body:{name:'New record'},user:admin},res);
  expect(res.statusCode).toBe(201);
  expect(res.payload.success).toBe(true);
  expect(res.payload.data._id).toBeTruthy();
 });
 test.each(['vendor','employee','user'])('updates %s by immutable ID',async kind=>{
  const route=routes().find(r=>r.path==='/:kind/:id'&&r.methods.put),res=makeResponse();
  await route.stack[0].handle({params:{kind,id:'507f1f77bcf86cd799439040'},body:{name:'Updated'},user:admin},res);
  expect(res.statusCode).toBe(200);
  expect(res.payload.success).toBe(true);
 });
 test('rejects unknown resource types without writing',async()=>{
  const route=routes().find(r=>r.path==='/:kind'&&r.methods.post),res=makeResponse();
  await route.stack[0].handle({params:{kind:'supplier'},body:{},user:admin},res);
  expect(res.statusCode).toBe(404);
 });
 test('rejects unauthorized users',async()=>{
  const userController=require('../../../src/controllers/users.controller');
  userController.checkPermission.mockReturnValue(false);
  const route=routes().find(r=>r.path==='/:kind'&&r.methods.post),res=makeResponse();
  await route.stack[0].handle({params:{kind:'user'},body:{},user:{role:'cashier'}},res);
  expect(res.statusCode).toBe(403);
 });
});
