const { ObjectId } = require('mongodb');
const controller = require('../../../src/controllers/versements.controller');

const BRANCH = '507f1f77bcf86cd799439011';
const SALE_ID = new ObjectId('507f1f77bcf86cd799439012');
const cursor = (rows) => ({
  sort() { return this; },
  limit() { return this; },
  toArray: async () => rows,
});

function makeHarness({ settled }) {
  const row = {
    _id: new ObjectId('507f1f77bcf86cd799439013'),
    sale_key: 'F6-0000123',
    sale_object_id: SALE_ID,
    branch_id: new ObjectId(BRANCH),
    status: 'settling',
    remaining: 5000,
    settlement_started_at: new Date('2026-11-25T10:00:00Z'),
    settlement_started_by: 'Cashier',
    settlement_started_method: 'cash',
    settlement_started_amount: 5000,
    history: [{ type: 'initial', amount: 1000, method: 'cash' }],
  };
  const sale = {
    _id: SALE_ID,
    sales_id: 'F6-0000123',
    versement_settled: settled,
    payment_mode: 'cash',
    versement_settlement_amount: 5000,
    versement_settled_at: new Date('2026-11-25T10:00:00Z'),
  };
  const versements = {
    find: jest.fn((filter) => cursor([row])),
    updateOne: jest.fn(async (filter, update) => {
      if (update.$set) Object.assign(row, update.$set);
      if (update.$unset) Object.keys(update.$unset).forEach(key => delete row[key]);
      if (update.$push?.history) row.history.push(update.$push.history);
      return { modifiedCount: 1 };
    }),
  };
  const sales = {
    find: jest.fn(() => cursor([])),
    findOne: jest.fn(async () => sale),
  };
  const db = { collection: jest.fn((name) => name === 'sale_versements' ? versements : sales) };
  const req = { db, params: {}, query: {}, body: {}, tenantContext: { branchId: BRANCH }, user: {} };
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  return { row, versements, req, res };
}

describe('Versement deferred inventory contract', () => {
  test('persists stock_deferred so the initial F6 deposit cannot consume inventory', async () => {
    const stored = [];
    const collection = {
      createIndex: jest.fn(async () => {}),
      findOne: jest.fn(async () => null),
      insertOne: jest.fn(async doc => { stored.push(doc); return { insertedId: new ObjectId('507f1f77bcf86cd799439014') }; }),
    };
    const db = { collection: jest.fn(() => collection) };
    const sale = {
      _id: SALE_ID,
      sales_id: 'F6-0000456',
      sales_total: 6000,
      branch_id: new ObjectId(BRANCH),
      versement_checkout: {
        customer_name: 'Client test',
        initial_amount: 1000,
        initial_method: 'cash',
        stock_deferred: true,
      },
      items: [],
    };
    const req = { db, tenantContext: { branchId: BRANCH }, user: { username: 'Cashier' } };
    const result = await controller.ensureForSale(req, sale);
    expect(result.stock_deferred).toBe(true);
    expect(stored[0]).toMatchObject({ status: 'pending', initial_amount: 1000, remaining: 5000, stock_deferred: true });
  });
});

