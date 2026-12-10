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

  test('admin record routes send protected create and update through the new persistence service', () => {
    const routes = router.stack.filter((layer) => layer.route).map((layer) => layer.route);
    const createRoute = routes.find((route) => route.path === '/' && route.methods.post);
    const updateRoute = routes.find((route) => route.path === '/:id' && (route.methods.put || route.methods.patch));
    expect(createRoute.stack[0].handle.toString()).toContain('saveAdminUser');
    expect(updateRoute.stack.filter((layer) => layer.method === 'put' || layer.method === 'patch')
      .every((layer) => layer.handle.toString().includes('saveAdminUser'))).toBe(true);
  });

  test('keeps legacy user routes available', () => {
    expect(router.stack.filter((layer) => layer.route).length).toBeGreaterThan(0);
    expect(router.stack.some((layer) => layer.route?.path === '/' && layer.route.methods.post)).toBe(true);
  });
});
