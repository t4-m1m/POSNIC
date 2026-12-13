'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isAllowedPath } = require('../src/companion-remote');

test('remote gateway permits only companion web, dedicated companion API, and image uploads', () => {
  for (const path of [
    '/mobile/',
    '/mobile/login',
    '/mobile/app.js?v=1',
    '/api/samarina/v1/login',
    '/api/samarina/v1/catalogue?q=robe',
    '/samarina/v1/bootstrap',
    '/uploads/items/product-1.webp',
    '/uploads/abc123.jpg',
  ]) assert.equal(isAllowedPath(path), true, path);
});

test('remote gateway rejects the desktop app and all general POS API routes', () => {
  for (const path of [
    '/',
    '/v2/',
    '/api/users',
    '/api/sales',
    '/api/runtime-info',
    '/runtime-info',
    '/api/healthz',
    '/api/business/v1/profile',
    '/kitchen/',
    '/uploads/private-document.pdf',
    '/uploads/secret.csv',
    '/mobile/../api/users',
    '/api%2fsales',
  ]) assert.equal(isAllowedPath(path), false, path);
});

test('remote gateway rejects malformed and backslash paths', () => {
  assert.equal(isAllowedPath('http://['), false);
  assert.equal(isAllowedPath('/mobile\\..\\api\\users'), false);
});
