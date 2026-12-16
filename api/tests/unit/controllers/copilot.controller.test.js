'use strict';

jest.mock('dns', () => ({ promises: { lookup: jest.fn().mockResolvedValue({ address: '142.250.0.0', family: 4 }) } }));

jest.mock('../../../src/models/base.model', () => {
  class BaseModel {}
  BaseModel.getDb = jest.fn();
  return BaseModel;
});

const BaseModel = require('../../../src/models/base.model');
const copilot = require('../../../src/controllers/copilot.controller');
const dns = require('dns').promises;
const API_KEY = 'AIzaSy0123456789012345678901234567890123';

const BRANCH = '64f8f2f4c2b9c0a1e4b22222';
const LICENSE = '64f8f2f4c2b9c0a1e4b11111';

function request(body = {}) {
  return {
    body,
    user: { role: 'admin', branch_id: BRANCH, license: LICENSE },
    tenantContext: { branchId: BRANCH, licenseId: LICENSE },
    session: {},
  };
}

function response() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

describe('Copilot Gemini API connection test', () => {
  let originalFetch;

  beforeEach(() => {
    originalFetch = global.fetch;
    global.fetch = jest.fn();
    dns.lookup.mockResolvedValue({ address: '142.250.0.0', family: 4 });
    BaseModel.getDb.mockResolvedValue({
      collection: () => ({ findOne: jest.fn().mockResolvedValue({ settings: {} }) }),
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.clearAllMocks();
  });

  test('returns the actual Google API error instead of hiding it behind an HTTP code', async () => {
    global.fetch.mockResolvedValue({
      ok: false,
      status: 403,
      statusText: 'Forbidden',
      json: async () => ({ error: { message: 'API key not valid. Please pass a valid API key.' } }),
    });

    const res = response();
    await copilot.test(request({
      provider: 'gemini',
      model: 'gemini-3.8-flash',
      apiKey: API_KEY,
    }), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      message: expect.stringContaining('Google · validation de la clé · HTTP 403 : API key not valid'),
    }));
  });

  test('confirms the key only after Gemini returns a generated text response', async () => {
    global.fetch
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ models: [{ name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ candidates: [{ content: { parts: [{ text: 'OK' }] } }] }),
      });

    const res = response();
    await copilot.test(request({
      provider: 'gemini',
      model: 'gemini-3.8-flash',
      apiKey: 'AIzaSy-test-key',
    }), res);

    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(dns.lookup).toHaveBeenCalledWith('generativelanguage.googleapis.com');
    expect(res.json).toHaveBeenCalledWith({
      type: 'success',
      message: 'Connexion complète réussie : paramètres boutique, clé déchiffrée, DNS Google, clé validée, modèle disponible et génération Gemini confirmée.',
    });
  });
});
