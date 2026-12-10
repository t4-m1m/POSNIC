'use strict';
jest.mock('../../../src/middleware/auth', () => ({ protect: (req, res, next) => next() }));
jest.mock('../../../src/models/base.model', () => ({ license: null, currentBranch: null, getDb: jest.fn() }));
jest.mock('../../../src/controllers/users.controller', () => ({ checkPermission: jest.fn(() => true) }));
jest.mock('bcryptjs', () => ({ hash: jest.fn(async value => 'hashed:' + value) }));

const { ObjectId } = require('mongodb');
const router = require('../../../src/routes/admin-save-v2.routes');
const userController = require('../../../src/controllers/users.controller');
const BaseModel = require('../../../src/models/base.model');

function equal(a, b) { return String(a) === String(b); }
function matches(doc, filter = {}) {
  return Object.entries(filter).every(([key, value]) => {
    if (key === '$or') return value.some(part => matches(doc, part));
    if (key === '$and') return value.every(part => matches(doc, part));
    const actual = doc[key];
    if (value && typeof value === 'object' && !(value instanceof ObjectId) && !Array.isArray(value)) {
      if ('$exists' in value && (actual !== undefined) !== value.$exists) return false;
      if ('$ne' in value && equal(actual, value.$ne)) return false;
      if ('$in' in value && !value.$in.some(item => equal(actual, item))) return false;
      if ('$regex' in value && !(new RegExp(value.$regex, value.$options || '')).test(String(actual ?? ''))) return false;
      return true;
    }
    return equal(actual, value);
  });
}
function makeDb() {
  const stores = { branches: [], hr_workers: [], users: [] };
  const collection = name => {
    const rows = stores[name] || (stores[name] = []);
    return {
      findOne: async (filter, options) => {
        const row = rows.find(doc => matches(doc, filter)) || null;
        if (!row || !options?.projection) return row;
        const result = { ...row };
        for (const [key, value] of Object.entries(options.projection)) if (value === 0) delete result[key];
        return result;
      },
      find: filter => {
        let found = rows.filter(doc => matches(doc, filter));
        const cursor = {
          limit(n) { found = found.slice(0, n); return this; },
          project() { return this; },
          maxTimeMS() { return this; },
          toArray: async () => found,
        };
        return cursor;
      },
      countDocuments: async filter => rows.filter(doc => matches(doc, filter)).length,
      insertOne: async doc => {
        const insertedId = new ObjectId();
        rows.push({ ...doc, _id: insertedId });
        return { acknowledged: true, insertedId };
      },
      updateOne: async (filter, update) => {
        const row = rows.find(doc => matches(doc, filter));
        if (!row) return { acknowledged: true, matchedCount: 0, modifiedCount: 0 };
        Object.assign(row, update.$set || {});
        for (const [key, value] of Object.entries(update.$addToSet || {})) {
          row[key] = Array.isArray(row[key]) ? row[key] : [];
          if (!row[key].some(item => JSON.stringify(item) === JSON.stringify(value))) row[key].push(value);
        }
        return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
      },
    };
  };
  return { stores, collection };
}
const license = new ObjectId();
const branchId = new ObjectId();
const admin = { _id: new ObjectId(), username: 'owner', role: 'admin', license };
function response() {
  return { statusCode: 200, payload: null, status(code) { this.statusCode = code; return this; }, json(payload) { this.payload = payload; return this; } };
}
function handler() { return router.stack.find(layer => layer.route?.path === '/:kind' && layer.route.methods.post).route.stack[0].handle; }
function request(db, kind, body) {
  return {
    params: { kind }, body, user: admin, db,
    tenantContext: { licenseId: license, branchId },
  };
}
describe('independent admin-save-v2 direct persistence path', () => {
  let db;
  beforeEach(() => {
    jest.clearAllMocks();
    db = makeDb();
    db.stores.branches.push({ _id: branchId, license, branch_name: 'Boutique test' });
  });
  test('creates and updates vendors without replacing their Mongo identity', async () => {
    const kind = 'vendor';
    const run = handler();
    const createBody = kind === 'vendor'
      ? { name: 'Vendeur A', phone: '0550', active: true }
      : { name: 'Employé A', monthly_salary: 42000, hourly_rate: 200, start_date: '2026-12-01', active: true };
    const createdResponse = response();
    await run(request(db, kind, createBody), createdResponse);
    expect(createdResponse.statusCode).toBe(201);
    expect(createdResponse.payload.success).toBe(true);
    const id = createdResponse.payload.id;
    expect(id).toBeTruthy();
    const updateBody = kind === 'vendor'
      ? { ...createBody, id, name: 'Vendeur B' }
      : { ...createBody, id, name: 'Employé B', monthly_salary: 45000 };
    const updatedResponse = response();
    await run(request(db, kind, updateBody), updatedResponse);
    expect(updatedResponse.statusCode).toBe(200);
    expect(updatedResponse.payload.data._id).toBe(id);
    expect(updatedResponse.payload.data.name).toBe(kind === 'vendor' ? 'Vendeur B' : 'Employé B');
    expect(db.stores.hr_workers).toHaveLength(1);
  });
  test('rejects duplicate vendor names without inserting another row', async () => {
    db.stores.hr_workers.push({ _id:new ObjectId(), license, branch_id:branchId, name:'Vendeur Existant', deleted:false });
    const res=response();
    await handler()(request(db,'vendor',{name:'vendeur existant',active:true}),res);
    expect(res.statusCode).toBe(409);
    expect(res.payload.success).toBe(false);
    expect(db.stores.hr_workers).toHaveLength(1);
  });
  test('allows a vendor to keep its own name while rejecting a collision on rename', async () => {
    const first={_id:new ObjectId(),license,branch_id:branchId,name:'Vendeur A',active:true};
    const second={_id:new ObjectId(),license,branch_id:branchId,name:'Vendeur B',active:true};
    db.stores.hr_workers.push(first,second);
    const same=response();
    await handler()(request(db,'vendor',{id:String(first._id),name:'Vendeur A',active:true}),same);
    expect(same.statusCode).toBe(200);
    const collision=response();
    await handler()(request(db,'vendor',{id:String(first._id),name:'Vendeur B',active:true}),collision);
    expect(collision.statusCode).toBe(409);
    expect(db.stores.hr_workers).toHaveLength(2);
  });
  test('uses the branch supplied by the settings form when session context is absent', async () => {
    const res = response();
    const req = { params:{kind:'vendor'}, body:{name:'Vendeur agence',active:true,branch_id:String(branchId)}, user:admin, db, tenantContext:{licenseId:license} };
    await handler()(req,res);
    expect(res.statusCode).toBe(201);
    expect(String(db.stores.hr_workers[0].branch_id)).toBe(String(branchId));
  });
  test('creates and updates employees through the same confirmed persistence endpoint', async () => {
    const created = response();
    await handler()(request(db,'employee',{name:'Employé A',monthly_salary:42000,hourly_rate:200,start_date:'2026-12-01',active:true}),created);
    expect(created.statusCode).toBe(201);
    expect(created.payload.success).toBe(true);
    const id = created.payload.data._id;
    const updated = response();
    await handler()(request(db,'employee',{id,name:'Employé B',monthly_salary:45000,hourly_rate:210,start_date:'2026-12-01',active:true}),updated);
    expect(updated.statusCode).toBe(200);
    expect(updated.payload.data._id).toBe(id);
    expect(updated.payload.data.name).toBe('Employé B');
    expect(updated.payload.data.monthly_salary).toBe(45000);
    expect(updated.payload.data.hourly_rate).toBe(210);
    expect(db.stores.hr_workers).toHaveLength(1);
  });
  test('falls back to the tenant BaseModel database when request middleware has no req.db', async () => {
    BaseModel.getDb.mockResolvedValue(db);
    const req = request(db,'vendor',{name:'Vendeur sans req.db',active:true});
    delete req.db;
    const res = response();
    await handler()(req,res);
    expect(res.statusCode).toBe(201);
    expect(res.payload.data.name).toBe('Vendeur sans req.db');
    expect(BaseModel.getDb).toHaveBeenCalledTimes(1);
  });
  test('creates a user with a hashed password and branch membership', async () => {
    const res = response();
    await handler()(request(db, 'user', {
      username: 'cashier1', firstname: 'Sara', lastname: 'Ali',
      email: 'sara@example.com', password: 'secret123', role: 'cashier',
      activate: true, branch_id: String(branchId),
    }), res);
    expect(res.statusCode).toBe(201);
    expect(res.payload.success).toBe(true);
    expect(res.payload.data._id).toBeTruthy();
    expect(res.payload.data.password).toBeUndefined();
    expect(db.stores.users[0].password).toBe('hashed:c2VjcmV0MTIz');
  });
  test('updates a user in place and preserves existing permissions when branch data is omitted', async () => {
    const id = new ObjectId();
    const access = { sales: { read: true, write: true } };
    const branchAccess = [{ branch_id: branchId, branch_name: 'Boutique test' }];
    db.stores.users.push({ _id: id, license, username: 'cashier1', email: 'old@example.com', access, branch_access: branchAccess });
    const res = response();
    await handler()(request(db, 'user', {
      id: String(id), username: 'cashier1', firstname: 'Sara', lastname: 'Ali',
      email: 'new@example.com', role: 'cashier', activate: true,
    }), res);
    expect(res.statusCode).toBe(200);
    expect(res.payload.data._id).toBe(String(id));
    expect(db.stores.users[0].access).toEqual(access);
    expect(db.stores.users[0].branch_access).toEqual(branchAccess);
  });

  test('rebuilds permission grants when an existing user role changes', async () => {
    const id = new ObjectId();
    db.stores.users.push({ _id:id, license, username:'cashier2', email:'cashier2@example.com', role:'cashier', usertype:'cashier', access:{sales:{read:true,write:true,delete:false}} });
    const res=response();
    await handler()(request(db,'user',{id:String(id),username:'cashier2',firstname:'Sara',lastname:'Ali',email:'cashier2@example.com',role:'admin',activate:true}),res);
    expect(res.statusCode).toBe(200);
    expect(db.stores.users[0].role).toBe('admin');
    expect(db.stores.users[0].access.dashboard).toEqual({read:true,write:true,delete:true});
    expect(db.stores.users[0].access.user).toEqual({read:true,write:true,delete:true});
    expect(db.stores.users[0].access_overrides).toEqual({});
  });
  test('rejects unauthorized saves before touching collections', async () => {
    userController.checkPermission.mockReturnValue(false);
    const res = response();
    await handler()({ ...request(db, 'user', {}), user: { ...admin, role: 'cashier' } }, res);
    expect(res.statusCode).toBe(403);
    expect(db.stores.users).toHaveLength(0);
  });
});
