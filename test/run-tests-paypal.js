'use strict';

/**
 * Tests for src/paypal.js (WB1 <-> PayPal, lecture seule du solde) and
 * the GET /api/wb1/paypal-balance route in src/app.js.
 *
 * No network: every PayPal call goes through a mock fetchImpl. The only
 * live check is the local server smoke test (see the connector doc).
 *
 * Run: node test/run-tests-paypal.js
 */

const assert = require('node:assert/strict');
const { loadConfig } = require('../src/config');
const { createHandler } = require('../src/app');
const {
  PayPalError,
  parseBalancesResponse,
  createPaypalClient,
} = require('../src/paypal');

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1;
      console.log('  PASS  ' + name);
    })
    .catch((err) => {
      failed += 1;
      failures.push(name + ': ' + err.message);
      console.log('  FAIL  ' + name + ' — ' + err.message);
    });
}

// --- Mock fetch -----------------------------------------------------------

function mockFetch(routes) {
  const calls = [];
  const fn = async (url, options = {}) => {
    calls.push({ url, options });
    for (const route of routes) {
      if (route.match(url, options)) {
        const status = route.status;
        return {
          ok: status >= 200 && status < 300,
          status,
          json: async () => route.json,
          text: async () => JSON.stringify(route.json),
        };
      }
    }
    throw new Error('unexpected fetch: ' + url);
  };
  fn.calls = calls;
  return fn;
}

function tokenRoute(tokenValue) {
  return {
    match: (url, options) => url.endsWith('/v1/oauth2/token') && options.method === 'POST',
    status: 200,
    json: { access_token: tokenValue, token_type: 'Bearer', expires_in: 32400 },
  };
}

function balancesRoute(balancesJson, status = 200) {
  return {
    match: (url) => url.includes('/v1/reporting/balances'),
    status,
    json: balancesJson,
  };
}

const CAD_BALANCES = {
  balances: [
    {
      currency: 'CAD',
      total_balance: { currency_code: 'CAD', value: '2.30' },
      available_balance: { currency_code: 'CAD', value: '2.30' },
      withheld_balance: { currency_code: 'CAD', value: '0.00' },
      primary: true,
    },
  ],
  as_of_time: '2026-11-30T22:47:00Z',
  last_refresh_time: '2026-11-30T22:47:00Z',
};

// --- Handler harness ------------------------------------------------------

