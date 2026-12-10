'use strict';
jest.mock('../../../src/middleware/auth',()=>({protect:(req,res,next)=>next()}));
jest.mock('../../../src/models/base.model',()=>({
  license:'507f1f77bcf86cd799439011',
  currentBranch:'507f1f77bcf86cd799439012',
  getDb:jest.fn(async()=>({collection:jest.fn(()=>({find:()=>({project:()=>({limit:()=>({toArray:async()=>[{_id:'507f1f77bcf86cd799439012'}]})})})}))}))
}));
jest.mock('../../../src/controllers/users.controller',()=>({checkPermission:jest.fn(()=>true)}));
jest.mock('../../../src/services/admin-record-crud.service',()=>({
  persistAdminRecord:jest.fn(async(_req,kind)=>({_id:kind==='vendor'?'507f1f77bcf86cd799439021':kind==='employee'?'507f1f77bcf86cd799439022':'507f1f77bcf86cd799439023',name:kind}))
}));
const router=require('../../../src/routes/admin-record-crud.routes');
const {persistAdminRecord}=require('../../../src/services/admin-record-crud.service');
const response=()=>({statusCode:200,payload:null,status(code){this.statusCode=code;return this;},json(payload){this.payload=payload;return this;}});
const routes=()=>router.stack.filter(layer=>layer.route).map(layer=>layer.route);
const admin={_id:'507f1f77bcf86cd799439030',license:'507f1f77bcf86cd799439011',role:'admin'};
describe('admin record CRUD',()=>{
 beforeEach(()=>jest.clearAllMocks());
 test.each(['vendor','employee','user'])('creates %s with a server-confirmed ID',async kind=>{
  const route=routes().find(item=>item.path==='/:kind'&&item.methods.post),res=response();
  await route.stack[0].handle({params:{kind},body:{name:'New record'},user:admin,tenantContext:{licenseId:admin.license,branchId:'507f1f77bcf86cd799439012'}},res);
  expect(res.statusCode).toBe(201);
  expect(res.payload.success).toBe(true);
  expect(res.payload.data._id).toBeTruthy();
  expect(persistAdminRecord).toHaveBeenCalledWith(expect.any(Object),kind,'');
 });
 test.each(['vendor','employee','user'])('updates %s by immutable record ID',async kind=>{
  const id='507f1f77bcf86cd799439040',route=routes().find(item=>item.path==='/:kind/:id'&&item.methods.put),res=response();
  await route.stack[0].handle({params:{kind,id},body:{name:'Updated'},user:admin,tenantContext:{licenseId:admin.license,branchId:'507f1f77bcf86cd799439012'}},res);
  expect(res.statusCode).toBe(200);
  expect(res.payload.success).toBe(true);
  expect(persistAdminRecord).toHaveBeenCalledWith(expect.any(Object),kind,id);
 });
 test('rejects unknown record types',async()=>{
  const route=routes().find(item=>item.path==='/:kind'&&item.methods.post),res=response();
  await route.stack[0].handle({params:{kind:'supplier'},body:{},user:admin},res);
  expect(res.statusCode).toBe(404);
  expect(persistAdminRecord).not.toHaveBeenCalled();
 });
 test('rejects users without management permission',async()=>{
  const controller=require('../../../src/controllers/users.controller');
  controller.checkPermission.mockReturnValue(false);
  const route=routes().find(item=>item.path==='/:kind'&&item.methods.post),res=response();
  await route.stack[0].handle({params:{kind:'user'},body:{},user:{role:'cashier',license:admin.license}},res);
  expect(res.statusCode).toBe(403);
 });
});