describe('Versement cancellation audit preservation', () => {
  test('cancels the F6 order without deleting its sale or original deposit ledger', async () => {
    const row = {
      _id: new ObjectId('507f1f77bcf86cd799439023'),
      sale_key: 'F6-CANCEL-0001',
      sale_object_id: SALE_ID,
      branch_id: new ObjectId(BRANCH),
      status: 'pending',
      sale_total: 6000,
      initial_amount: 1000,
      initial_recorded_amount: 1000,
      initial_method: 'cash',
      initial_collected_at: new Date('2026-11-23T10:00:00Z'),
      remaining: 5000,
      stock_deferred: true,
      history: [{ type: 'initial', amount: 1000, method: 'cash', at: new Date('2026-11-23T10:00:00Z') }],
    };
    const sale = {
      _id: SALE_ID,
      sales_id: 'F6-CANCEL-0001',
      versement_checkout: { stock_deferred: true },
      items: [],
    };
    const versements = {
      findOne: jest.fn(async () => row),
      updateOne: jest.fn(async (filter, update) => {
        if (update.$set) Object.assign(row, update.$set);
        if (update.$push?.history) row.history.push(update.$push.history);
        return { modifiedCount: 1 };
      }),
      deleteOne: jest.fn(),
    };
    const sales = {
      findOne: jest.fn(async () => sale),
      updateOne: jest.fn(async (filter, update) => {
        Object.assign(sale, update.$set || {});
        return { matchedCount: 1, modifiedCount: 1 };
      }),
      deleteOne: jest.fn(),
    };
    const db = {
      collection: jest.fn((name) => name === 'sale_versements' ? versements : name === 'sales' ? sales : ({ findOne: jest.fn(), updateOne: jest.fn() })),
    };
    const req = {
      db,
      params: { id: String(row._id) },
      body: { reason: 'Customer cancelled order' },
      tenantContext: { branchId: BRANCH },
      user: { username: 'Cashier' },
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

    await controller.cancel(req, res);

    expect(row.status).toBe('cancelled');
    expect(row.initial_recorded_amount).toBe(1000);
    expect(row.initial_method).toBe('cash');
    expect(row.remaining).toBe(5000);
    expect(row.history.map(event => event.type)).toEqual(['initial', 'cancelled']);
    expect(sale.versement_cancelled).toBe(true);
    expect(sale.sale_process).toBe('cancelled');
    expect(sale.payment_status).toBe('Cancelled');
    expect(versements.deleteOne).not.toHaveBeenCalled();
    expect(sales.deleteOne).not.toHaveBeenCalled();
    expect(res.json.mock.calls[0][0]).toMatchObject({
      type: 'success',
      data: { status: 'cancelled' },
    });
  });
});

describe('Versements interrupted settlement recovery', () => {
  test('finalizes the ledger and appends one settlement history event when the linked sale was settled', async () => {
    const h = makeHarness({ settled: true });
    await controller.list(h.req, h.res);

    expect(h.row.status).toBe('settled');
    expect(h.row.remaining).toBe(0);
    expect(h.row.settlement).toMatchObject({ amount: 5000, method: 'cash' });
    expect(h.row.history.filter(event => event.type === 'settlement')).toHaveLength(1);
    expect(h.res.json.mock.calls[0][0].data[0].status).toBe('settled');
  });

  test('releases the settling claim when the linked sale update never committed', async () => {
    const h = makeHarness({ settled: false });
    await controller.list(h.req, h.res);

    expect(h.row.status).toBe('pending');
    expect(h.row.remaining).toBe(5000);
    expect(h.row.history.filter(event => event.type === 'settlement')).toHaveLength(0);
    expect(h.res.json.mock.calls[0][0].data[0].status).toBe('pending');
  });
});


describe('Versement settlement initial-deposit correction', () => {
  test('adds an omitted initial deposit before settling only the true remaining balance', async () => {
    const row = {
      _id: new ObjectId('507f1f77bcf86cd799439033'), sale_key: 'F6-ADJUST-0001', sale_object_id: SALE_ID,
      branch_id: new ObjectId(BRANCH), status: 'pending', sale_total: 8000,
      initial_amount: 3000, initial_recorded_amount: 3000, initial_method: 'cash', remaining: 5000,
      history: [{ type: 'initial', amount: 3000, method: 'cash' }],
    };
    const sale = { _id: SALE_ID, sales_id: 'F6-ADJUST-0001', versement_checkout: {}, items: [] };
    const versements = {
      findOne: jest.fn(async () => row),
      updateOne: jest.fn(async (filter, update) => {
        Object.assign(row, update.$set || {});
        if (update.$push?.history) row.history.push(update.$push.history);
        return { modifiedCount: 1 };
      }),
    };
    const sales = {
      findOne: jest.fn(async () => sale),
      updateOne: jest.fn(async (filter, update) => { Object.assign(sale, update.$set || {}); return { matchedCount: 1, modifiedCount: 1 }; }),
    };
    const db = { collection: jest.fn(name => name === 'sale_versements' ? versements : sales) };
    const req = { db, params: { id: String(row._id) }, body: { method: 'cash', additional_initial_amount: 1000 }, tenantContext: { branchId: BRANCH }, user: { username: 'Cashier' } };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await controller.settle(req, res);
    expect(res.status).not.toHaveBeenCalledWith(400);
    expect(row.initial_amount).toBe(4000);
    expect(row.initial_recorded_amount).toBe(4000);
    expect(row.remaining).toBe(0);
    expect(row.status).toBe('settled');
    expect(row.history.map(event => event.type)).toEqual(['initial', 'initial_adjustment', 'settlement']);
    expect(row.settlement.amount).toBe(4000);
    expect(sale.versement_initial_amount).toBe(4000);
    expect(sale.versement_settlement_amount).toBe(4000);
    expect(sale.paid_amount).toBe(8000);
    expect(res.json.mock.calls[0][0].data).toMatchObject({additional_initial_amount:1000,initial_amount:4000,amount:4000});
  });
  test('rejects an additional initial deposit greater than the unpaid balance', async () => {
    const row = { _id: new ObjectId('507f1f77bcf86cd799439034'), status: 'pending', remaining: 5000, initial_amount: 3000, initial_recorded_amount: 3000 };
    const versements = { findOne: jest.fn(async () => row), updateOne: jest.fn() };
    const db = { collection: jest.fn(() => versements) };
    const req = { db, params: { id: String(row._id) }, body: { method: 'cash', additional_initial_amount: 6000 }, tenantContext: { branchId: BRANCH }, user: {} };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await controller.settle(req, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(versements.updateOne).not.toHaveBeenCalled();
  });
});


describe('Versement initial deposit adjustment in either direction', () => {
  async function runAdjustment(nextInitial) {
    const row={_id:new ObjectId('507f1f77bcf86cd799439045'),sale_key:'F6-ADJUST-BIDIR',sale_object_id:SALE_ID,branch_id:new ObjectId(BRANCH),status:'pending',sale_total:10000,initial_amount:3000,initial_recorded_amount:3000,initial_method:'cash',remaining:7000,history:[{type:'initial',amount:3000,method:'cash'}]};
    const sale={_id:SALE_ID,sales_id:'F6-ADJUST-BIDIR',versement_checkout:{},paid_amount:3000,payment_pending:7000};
    const versements={
      findOne:jest.fn(async()=>row),
      updateOne:jest.fn(async(filter,update)=>{if(filter.status&&row.status!==filter.status)return {modifiedCount:0};Object.assign(row,update.$set||{});if(update.$push?.history)row.history.push(update.$push.history);return {modifiedCount:1};})
    };
    const sales={findOne:jest.fn(async()=>sale),updateOne:jest.fn(async(filter,update)=>{Object.assign(sale,update.$set||{});return {matchedCount:1,modifiedCount:1};})};
    const db={collection:jest.fn(name=>name==='sale_versements'?versements:sales)};
    const req={db,params:{id:String(row._id)},body:{initial_amount:nextInitial,reason:'Cashier correction'},tenantContext:{branchId:BRANCH},user:{username:'Cashier'}};
    const res={status:jest.fn().mockReturnThis(),json:jest.fn()};
    await controller.adjustInitial(req,res);
    return {row,sale,res};
  }
  test('increases an under-recorded initial deposit and reduces the remaining balance',async()=>{
    const {row,sale,res}=await runAdjustment(4000);
    expect(row.initial_amount).toBe(4000);
    expect(row.initial_recorded_amount).toBe(4000);
    expect(row.remaining).toBe(6000);
    expect(row.status).toBe('pending');
    expect(row.history.at(-1)).toMatchObject({type:'initial_adjustment',amount:1000,previous_amount:3000,new_amount:4000,remaining:6000});
    expect(sale.paid_amount).toBe(4000);
    expect(sale.payment_pending).toBe(6000);
    expect(res.json.mock.calls[0][0].data).toMatchObject({initial_amount:4000,adjustment:1000,remaining:6000});
  });
  test('decreases an over-recorded initial deposit and increases the remaining balance',async()=>{
    const {row,sale,res}=await runAdjustment(2500);
    expect(row.initial_amount).toBe(2500);
    expect(row.remaining).toBe(7500);
    expect(row.history.at(-1)).toMatchObject({type:'initial_adjustment',amount:-500,previous_amount:3000,new_amount:2500,remaining:7500});
    expect(sale.paid_amount).toBe(2500);
    expect(sale.payment_pending).toBe(7500);
    expect(res.json.mock.calls[0][0].data.adjustment).toBe(-500);
  });
});
