'use strict';

jest.mock('../../../src/controllers/users.controller', () => {
  const createHandler = () => jest.fn(function handler() {});
  const controller = new Proxy({}, {
    get: (target, property) => {
      if (!(property in target)) target[property] = createHandler();
      return target[property];
    },
  });
  return controller;
});

jest.mock('../../../src/middleware/auth', () => ({
  protect: jest.fn((req, res, next) => next()),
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
  const routes = () => router.stack.filter((layer) => layer.route).map((layer) => layer.route);

  test('loads without references to retired admin persistence handlers', () => {
    expect(routes().length).toBeGreaterThan(0);
    expect(routes().some((route) => route.path === '/instant-save')).toBe(false);
  });

  test('keeps legacy user create and ID-based update aliases available', () => {
    expect(routes().some((route) => route.path === '/' && route.methods.post)).toBe(true);
    expect(routes().some((route) => route.path === '/:id' && route.methods.put)).toBe(true);
    expect(routes().some((route) => route.path === '/:id' && route.methods.patch)).toBe(true);
  });

  test('does not duplicate the unified V2 admin-record endpoint under /users', () => {
    expect(routes().some((route) => route.path === '/admin-records')).toBe(false);
    expect(routes().some((route) => route.path === '/admin-records/:id')).toBe(false);
  });
});
