'use strict';

jest.mock('../../../src/models/base.model', () => ({
  getDb: jest.fn(),
  license: null,
  currentBranch: null,
}));
jest.mock('bcryptjs', () => ({ hash: jest.fn().mockResolvedValue('test-hash') }));

const { ObjectId } = require('mongodb');
const BaseModel = require('../../../src/models/base.model');
const { saveAdminVendor, saveAdminEmployee, saveAdminUser } = require('../../../src/services/admin-records.service');

const license = new ObjectId('64f9a1c2e3b4d5e6f7000099');
const branchId = new ObjectId('64f9a1c2e3b4d5e6f7000098');
const workerId = new ObjectId('64f9a1c2e3b4d5e6f7000097');
const userId = new ObjectId('64f9a1c2e3b4d5e6f7000096');
const branch = { _id: branchId, branch_name: 'Boutique', logo: 'store.png' };

function cursor(rows) {
  return { project: jest.fn().mockReturnThis(), limit: jest.fn().mockReturnThis(), toArray: jest.fn().mockResolvedValue(rows) };
}

describe('instant admin record persistence', () => {
  let db, workers, users, branches;

  beforeEach(() => {
    workers = {
      insertOne: jest.fn().mockResolvedValue({ insertedId: workerId }),
      findOneAndUpdate: jest.fn(),
    };
    users = {
      findOne: jest.fn().mockResolvedValue(null),
      insertOne: jest.fn().mockResolvedValue({ insertedId: userId }),
      findOneAndUpdate: jest.fn(),
    };
    branches = {
      findOne: jest.fn().mockResolvedValue(branch),
      find: jest.fn().mockReturnValue(cursor([branch])),
      updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 }),
    };
    db = { collection: jest.fn(name => ({ hr_workers: workers, users, branches }[name])) };
    BaseModel.getDb.mockResolvedValue(db);
  });

  test('creates a vendor with one insert and returns its database ID', async () => {
    const record = await saveAdminVendor({
      hrContext: { license, branchId, username: 'admin', userId },
      body: { name: 'Sara', phone: '0550000000', active: true },
    });
    expect(workers.insertOne).toHaveBeenCalledTimes(1);
    expect(record._id).toBe(String(workerId));
    expect(record).toMatchObject({ name: 'Sara', license, branch_id: String(branchId), monthly_salary: 0 });
  });

  test('updates an existing employee in place and leaves unrelated payroll fields untouched', async () => {
    const saved = { _id: workerId, name: 'Sara Updated', monthly_salary: 45000, payroll_history: [{ period: '2026-11', paid: 45000 }] };
    workers.findOneAndUpdate.mockResolvedValue({ value: saved });
    const record = await saveAdminEmployee({
      hrContext: { license, branchId, username: 'admin', userId },
      body: { id: String(workerId), name: 'Sara Updated', monthly_salary: 45000, hourly_rate: 0, start_date: '2026-12-01', active: true },
    });
    const update = workers.findOneAndUpdate.mock.calls[0][1].$set;
    expect(update).not.toHaveProperty('payroll_history');
    expect(workers.insertOne).not.toHaveBeenCalled();
    expect(record._id).toBe(String(workerId));
  });

  test('creates a user without using the legacy user model pipeline', async () => {
    const record = await saveAdminUser({
      user: { username: 'admin', plan: { name: 'premium' } },
      tenantContext: { licenseId: license, branchId },
      body: { username: 'cashier01', firstname: 'Sara', lastname: 'Amrani', email: 'sara@example.com', password: 'secret123', role: 'cashier', branch_id: String(branchId) },
    });
    expect(users.insertOne).toHaveBeenCalledTimes(1);
    expect(record._id).toBe(String(userId));
    expect(record).toMatchObject({ username: 'cashier01', email: 'sara@example.com', role: 'cashier' });
    expect(record).not.toHaveProperty('password');
  });


  test('admin record UI does not implicitly replace existing user branch associations', () => {
    const fs = require('fs');
    const path = require('path');
    const source = fs.readFileSync(path.resolve(__dirname, '../../../../frontend-v2/core/app.js'), 'utf8');
    expect(source).toContain('const branchAssignment=branchAccess?.length?{branch_id:branchId,branch_data:branchAccess}:(!id&&branchId?');
    expect(source).toContain('...branchAssignment');
  });

  test('updates a user in place without requiring or replacing the existing password', async () => {
    const saved = { _id: userId, username: 'cashier01', email: 'sara@example.com', password: 'old-hash' };
    users.findOneAndUpdate.mockResolvedValue({ value: saved });
    const record = await saveAdminUser({
      user: { username: 'admin' },
      tenantContext: { licenseId: license },
      body: { id: String(userId), username: 'cashier01', firstname: 'Sara', lastname: 'Amrani', email: 'sara@example.com', role: 'cashier', activate: true },
    });
    const update = users.findOneAndUpdate.mock.calls[0][1].$set;
    expect(update).not.toHaveProperty('password');
    expect(update).not.toHaveProperty('branch_id');
    expect(update).not.toHaveProperty('branch_access');
    expect(users.insertOne).not.toHaveBeenCalled();
    expect(record._id).toBe(String(userId));
  });
});
