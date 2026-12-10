'use strict';

jest.mock('../../../src/controllers/users.controller', () => {
  const createHandler = () => jest.fn(function handler() {});
  const controller = new Proxy(
    {},
    {
      get: (target, property) => {
        if (!(property in target)) {
          target[property] = createHandler();
        }
        return target[property];
      },
    }
  );

  return controller;
});

jest.mock('../../../src/services/admin-records.service', () => ({
  saveAdminUser: jest.fn(async () => ({ _id: '507f1f77bcf86cd799439011', username: 'test-user' })),
  saveAdminVendor: jest.fn(),
  saveAdminEmployee: jest.fn(),
}));

jest.mock('../../../src/middleware/auth', () => ({
  protect: jest.fn((req, res, next) => next()),
  checkPermission: jest.fn(() => (req, res, next) => next()),
}));
jest.mock('../../../src/middleware/upload', () => ({
  single: jest.fn(() => (req, res, next) => next()),
}));
jest.mock('../../../src/middleware/users.validation', () => ({
  validateUser: [],
  validateLogin: [],
  validatePasswordUpdate: [],
  validateUserVerify: [],
  validateChangeBranch: [],
  validateUserProfile: [],
  handleValidationErrors: jest.fn((req, res, next) => next()),
}));

const router = require('../../../src/routes/users.routes');

describe('users.routes', () => {
  test('exposes separate create and update admin user resource routes', () => {
    const routes = router.stack.filter((layer) => layer.route).map((layer) => layer.route);
    expect(routes.some((route) => route.path === '/admin-records' && route.methods.post)).toBe(true);
    expect(routes.some((route) => route.path === '/admin-records/:id' && route.methods.put)).toBe(true);
    expect(routes.some((route) => route.path === '/instant-save' && route.methods.post)).toBe(false);
  });

  test('dedicated admin user resource routes acknowledge create and update through persistence service', async () => {
    const { saveAdminUser } = require('../../../src/services/admin-records.service');
    const userController = require('../../../src/controllers/users.controller');
    userController.checkPermission.mockReturnValue(true);
    const routes = router.stack.filter((layer) => layer.route).map((layer) => layer.route);
    const createRoute = routes.find((route) => route.path === '/admin-records' && route.methods.post);
    const updateRoute = routes.find((route) => route.path === '/admin-records/:id' && route.methods.put);
    const makeResponse = () => ({
      code: null,
      payload: null,
      status(code) { this.code = code; return this; },
      json(payload) { this.payload = payload; return this; },
    });

    const createResponse = makeResponse();
    await createRoute.stack[0].handle({ body: { username: 'test-user' }, params: {}, user: {} }, createResponse);
    expect(saveAdminUser).toHaveBeenCalledTimes(1);
    expect(createResponse.code).toBe(201);
    expect(createResponse.payload.status).toBe(true);
    expect(createResponse.payload.data._id).toBe('507f1f77bcf86cd799439011');

    const updateResponse = makeResponse();
    await updateRoute.stack[0].handle({ body: { username: 'test-user' }, params: { id: '507f1f77bcf86cd799439011' }, user: {} }, updateResponse);
    expect(saveAdminUser).toHaveBeenCalledTimes(2);
    expect(saveAdminUser.mock.calls[1][0].body.id).toBe('507f1f77bcf86cd799439011');
    expect(updateResponse.code).toBe(200);
    expect(updateResponse.payload.status).toBe(true);
  });

  test('keeps legacy user routes available', () => {
    expect(router.stack.filter((layer) => layer.route).length).toBeGreaterThan(0);
    expect(router.stack.some((layer) => layer.route?.path === '/' && layer.route.methods.post)).toBe(true);
  });
});
