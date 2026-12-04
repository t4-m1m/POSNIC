'use strict';

jest.mock('../../../src/controllers/whatsapp.controller', () => ({
  initializeConnection: jest.fn(),
  getQRCode: jest.fn(),
  getConnectionStatus: jest.fn(),
  connectPairingCode: jest.fn(),
  logout: jest.fn(),
  removeDevice: jest.fn(),
  sendMessage: jest.fn(),
  saveTemplate: jest.fn(),
  updateTemplate: jest.fn(),
  getTemplates: jest.fn(),
  deleteTemplate: jest.fn(),
  getSalesReceiptTemplate: jest.fn(),
}));

jest.mock('../../../src/middleware/auth', () => ({
  protect: jest.fn((req, res, next) => next()),
}));

const router = require('../../../src/routes/whatsapp.routes');

describe('whatsapp.routes', () => {
  test('exposes whatsapp routes', () => {
    expect(router.stack.filter((layer) => layer.route).length).toBeGreaterThan(0);
  });

  test('supports legacy GET and modern POST reconnect methods', () => {
    const routes = router.stack.filter((layer) => layer.route).map((layer) => ({
      path: layer.route.path,
      methods: layer.route.methods,
    }));
    expect(routes).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: '/initialize', methods: expect.objectContaining({ get: true }) }),
      expect.objectContaining({ path: '/initialize', methods: expect.objectContaining({ post: true }) }),
      expect.objectContaining({ path: '/reconnect', methods: expect.objectContaining({ get: true }) }),
      expect.objectContaining({ path: '/reconnect', methods: expect.objectContaining({ post: true }) }),
    ]));
  });

  test('applies authentication to the router', () => {
    expect(router.stack.some((layer) => !layer.route)).toBe(true);
  });
});