function callHandler(handler, method, path) {
  return new Promise((resolve, reject) => {
    const req = {
      method,
      url: path,
      headers: {},
      socket: { remoteAddress: '127.0.0.1' },
      [Symbol.asyncIterator]() {
        return { next: async () => ({ done: true }) };
      },
    };
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(name, value) { this.headers[name] = value; },
      end(body) {
        resolve({ status: this.statusCode, headers: this.headers, body: String(body || '') });
      },
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

async function main() {
  // --- parseBalancesResponse ---------------------------------------------
  await test('parse: valid CAD response (2.30, source Bestplay)', async () => {
    const parsed = parseBalancesResponse(CAD_BALANCES);
    assert.equal(parsed.available, 2.30);
    assert.equal(parsed.total, 2.30);
    assert.equal(parsed.withheld, 0);
    assert.equal(parsed.currency, 'CAD');
    assert.equal(parsed.as_of_time, '2026-11-30T22:47:00Z');
    assert.equal(parsed.last_refresh_time, '2026-11-30T22:47:00Z');
  });

  await test('parse: multi-currency response picks CAD only', async () => {
    const parsed = parseBalancesResponse({
      balances: [
        {
          currency: 'USD',
          total_balance: { currency_code: 'USD', value: '100.00' },
          available_balance: { currency_code: 'USD', value: '100.00' },
          withheld_balance: { currency_code: 'USD', value: '0.00' },
        },
        {
          currency: 'CAD',
          total_balance: { currency_code: 'CAD', value: '5.00' },
          available_balance: { currency_code: 'CAD', value: '5.00' },
          withheld_balance: { currency_code: 'CAD', value: '1.00' },
        },
      ],
      as_of_time: '2026-11-30T10:00:00Z',
    });
    assert.equal(parsed.available, 5.00);
    assert.equal(parsed.withheld, 1.00);
    assert.equal(parsed.as_of_time, '2026-11-30T10:00:00Z');
    assert.equal(parsed.last_refresh_time, null);
  });

  await test('parse: no CAD balance -> null (never another currency as CAD)', async () => {
    assert.equal(parseBalancesResponse({
      balances: [{
        currency: 'USD',
        total_balance: { currency_code: 'USD', value: '1.00' },
        available_balance: { currency_code: 'USD', value: '1.00' },
      }],
      as_of_time: '2026-11-30T10:00:00Z',
    }), null);
    assert.equal(parseBalancesResponse({ balances: [], as_of_time: '2026-11-30T10:00:00Z' }), null);
    assert.equal(parseBalancesResponse({}), null);
    assert.equal(parseBalancesResponse(null), null);
  });

  await test('parse: bad value or missing available_balance -> null', async () => {
    assert.equal(parseBalancesResponse({
      balances: [{
        currency: 'CAD',
        total_balance: { currency_code: 'CAD', value: 'abc' },
        available_balance: { currency_code: 'CAD', value: 'abc' },
      }],
      as_of_time: '2026-11-30T10:00:00Z',
    }), null);
    assert.equal(parseBalancesResponse({
      balances: [{
        currency: 'CAD',
        total_balance: { currency_code: 'CAD', value: '2.30' },
      }],
      as_of_time: '2026-11-30T10:00:00Z',
    }), null);
  });

  // --- config --------------------------------------------------------------
  await test('config: PayPal env vars (defaults + sandbox + invalid env)', async () => {
    const def = loadConfig({});
    assert.equal(def.paypalClientId, '');
    assert.equal(def.paypalClientSecret, '');
    assert.equal(def.paypalEnv, 'live');
    assert.equal(def.paypalTimeoutMs, 10000);
    assert.equal(def.paypalBalanceCacheMs, 15 * 60 * 1000);
    const sb = loadConfig({
      PAYPAL_CLIENT_ID: 'id-1',
      PAYPAL_CLIENT_SECRET: 'sec-1',
      PAYPAL_ENV: 'sandbox',
      PAYPAL_TIMEOUT_MS: '5000',
      PAYPAL_BALANCE_CACHE_MS: '60000',
    });
    assert.equal(sb.paypalClientId, 'id-1');
    assert.equal(sb.paypalClientSecret, 'sec-1');
    assert.equal(sb.paypalEnv, 'sandbox');
    assert.equal(sb.paypalTimeoutMs, 5000);
    assert.equal(sb.paypalBalanceCacheMs, 60000);
    assert.equal(loadConfig({ PAYPAL_ENV: 'bogus' }).paypalEnv, 'live');
    assert.equal(loadConfig({ PAYPAL_TIMEOUT_MS: '0' }).paypalTimeoutMs, 10000);
  });

  // --- client: manual mode ---------------------------------------------------
  await test('client: no credentials -> CREDENTIALS_MISSING, configured() false', async () => {
    const client = createPaypalClient({ fetchImpl: mockFetch([]) });
    assert.equal(client.configured(), false);
    await assert.rejects(
      client.getBalance(),
      (err) => err instanceof PayPalError && err.code === 'CREDENTIALS_MISSING'
    );
  });

  // --- client: happy path ----------------------------------------------------
  await test('client: token + balances -> 2.30 CAD, mode auto, Basic + Bearer', async () => {
    const fetchImpl = mockFetch([tokenRoute('tok-1'), balancesRoute(CAD_BALANCES)]);
    const client = createPaypalClient({
      clientId: 'id-1', clientSecret: 'secret-1', fetchImpl,
    });
    assert.equal(client.configured(), true);
    const result = await client.getBalance();
    assert.equal(result.balance_cad, 2.30);
    assert.equal(result.available_cad, 2.30);
    assert.equal(result.withheld_cad, 0);
    assert.equal(result.currency, 'CAD');
    assert.equal(result.as_of_time, '2026-11-30T22:47:00Z');
    assert.equal(result.source, 'PayPal Reporting API');
    assert.equal(result.mode, 'auto');
    assert.equal(result.cached, false);
    assert.ok(typeof result.fetched_at === 'string' && result.fetched_at.length > 0);
    // Token call: POST, Basic base64(id:secret), grant_type body.
    const tokenCall = fetchImpl.calls[0];
    assert.ok(tokenCall.url.endsWith('/v1/oauth2/token'));
    assert.equal(tokenCall.options.method, 'POST');
    assert.equal(
      tokenCall.options.headers.authorization,
      'Basic ' + Buffer.from('id-1:secret-1').toString('base64')
    );
    assert.equal(tokenCall.options.body, 'grant_type=client_credentials');
    // Balances call: GET, Bearer, currency_code=CAD.
    const balCall = fetchImpl.calls[1];
    assert.ok(balCall.url.includes('/v1/reporting/balances?currency_code=CAD'));
    assert.equal(balCall.options.headers.authorization, 'Bearer tok-1');
    assert.equal(fetchImpl.calls.length, 2);
  });

  await test('client: second call within TTL is cached (no new fetch)', async () => {
    const fetchImpl = mockFetch([tokenRoute('tok-1'), balancesRoute(CAD_BALANCES)]);
    const client = createPaypalClient({
      clientId: 'id-1', clientSecret: 'secret-1', fetchImpl, cacheTtlMs: 15 * 60 * 1000,
    });
    const first = await client.getBalance();
    const second = await client.getBalance();
    assert.equal(first.balance_cad, 2.30);
    assert.equal(second.cached, true);
    assert.equal(second.balance_cad, 2.30);
    assert.equal(fetchImpl.calls.length, 2);
  });

  await test('client: sandbox env uses the sandbox host', async () => {
    const fetchImpl = mockFetch([tokenRoute('tok-1'), balancesRoute(CAD_BALANCES)]);
    const client = createPaypalClient({
      clientId: 'id-1', clientSecret: 'secret-1', env: 'sandbox', fetchImpl,
    });
    await client.getBalance();
    assert.ok(fetchImpl.calls[0].url.startsWith('https://api-m.sandbox.paypal.com/v1/oauth2/token'));
    assert.ok(fetchImpl.calls[1].url.startsWith('https://api-m.sandbox.paypal.com/v1/reporting/balances'));
  });

  // --- client: errors ---------------------------------------------------------
  await test('client: token 401 -> AUTH_FAILED', async () => {
    const fetchImpl = mockFetch([{
      match: (url) => url.endsWith('/v1/oauth2/token'),
      status: 401,
      json: { error: 'invalid_client' },
    }]);
    const client = createPaypalClient({ clientId: 'bad', clientSecret: 'bad', fetchImpl });
    await assert.rejects(
      client.getBalance(),
      (err) => err instanceof PayPalError && err.code === 'AUTH_FAILED'
    );
  });

  await test('client: balances 403 -> FORBIDDEN (scope missing)', async () => {
    const fetchImpl = mockFetch([
      tokenRoute('tok-1'),
      balancesRoute({ error: 'forbidden' }, 403),
    ]);
    const client = createPaypalClient({ clientId: 'id-1', clientSecret: 'secret-1', fetchImpl });
    await assert.rejects(
      client.getBalance(),
      (err) => err instanceof PayPalError && err.code === 'FORBIDDEN'
    );
  });

  await test('client: network failure -> UNAVAILABLE (never a fake balance)', async () => {
    const failingFetch = async () => { throw new Error('ECONNREFUSED'); };
    const client = createPaypalClient({ clientId: 'id-1', clientSecret: 'secret-1', fetchImpl: failingFetch });
    await assert.rejects(
      client.getBalance(),
      (err) => err instanceof PayPalError && err.code === 'UNAVAILABLE'
    );
  });

  await test('client: balances 401 once -> one retry with a fresh token, then success', async () => {
    let balancesCalls = 0;
    let tokenCalls = 0;
    const fetchImpl = async (url, options = {}) => {
      if (url.endsWith('/v1/oauth2/token')) {
        tokenCalls += 1;
        return {
          ok: true, status: 200,
          json: async () => ({ access_token: 'tok-' + tokenCalls, token_type: 'Bearer', expires_in: 32400 }),
        };
      }
      if (url.includes('/v1/reporting/balances')) {
        balancesCalls += 1;
        if (balancesCalls === 1) {
          return { ok: false, status: 401, json: async () => ({ error: 'invalid_token' }) };
        }
        return { ok: true, status: 200, json: async () => CAD_BALANCES };
      }
      throw new Error('unexpected fetch: ' + url);
    };
    const client = createPaypalClient({ clientId: 'id-1', clientSecret: 'secret-1', fetchImpl });
    const result = await client.getBalance();
    assert.equal(result.balance_cad, 2.30);
    assert.equal(tokenCalls, 2);
    assert.equal(balancesCalls, 2);
  });

  await test('client: hanging fetch aborts at the timeout -> UNAVAILABLE', async () => {
    const hangingFetch = (url, options = {}) => new Promise((_, reject) => {
      const signal = options.signal;
      if (!signal) return; // never resolves: the test would hang without a signal
      if (signal.aborted) {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        return;
      }
      signal.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
    });
    const client = createPaypalClient({
      clientId: 'id-1', clientSecret: 'secret-1', fetchImpl: hangingFetch, timeoutMs: 50,
    });
    await assert.rejects(
      client.getBalance(),
      (err) => err instanceof PayPalError && err.code === 'UNAVAILABLE'
    );
  });

  // --- route: GET /api/wb1/paypal-balance --------------------------------------
  await test('route: no credentials -> 503 paypal_credentials_missing, mode manual', async () => {
    const handler = createHandler({
      config: loadConfig({}),
      paypal: {
        configured: () => false,
        getBalance: async () => { throw new PayPalError('CREDENTIALS_MISSING', 'no creds'); },
      },
    });
    const res = await callHandler(handler, 'GET', '/api/wb1/paypal-balance');
    assert.equal(res.status, 503);
    const body = JSON.parse(res.body);
    assert.equal(body.error, 'paypal_credentials_missing');
    assert.equal(body.mode, 'manual');
    assert.ok(typeof body.message === 'string' && body.message.length > 0);
  });

  await test('route: stubbed balance -> 200 with the spec fields', async () => {
    const stub = {
      balance_cad: 2.30,
      available_cad: 2.30,
      withheld_cad: 0,
      currency: 'CAD',
      as_of_time: '2026-11-30T22:47:00Z',
      last_refresh_time: '2026-11-30T22:47:00Z',
      source: 'PayPal Reporting API',
      fetched_at: '2026-11-30T23:05:00.000Z',
      mode: 'auto',
      cached: false,
    };
    const handler = createHandler({
      config: loadConfig({}),
      paypal: { configured: () => true, getBalance: async () => stub },
    });
    const res = await callHandler(handler, 'GET', '/api/wb1/paypal-balance');
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.balance_cad, 2.30);
    assert.equal(body.available_cad, 2.30);
    assert.equal(body.withheld_cad, 0);
    assert.equal(body.currency, 'CAD');
    assert.equal(body.as_of_time, '2026-11-30T22:47:00Z');
    assert.equal(body.source, 'PayPal Reporting API');
    assert.equal(body.mode, 'auto');
    assert.equal(res.headers['access-control-allow-origin'], '*');
  });

  await test('route: PayPal down -> 502 paypal_unavailable, mode auto', async () => {
    const handler = createHandler({
      config: loadConfig({}),
      paypal: {
        configured: () => true,
        getBalance: async () => { throw new PayPalError('UNAVAILABLE', 'down'); },
      },
    });
    const res = await callHandler(handler, 'GET', '/api/wb1/paypal-balance');
    assert.equal(res.status, 502);
    const body = JSON.parse(res.body);
    assert.equal(body.error, 'paypal_unavailable');
    assert.equal(body.mode, 'auto');
  });

  await test('route: auth failed -> 502 paypal_auth_failed; forbidden -> 502 paypal_forbidden', async () => {
    const handlerAuth = createHandler({
      config: loadConfig({}),
      paypal: {
        configured: () => true,
        getBalance: async () => { throw new PayPalError('AUTH_FAILED', 'bad creds'); },
      },
    });
    const resAuth = await callHandler(handlerAuth, 'GET', '/api/wb1/paypal-balance');
    assert.equal(resAuth.status, 502);
    assert.equal(JSON.parse(resAuth.body).error, 'paypal_auth_failed');

    const handlerForbidden = createHandler({
      config: loadConfig({}),
      paypal: {
        configured: () => true,
        getBalance: async () => { throw new PayPalError('FORBIDDEN', 'no scope'); },
      },
    });
    const resForbidden = await callHandler(handlerForbidden, 'GET', '/api/wb1/paypal-balance');
    assert.equal(resForbidden.status, 502);
    assert.equal(JSON.parse(resForbidden.body).error, 'paypal_forbidden');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log('Failures:\n' + failures.map((f) => ' - ' + f).join('\n'));
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
