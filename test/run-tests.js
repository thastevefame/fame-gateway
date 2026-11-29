'use strict';

/**
 * Offline tests for fame-gateway — mocked fetch, dummy env values,
 * NO network calls, NO real keys, NO external servers.
 *
 * Run: npm test
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createHandler } = require('../src/app');
const { ErrorBuffer } = require('../src/errors');
const { loadConfig } = require('../src/config');
const { OmegaClient } = require('../src/omega');
const { searchWeb, fetchPageText, parseDuckDuckGo } = require('../src/websearch');
const { SupportResponder, createNullGmailClient, classifyMessage } = require('../src/support');
const { KNOWLEDGE, SOURCES, STATUSES, selectKnowledge, formatKnowledge, knowledgeBlock } = require('../src/knowledge');
const { parseDirection } = require('../src/invest');
const { createQuotesClient, parseStooqCsv, parseYahooChart, needsQuotes, formatQuotesBlock } = require('../src/quotes');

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

/* ---- minimal req/res mocks (in-process, no sockets) ---- */

function makeReq({ method = 'GET', url = '/', headers = {}, body = '', socket = { remoteAddress: '127.0.0.1' } } = {}) {
  const chunks = body ? [Buffer.from(String(body))] : [];
  return {
    method,
    url,
    socket,
    headers: Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])
    ),
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield c;
    },
  };
}

function makeRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    end(chunk) {
      if (chunk !== undefined) this.body += chunk;
    },
  };
  return res;
}

async function call(handler, opts) {
  const req = makeReq(opts);
  const res = makeRes();
  await handler(req, res);
  let json = null;
  try {
    json = JSON.parse(res.body);
  } catch {
    json = null;
  }
  return { status: res.statusCode, headers: res.headers, body: res.body, json };
}

function baseConfig(overrides = {}) {
  return {
    port: 3000,
    ownerEmails: new Set(['owner@example.com']),
    alpacaLocalUrl: 'http://127.0.0.1:3001',
    alpacaTimeoutMs: 10000,
    ndaxLocalUrl: 'http://127.0.0.1:3002',
    ndaxBaseUrl: '',
    ndaxTimeoutMs: 10000,
    geminiApiKey: 'TEST-FAKE-GEMINI-KEY-9f8e7d6c5b4a',
    omegaTimeoutMs: 8000,
    metaVerifyToken: 'test-verify-token',
    metaAppSecret: 'test-app-secret',
    ...overrides,
  };
}

// Fake Gemini key used in tests — must never appear in any HTTP response
// or log line. (It is only ever sent in the x-goog-api-key header to the
// mocked fetch, never in a URL.)
const FAKE_KEY = 'TEST-FAKE-GEMINI-KEY-9f8e7d6c5b4a';

async function main() {
  console.log('fame-gateway tests (offline, mocked fetch, dummy values)');

  // ---------- role resolution ----------
  await test('role: Owner via OWNER_EMAILS env list (case-insensitive email)', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST',
      url: '/api/session/role',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'OWNER@Example.COM', assignedRole: 'Member' }),
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.role, 'Owner');
    assert.equal(r.json.lifetimeFree, true);
    assert.equal(r.json.paywall, false);
  });

  await test('role: Owner via assignedRole', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST',
      url: '/api/session/role',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'someone@else.com', assignedRole: 'Owner' }),
    });
    assert.equal(r.json.role, 'Owner');
    assert.equal(r.json.lifetimeFree, true);
  });

  await test('role: assignedRole "owner" lowercase still resolves to Owner', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST',
      url: '/api/session/role',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'someone@else.com', assignedRole: 'owner' }),
    });
    assert.equal(r.json.role, 'Owner');
  });

  await test('role: unknown email + no role defaults to Member with paywall', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST',
      url: '/api/session/role',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'fan@example.com' }),
    });
    assert.equal(r.json.role, 'Member');
    assert.equal(r.json.lifetimeFree, false);
    assert.equal(r.json.paywall, true);
  });

  await test('role: unknown assignedRole falls back to Member', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST',
      url: '/api/session/role',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'fan@example.com', assignedRole: 'SuperUser' }),
    });
    assert.equal(r.json.role, 'Member');
  });

  await test('role: Admin keeps its role (no lifetime free, paywall on)', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST',
      url: '/api/session/role',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@example.com', assignedRole: 'Admin' }),
    });
    assert.equal(r.json.role, 'Admin');
    assert.equal(r.json.lifetimeFree, false);
    assert.equal(r.json.paywall, true);
  });

  await test('role: invalid JSON body returns 400', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST',
      url: '/api/session/role',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'invalid_json');
  });

  // ---------- health ----------
  await test('health: GET /api/health returns ok + paperOnly', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    const r = await call(h, { method: 'GET', url: '/api/health' });
    assert.equal(r.status, 200);
    assert.equal(r.json.status, 'ok');
    assert.equal(r.json.service, 'fame-gateway');
    assert.equal(r.json.paperOnly, true);
  });

  // ---------- Alpaca proxy ----------
  await test('alpaca proxy: strips /api/alpaca prefix, keeps path + query', async () => {
    let seen = null;
    const fetchMock = async (url, opts) => {
      seen = { url, opts };
      return {
        status: 200,
        headers: { get: () => 'application/json' },
        text: async () => '{"account":"paper"}',
      };
    };
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, { method: 'GET', url: '/api/alpaca/account?foo=bar' });
    assert.equal(seen.url, 'http://127.0.0.1:3001/account?foo=bar');
    assert.equal(seen.opts.method, 'GET');
    assert.equal(r.status, 200);
    assert.equal(r.json.account, 'paper');
  });

  await test('alpaca proxy: forwards POST method + JSON body, passes upstream status', async () => {
    let seen = null;
    const fetchMock = async (url, opts) => {
      seen = { url, opts };
      return {
        status: 201,
        headers: { get: () => 'application/json' },
        text: async () => '{"id":"order-1"}',
      };
    };
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST',
      url: '/api/alpaca/orders',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ symbol: 'NVDA', qty: 1, side: 'buy', type: 'market' }),
    });
    assert.equal(seen.url, 'http://127.0.0.1:3001/orders');
    assert.equal(seen.opts.method, 'POST');
    assert.equal(JSON.parse(seen.opts.body.toString()).symbol, 'NVDA');
    assert.equal(r.status, 201);
    assert.equal(r.json.id, 'order-1');
  });

  await test('alpaca proxy: unreachable connector returns 502 alpaca_unreachable', async () => {
    const fetchMock = async () => {
      throw new Error('ECONNREFUSED');
    };
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, { method: 'GET', url: '/api/alpaca/account' });
    assert.equal(r.status, 502);
    assert.equal(r.json.error, 'alpaca_unreachable');
  });

  await test('alpaca proxy: bare /api/alpaca without sub-path returns 404', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    const r = await call(h, { method: 'GET', url: '/api/alpaca' });
    assert.equal(r.status, 404);
  });

  // ---------- NDAX proxy ----------
  // Fake connector used as the upstream for every NDAX test: a local
  // stand-in, NEVER the real NDAX API, NO keys, NO real orders.
  await test('config: loadConfig reads NDAX_LOCAL_URL + NDAX_BASE_URL + NDAX_TIMEOUT_MS', async () => {
    const cfg = loadConfig({
      NDAX_LOCAL_URL: 'http://127.0.0.1:3999',
      NDAX_BASE_URL: 'https://ndax-connector.fly.dev',
      NDAX_TIMEOUT_MS: '7000',
    });
    assert.equal(cfg.ndaxLocalUrl, 'http://127.0.0.1:3999');
    assert.equal(cfg.ndaxBaseUrl, 'https://ndax-connector.fly.dev');
    assert.equal(cfg.ndaxTimeoutMs, 7000);
  });

  await test('config: NDAX defaults — local 3002, no base URL, timeout 10000', async () => {
    const cfg = loadConfig({});
    assert.equal(cfg.ndaxLocalUrl, 'http://127.0.0.1:3002');
    assert.equal(cfg.ndaxBaseUrl, '');
    assert.equal(cfg.ndaxTimeoutMs, 10000);
    assert.equal(loadConfig({ NDAX_TIMEOUT_MS: 'abc' }).ndaxTimeoutMs, 10000);
    assert.equal(loadConfig({ NDAX_TIMEOUT_MS: '-5' }).ndaxTimeoutMs, 10000);
    assert.equal(loadConfig({ NDAX_LOCAL_URL: 'http://127.0.0.1:3002///' }).ndaxLocalUrl, 'http://127.0.0.1:3002');
  });

  await test('ndax proxy: strips /api/ndax prefix, keeps path + query, targets local by default', async () => {
    let seen = null;
    const fetchMock = async (url, opts) => {
      seen = { url, opts };
      return {
        status: 200,
        headers: { get: () => 'application/json' },
        text: async () => '{"ok":true,"paperOnly":true}',
      };
    };
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, { method: 'GET', url: '/api/ndax/account?currency=CAD' });
    assert.equal(seen.url, 'http://127.0.0.1:3002/account?currency=CAD');
    assert.equal(seen.opts.method, 'GET');
    assert.equal(r.status, 200);
    assert.equal(r.json.paperOnly, true);
  });

  await test('ndax proxy: NDAX_BASE_URL wins over NDAX_LOCAL_URL when set (production)', async () => {
    let seen = null;
    const fetchMock = async (url) => {
      seen = url;
      return {
        status: 200,
        headers: { get: () => 'application/json' },
        text: async () => '{"ok":true}',
      };
    };
    const h = createHandler({
      config: baseConfig({ ndaxBaseUrl: 'https://ndax-connector.fly.dev', ndaxLocalUrl: 'http://127.0.0.1:3002' }),
      fetchImpl: fetchMock,
      errors: new ErrorBuffer(),
    });
    await call(h, { method: 'GET', url: '/api/ndax/health' });
    assert.equal(seen, 'https://ndax-connector.fly.dev/health');
  });

  await test('ndax proxy: forwards POST method + JSON body, passes upstream status', async () => {
    let seen = null;
    const fetchMock = async (url, opts) => {
      seen = { url, opts };
      return {
        status: 201,
        headers: { get: () => 'application/json' },
        text: async () => '{"orderId":"paper-1"}',
      };
    };
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST',
      url: '/api/ndax/orders',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ symbol: 'BTC', qty: 0.01, side: 'buy', type: 'market' }),
    });
    assert.equal(seen.url, 'http://127.0.0.1:3002/orders');
    assert.equal(seen.opts.method, 'POST');
    assert.equal(JSON.parse(seen.opts.body.toString()).symbol, 'BTC');
    assert.equal(r.status, 201);
    assert.equal(r.json.orderId, 'paper-1');
  });

  await test('ndax proxy: forwards DELETE /orders/:id', async () => {
    let seen = null;
    const fetchMock = async (url, opts) => {
      seen = { url, opts };
      return {
        status: 200,
        headers: { get: () => 'application/json' },
        text: async () => '{"cancelled":true}',
      };
    };
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, { method: 'DELETE', url: '/api/ndax/orders/paper-1' });
    assert.equal(seen.url, 'http://127.0.0.1:3002/orders/paper-1');
    assert.equal(seen.opts.method, 'DELETE');
    assert.equal(r.status, 200);
    assert.equal(r.json.cancelled, true);
  });

  await test('ndax proxy: bare /api/ndax without sub-path returns 404 ndax_path_required', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    const r = await call(h, { method: 'GET', url: '/api/ndax' });
    assert.equal(r.status, 404);
    assert.equal(r.json.error, 'ndax_path_required');
  });

  await test('ndax proxy: unreachable connector returns 502 ndax_unreachable', async () => {
    const fetchMock = async () => {
      throw new Error('ECONNREFUSED');
    };
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, { method: 'GET', url: '/api/ndax/account' });
    assert.equal(r.status, 502);
    assert.equal(r.json.error, 'ndax_unreachable');
  });

  await test('ndax proxy: fetch that never resolves returns 504 ndax_timeout', async () => {
    const fetchMock = () => new Promise(() => {}); // never resolves, ignores the signal
    const errors = new ErrorBuffer();
    const h = createHandler({
      config: baseConfig({ ndaxTimeoutMs: 50 }),
      fetchImpl: fetchMock,
      errors,
    });
    const started = Date.now();
    const r = await call(h, { method: 'GET', url: '/api/ndax/account' });
    const elapsed = Date.now() - started;
    assert.equal(r.status, 504);
    assert.equal(r.json.error, 'ndax_timeout');
    assert.ok(elapsed < 2000, `timeout took ${elapsed} ms, expected ~50 ms`);
    const listed = await call(h, { method: 'GET', url: '/api/debug/errors' });
    assert.ok(listed.json.errors.some((e) => e.message === 'ndax_timeout'));
  });

  await test('ndax proxy: upstream error status propagates (connector 403 live_not_unlocked)', async () => {
    const fetchMock = async () => ({
      status: 403,
      headers: { get: () => 'application/json' },
      text: async () => '{"error":"live_not_unlocked"}',
    });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST',
      url: '/api/ndax/orders',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ symbol: 'BTC', qty: 0.01, side: 'buy', type: 'market', executionMode: 'live' }),
    });
    assert.equal(r.status, 403);
    assert.equal(r.json.error, 'live_not_unlocked');
  });

  await test('ndax proxy: no Authorization header is forwarded upstream', async () => {
    let seenHeaders = null;
    const fetchMock = async (url, opts) => {
      seenHeaders = opts.headers;
      return {
        status: 200,
        headers: { get: () => 'application/json' },
        text: async () => '{"ok":true}',
      };
    };
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    await call(h, {
      method: 'GET',
      url: '/api/ndax/account',
      headers: { authorization: 'Bearer FAKE-TOKEN-123', 'x-api-key': 'FAKE-KEY-456' },
    });
    assert.equal(seenHeaders.authorization, undefined);
    assert.equal(seenHeaders['x-api-key'], undefined);
    assert.equal(seenHeaders.accept, 'application/json');
  });

  await test('ndax proxy: gateway error responses + error buffer never leak a client-supplied secret', async () => {
    const fetchMock = async () => {
      throw new Error('ECONNREFUSED');
    };
    const errors = new ErrorBuffer();
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors });
    const secret = 'FAKE-SECRET-9f8e7d6c5b4a';
    const r = await call(h, { method: 'GET', url: `/api/ndax/account?api_key=${secret}&foo=bar` });
    assert.equal(r.status, 502);
    assert.equal(r.json.error, 'ndax_unreachable');
    assert.ok(!r.body.includes(secret), 'secret leaked in gateway error response');
    const listed = await call(h, { method: 'GET', url: '/api/debug/errors' });
    assert.ok(!listed.body.includes(secret), 'secret leaked in error buffer');
    assert.ok(listed.json.errors[0].path.includes('api_key=***'), 'sensitive query param not masked');
    assert.ok(listed.json.errors[0].path.includes('foo=bar'), 'non-sensitive param must survive');
  });

  await test('ndax proxy cache: 2nd identical GET within TTL does not call fetch again', async () => {
    let calls = 0;
    const fetchMock = async () => {
      calls += 1;
      return {
        status: 200,
        headers: { get: () => 'application/json' },
        text: async () => '{"ok":true,"paperOnly":true}',
      };
    };
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r1 = await call(h, { method: 'GET', url: '/api/ndax/health' });
    const r2 = await call(h, { method: 'GET', url: '/api/ndax/health' });
    assert.equal(calls, 1);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r2.body, r1.body);
  });

  // ---------- Meta webhook GET verification ----------
  await test('meta GET: correct verify token returns the challenge', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'GET',
      url: '/api/webhooks/meta?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=CHALLENGE-123',
    });
    assert.equal(r.status, 200);
    assert.equal(r.body, 'CHALLENGE-123');
  });

  await test('meta GET: wrong verify token returns 403', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'GET',
      url: '/api/webhooks/meta?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=CHALLENGE-123',
    });
    assert.equal(r.status, 403);
  });

  await test('meta GET: missing token returns 403', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'GET',
      url: '/api/webhooks/meta?hub.mode=subscribe&hub.challenge=CHALLENGE-123',
    });
    assert.equal(r.status, 403);
  });

  // ---------- Meta webhook POST signature ----------
  function sign(secret, rawBody) {
    return 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  }

  await test('meta POST: valid signature returns 200 received:true', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    const rawBody = JSON.stringify({ object: 'page', entry: [{ id: '118880371309629', time: 123 }] });
    const r = await call(h, {
      method: 'POST',
      url: '/api/webhooks/meta',
      headers: { 'x-hub-signature-256': sign('test-app-secret', rawBody) },
      body: rawBody,
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.received, true);
  });

  await test('meta POST: bad signature returns 401', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    const rawBody = JSON.stringify({ object: 'page', entry: [] });
    const r = await call(h, {
      method: 'POST',
      url: '/api/webhooks/meta',
      headers: { 'x-hub-signature-256': sign('wrong-secret', rawBody) },
      body: rawBody,
    });
    assert.equal(r.status, 401);
  });

  await test('meta POST: missing signature returns 401', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST',
      url: '/api/webhooks/meta',
      headers: {},
      body: JSON.stringify({ object: 'page', entry: [] }),
    });
    assert.equal(r.status, 401);
  });

  await test('meta POST: no META_APP_SECRET configured returns 500', async () => {
    const h = createHandler({
      config: baseConfig({ metaAppSecret: '' }),
      errors: new ErrorBuffer(),
    });
    const r = await call(h, {
      method: 'POST',
      url: '/api/webhooks/meta',
      headers: { 'x-hub-signature-256': 'sha256=anything' },
      body: JSON.stringify({ object: 'page', entry: [] }),
    });
    assert.equal(r.status, 500);
    assert.equal(r.json.error, 'webhook_not_configured');
  });

  // ---------- error buffer ----------
  await test('errors: failed requests land in GET /api/debug/errors', async () => {
    const errors = new ErrorBuffer();
    const h = createHandler({ config: baseConfig(), errors });
    await call(h, { method: 'GET', url: '/nope' });
    await call(h, { method: 'GET', url: '/api/alpaca' });
    const r = await call(h, { method: 'GET', url: '/api/debug/errors' });
    assert.equal(r.status, 200);
    assert.equal(r.json.errors.length, 2);
    assert.equal(r.json.errors[0].status, 404);
    assert.ok(!JSON.stringify(r.json.errors).includes('test-app-secret'));
  });

  await test('errors: ring buffer caps at 50 entries', async () => {
    const errors = new ErrorBuffer();
    const h = createHandler({ config: baseConfig(), errors });
    for (let i = 0; i < 55; i++) {
      await call(h, { method: 'GET', url: '/nope-' + i });
    }
    const r = await call(h, { method: 'GET', url: '/api/debug/errors' });
    assert.equal(r.json.errors.length, 50);
    assert.equal(r.json.errors[49].path, '/nope-54');
  });

  await test('errors: verify token value never appears in the error buffer', async () => {
    const errors = new ErrorBuffer();
    const h = createHandler({ config: baseConfig(), errors });
    await call(h, {
      method: 'GET',
      url: '/api/webhooks/meta?hub.mode=subscribe&hub.verify_token=SECRET-TOKEN-123&hub.challenge=X',
    });
    const r = await call(h, { method: 'GET', url: '/api/debug/errors' });
    assert.equal(r.json.errors.length, 1);
    assert.ok(!r.body.includes('SECRET-TOKEN-123'));
    assert.ok(r.json.errors[0].path.includes('hub.verify_token=***'));
  });

  await test('routing: unknown route returns 404', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    const r = await call(h, { method: 'GET', url: '/unknown' });
    assert.equal(r.status, 404);
    assert.equal(r.json.error, 'not_found');
  });

  // ---------- security headers ----------
  await test('headers: every JSON response carries the security headers', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    const ok = await call(h, { method: 'GET', url: '/api/health' });
    const err = await call(h, { method: 'GET', url: '/unknown' });
    for (const r of [ok, err]) {
      assert.equal(r.headers['x-content-type-options'], 'nosniff');
      assert.equal(r.headers['x-frame-options'], 'DENY');
      assert.equal(r.headers['referrer-policy'], 'no-referrer');
      assert.equal(r.headers['cache-control'], 'no-store');
    }
  });

  await test('headers: proxied JSON responses also carry the security headers', async () => {
    const fetchMock = async () => ({
      status: 200,
      headers: { get: () => 'application/json' },
      text: async () => '{"account":"paper"}',
    });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, { method: 'GET', url: '/api/alpaca/account' });
    assert.equal(r.status, 200);
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.headers['x-frame-options'], 'DENY');
    assert.equal(r.headers['cache-control'], 'no-store');
  });

    // ---------- CORS (browser calls from *.figma.site + GitHub Pages) ----------
    await test('cors: OPTIONS preflight returns 204 with CORS headers', async () => {
          const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
          const r = await call(h, {
                  method: 'OPTIONS',
                  url: '/api/omega/ask',
                  headers: {
                            origin: 'https://cot-tacky-45821241.figma.site',
                            'access-control-request-method': 'POST',
                  },
          });
          assert.equal(r.status, 204);
          assert.equal(r.body, '');
          assert.equal(r.headers['access-control-allow-origin'], '*');
          assert.equal(r.headers['access-control-allow-methods'], 'GET, POST, OPTIONS');
          assert.equal(r.headers['access-control-allow-headers'], 'Content-Type');
    });

  await test('cors: POST /api/omega/ask response carries Access-Control-Allow-Origin', async () => {
          const { fetchMock } = geminiMock({ 'gemini-3.8-flash': ['Réponse OMEGA de test.'] });
          const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
          const r = await call(h, {
                  method: 'POST',
                  url: '/api/omega/ask',
                  headers: {
                            origin: 'https://cot-tacky-45821241.figma.site',
                            'content-type': 'application/json',
                  },
                  body: omegaBody('relay', 'triage', 'Bonjour, je veux un devis.'),
          });
          assert.equal(r.status, 200);
          assert.equal(r.json.answer, 'Réponse OMEGA de test.');
          assert.equal(r.headers['access-control-allow-origin'], '*');
          assert.equal(r.headers['access-control-allow-methods'], 'GET, POST, OPTIONS');
          assert.equal(r.headers['access-control-allow-headers'], 'Content-Type');
    });

  await test('cors: GET /api/health response carries the CORS headers', async () => {
          const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
          const r = await call(h, {
                  method: 'GET',
                  url: '/api/health',
                  headers: { origin: 'https://thastevefame.github.io' },
          });
          assert.equal(r.status, 200);
          assert.equal(r.headers['access-control-allow-origin'], '*');
          assert.equal(r.headers['access-control-allow-methods'], 'GET, POST, OPTIONS');
          assert.equal(r.headers['access-control-allow-headers'], 'Content-Type');
    });

  await test('cors: OPTIONS outside /api/* is not a preflight (404, no CORS)', async () => {
          const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
          const r = await call(h, { method: 'OPTIONS', url: '/other' });
          assert.equal(r.status, 404);
          assert.equal(r.headers['access-control-allow-origin'], undefined);
    });
  
  // ---------- health uptime ----------
  await test('health: GET /api/health includes uptimeSeconds (number >= 0)', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    const r = await call(h, { method: 'GET', url: '/api/health' });
    assert.equal(r.status, 200);
    assert.equal(typeof r.json.uptimeSeconds, 'number');
    assert.ok(r.json.uptimeSeconds >= 0);
  });

  // ---------- Alpaca proxy timeout ----------
  await test('alpaca proxy: fetch that never resolves returns 504 alpaca_timeout', async () => {
    const fetchMock = () => new Promise(() => {}); // never resolves, ignores the signal
    const errors = new ErrorBuffer();
    const h = createHandler({
      config: baseConfig({ alpacaTimeoutMs: 50 }),
      fetchImpl: fetchMock,
      errors,
    });
    const started = Date.now();
    const r = await call(h, { method: 'GET', url: '/api/alpaca/account' });
    const elapsed = Date.now() - started;
    assert.equal(r.status, 504);
    assert.equal(r.json.error, 'alpaca_timeout');
    assert.ok(elapsed < 2000, `timeout took ${elapsed} ms, expected ~50 ms`);
    const listed = await call(h, { method: 'GET', url: '/api/debug/errors' });
    assert.ok(listed.json.errors.some((e) => e.message === 'alpaca_timeout'));
  });

  // ---------- Alpaca proxy GET cache ----------
  await test('alpaca proxy cache: 2nd identical GET within TTL does not call fetch again', async () => {
    let calls = 0;
    const fetchMock = async () => {
      calls += 1;
      return {
        status: 200,
        headers: { get: () => 'application/json' },
        text: async () => '{"account":"paper"}',
      };
    };
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r1 = await call(h, { method: 'GET', url: '/api/alpaca/account' });
    const r2 = await call(h, { method: 'GET', url: '/api/alpaca/account' });
    assert.equal(calls, 1);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r2.body, r1.body);
  });

  await test('alpaca proxy cache: different query strings are different cache keys', async () => {
    let calls = 0;
    const fetchMock = async () => {
      calls += 1;
      return {
        status: 200,
        headers: { get: () => 'application/json' },
        text: async () => '{"ok":true}',
      };
    };
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    await call(h, { method: 'GET', url: '/api/alpaca/orders?status=open' });
    await call(h, { method: 'GET', url: '/api/alpaca/orders?status=all' });
    assert.equal(calls, 2);
  });

  await test('alpaca proxy cache: POST is never cached', async () => {
    let calls = 0;
    const fetchMock = async () => {
      calls += 1;
      return {
        status: 201,
        headers: { get: () => 'application/json' },
        text: async () => '{"id":"order-1"}',
      };
    };
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const body = JSON.stringify({ symbol: 'NVDA', qty: 1, side: 'buy', type: 'market' });
    await call(h, { method: 'POST', url: '/api/alpaca/orders', headers: { 'content-type': 'application/json' }, body });
    await call(h, { method: 'POST', url: '/api/alpaca/orders', headers: { 'content-type': 'application/json' }, body });
    assert.equal(calls, 2);
  });

  await test('alpaca proxy cache: upstream errors are never cached', async () => {
    let calls = 0;
    const fetchMock = async () => {
      calls += 1;
      if (calls === 1) {
        return { status: 500, headers: { get: () => 'application/json' }, text: async () => '{"error":"boom"}' };
      }
      return { status: 200, headers: { get: () => 'application/json' }, text: async () => '{"account":"paper"}' };
    };
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r1 = await call(h, { method: 'GET', url: '/api/alpaca/account' });
    const r2 = await call(h, { method: 'GET', url: '/api/alpaca/account' });
    assert.equal(r1.status, 500);
    assert.equal(r2.status, 200);
    assert.equal(calls, 2);
  });

  // ---------- rate limit ----------
  await test('rate limit: 121st request from one IP returns 429 rate_limited + Retry-After', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    let last = null;
    for (let i = 0; i < 121; i++) {
      last = await call(h, { method: 'GET', url: '/api/health' });
    }
    assert.equal(last.status, 429);
    assert.equal(last.json.error, 'rate_limited');
    assert.ok(last.headers['retry-after'], 'Retry-After header missing');
    assert.ok(Number(last.headers['retry-after']) >= 1);
  });

  await test('rate limit: a different IP is not affected by another IP hitting the limit', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    for (let i = 0; i < 120; i++) {
      await call(h, { method: 'GET', url: '/api/health', socket: { remoteAddress: '10.0.0.1' } });
    }
    const r = await call(h, { method: 'GET', url: '/api/health', socket: { remoteAddress: '10.0.0.2' } });
    assert.equal(r.status, 200);
  });

  // ---------- OMEGA AI (Gemini) ----------
  // Mock Gemini: returns a generateContent-shaped response. `scenarios`
  // maps a model name to a queue of responses (or a function).
  function geminiMock(scenarios) {
    const calls = [];
    const queues = {};
    for (const [model, list] of Object.entries(scenarios)) {
      queues[model] = Array.isArray(list) ? [...list] : [list];
    }
    const fetchMock = async (url, opts) => {
      const model = url.includes('gemini-3.5-flash-lite')
        ? 'gemini-3.5-flash-lite'
        : 'gemini-3.8-flash';
      calls.push({ url, model, headers: opts.headers || {}, body: opts.body });
      const next = (queues[model] || []).shift();
      if (typeof next === 'function') return next();
      if (next && next.status) {
        return {
          status: next.status,
          ok: next.status >= 200 && next.status < 300,
          headers: { get: () => 'application/json' },
          json: async () => next.json || { error: { message: 'upstream error' } },
          // next.text overrides the body (e.g. a non-JSON error page).
          text: async () =>
            typeof next.text === 'string'
              ? next.text
              : JSON.stringify(next.json || { error: { message: 'upstream error' } }),
        };
      }
      const text = typeof next === 'string' ? next : 'Réponse OMEGA de test.';
      return {
        status: 200,
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({
          candidates: [{ content: { parts: [{ text }] } }],
        }),
        text: async () =>
          JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }),
      };
    };
    return { fetchMock, calls };
  }

  function omegaBody(app, task, input) {
    return JSON.stringify({ app, task, input });
  }

  await test('config: loadConfig reads GEMINI_API_KEY + OMEGA_TIMEOUT_MS', async () => {
    const cfg = loadConfig({
      GEMINI_API_KEY: 'key-from-env',
      OMEGA_TIMEOUT_MS: '5000',
      PORT: '3000',
    });
    assert.equal(cfg.geminiApiKey, 'key-from-env');
    assert.equal(cfg.omegaTimeoutMs, 5000);
  });

  await test('config: OMEGA_TIMEOUT_MS defaults to 15000, invalid values fall back', async () => {
    assert.equal(loadConfig({}).omegaTimeoutMs, 15000);
    assert.equal(loadConfig({}).geminiApiKey, '');
    assert.equal(loadConfig({ OMEGA_TIMEOUT_MS: 'abc' }).omegaTimeoutMs, 15000);
    assert.equal(loadConfig({ OMEGA_TIMEOUT_MS: '-5' }).omegaTimeoutMs, 15000);
  });

  await test('omega: relay ask returns answer + model + latencyMs, cached:false', async () => {
    const { fetchMock, calls } = geminiMock({ 'gemini-3.8-flash': ['Brouillon prêt.'] });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST',
      url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('relay', 'triage', 'Bonjour, je veux un devis.'),
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.answer, 'Brouillon prêt.');
    assert.equal(r.json.model, 'gemini-3.8-flash');
    assert.equal(r.json.cached, false);
    assert.equal(typeof r.json.latencyMs, 'number');
    assert.ok(r.json.latencyMs >= 0);
    assert.equal(r.json.confidence, undefined);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.includes('gemini-3.8-flash'));
    assert.ok(!calls[0].url.includes(FAKE_KEY), 'key must never be in the URL');
    assert.equal(calls[0].headers['x-goog-api-key'], FAKE_KEY);
  });

  await test('omega: cascade on 429 — Flash 429 then Lite succeeds, model = Lite', async () => {
    const { fetchMock, calls } = geminiMock({
      'gemini-3.8-flash': [{ status: 429 }],
      'gemini-3.5-flash-lite': ['Réponse Lite.'],
    });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST',
      url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('relay', 'triage', 'Message test.'),
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.answer, 'Réponse Lite.');
    assert.equal(r.json.model, 'gemini-3.5-flash-lite');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].model, 'gemini-3.8-flash');
    assert.equal(calls[1].model, 'gemini-3.5-flash-lite');
  });

    await test('omega: cascade on timeout — Flash hangs then Lite succeeds, model = Lite', async () => {
    const { fetchMock, calls } = geminiMock({
      'gemini-3.8-flash': [() => new Promise(() => {})], // hangs, ignores the signal
      'gemini-3.5-flash-lite': ['Réponse Lite après timeout.'],
    });
    const h = createHandler({
      config: baseConfig({ omegaTimeoutMs: 60 }),
      fetchImpl: fetchMock,
      errors: new ErrorBuffer(),
    });
    const started = Date.now();
    const r = await call(h, {
      method: 'POST',
      url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('relay', 'triage', 'Message test.'),
    });
    const elapsed = Date.now() - started;
    assert.equal(r.status, 200);
    assert.equal(r.json.answer, 'Réponse Lite après timeout.');
    assert.equal(r.json.model, 'gemini-3.5-flash-lite');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].model, 'gemini-3.8-flash');
    assert.equal(calls[1].model, 'gemini-3.5-flash-lite');
    assert.ok(elapsed < 2000, `cascade on timeout took ${elapsed} ms, expected ~60 ms`);
  });
  await test('omega: both models 429 returns 502 omega_rate_limited', async () => {
    const { fetchMock, calls } = geminiMock({
      'gemini-3.8-flash': [{ status: 429 }],
      'gemini-3.5-flash-lite': [{ status: 429 }],
    });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST',
      url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('relay', 'triage', 'Message test.'),
    });
    assert.equal(r.status, 502);
    assert.equal(r.json.error, 'omega_rate_limited');
    assert.equal(calls.length, 2);
  });

  await test('omega: 404 upstream — Google status + message surface in 502 response', async () => {
    const { fetchMock, calls } = geminiMock({
      'gemini-3.8-flash': [
        {
          status: 404,
          json: {
            error: {
              code: 404,
              message:
                'models/gemini-3.8-flash is not found for API version v1beta, or is not supported for generateContent.',
              status: 'NOT_FOUND',
            },
          },
        },
      ],
    });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST',
      url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('relay', 'triage', 'Message test.'),
    });
    assert.equal(r.status, 502);
    assert.equal(r.json.error, 'omega_upstream_error');
    assert.equal(r.json.upstreamStatus, 404);
    assert.equal(
      r.json.upstreamMessage,
      'models/gemini-3.8-flash is not found for API version v1beta, or is not supported for generateContent.'
    );
    assert.equal(calls.length, 1); // UPSTREAM throws immediately, no cascade
    assert.ok(!r.body.includes(FAKE_KEY), 'key must never leak in the error response');
  });

  await test('omega: 403 upstream — Google status + message surface in 502 response', async () => {
    const { fetchMock } = geminiMock({
      'gemini-3.8-flash': [
        {
          status: 403,
          json: {
            error: {
              code: 403,
              message: 'API key not valid. Please pass a valid API key.',
              status: 'PERMISSION_DENIED',
            },
          },
        },
      ],
    });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST',
      url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('relay', 'triage', 'Message test.'),
    });
    assert.equal(r.status, 502);
    assert.equal(r.json.error, 'omega_upstream_error');
    assert.equal(r.json.upstreamStatus, 403);
    assert.equal(r.json.upstreamMessage, 'API key not valid. Please pass a valid API key.');
    assert.ok(!r.body.includes(FAKE_KEY), 'key must never leak in the error response');
  });

  await test('omega: non-JSON upstream body — status surfaces, message is empty', async () => {
    const { fetchMock } = geminiMock({
      'gemini-3.8-flash': [{ status: 500, text: '<html><body>Service Unavailable</body></html>' }],
    });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST',
      url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('relay', 'triage', 'Message test.'),
    });
    assert.equal(r.status, 502);
    assert.equal(r.json.error, 'omega_upstream_error');
    assert.equal(r.json.upstreamStatus, 500);
    assert.equal(r.json.upstreamMessage, '');
    assert.ok(!r.body.includes('Service Unavailable'), 'raw upstream body must not leak');
  });

  await test('omega: 429 with an error body still cascades (unchanged behaviour)', async () => {
    const { fetchMock, calls } = geminiMock({
      'gemini-3.8-flash': [
        { status: 429, json: { error: { message: 'Quota exceeded for quota metric.' } } },
      ],
      'gemini-3.5-flash-lite': ['Réponse Lite.'],
    });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST',
      url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('relay', 'triage', 'Message test.'),
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.answer, 'Réponse Lite.');
    assert.equal(r.json.model, 'gemini-3.5-flash-lite');
    assert.equal(r.json.upstreamStatus, undefined);
    assert.equal(r.json.upstreamMessage, undefined);
    assert.equal(calls.length, 2);
  });

  await test('omega: cache — 2nd identical call served from cache, no 2nd fetch', async () => {
    const { fetchMock, calls } = geminiMock({ 'gemini-3.8-flash': ['Première réponse.'] });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const opts = {
      method: 'POST',
      url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('relay', 'triage', 'Même message.'),
    };
    const r1 = await call(h, opts);
    const r2 = await call(h, opts);
    assert.equal(calls.length, 1);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r2.json.cached, true);
    assert.equal(r2.json.answer, 'Première réponse.');
    assert.equal(typeof r2.json.latencyMs, 'number');
  });

  await test('omega: cache — different input is a different cache key', async () => {
    const { fetchMock, calls } = geminiMock({ 'gemini-3.8-flash': ['R1', 'R2'] });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('relay', 'triage', 'Message A.'),
    });
    await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('relay', 'triage', 'Message B.'),
    });
    assert.equal(calls.length, 2);
  });

  await test('omega: cache — expired TTL triggers a fresh fetch', async () => {
    const { fetchMock, calls } = geminiMock({ 'gemini-3.8-flash': ['V1', 'V2'] });
    const omega = new OmegaClient({
      apiKey: FAKE_KEY,
      timeoutMs: 5000,
      fetchImpl: fetchMock,
      cacheTtls: { relay: 50 },
    });
    const h = createHandler({ config: baseConfig(), omega, errors: new ErrorBuffer() });
    const opts = {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('relay', 'triage', 'Message TTL.'),
    };
    const r1 = await call(h, opts);
    assert.equal(r1.json.answer, 'V1');
    await new Promise((resolve) => setTimeout(resolve, 70));
    const r2 = await call(h, opts);
    assert.equal(calls.length, 2);
    assert.equal(r2.json.answer, 'V2');
    assert.equal(r2.json.cached, false);
  });

  await test('omega: coalescing — 2 simultaneous identical calls share 1 fetch', async () => {
    let calls = 0;
    const fetchMock = async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 30));
      return {
        status: 200,
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({
          candidates: [{ content: { parts: [{ text: 'Réponse partagée.' }] } }],
        }),
        text: async () => '{}',
      };
    };
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const opts = {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('business_ultimum', 'brief', 'Décision X.'),
    };
    const [r1, r2] = await Promise.all([call(h, opts), call(h, opts)]);
    assert.equal(calls, 1);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r1.json.answer, 'Réponse partagée.');
    assert.equal(r2.json.answer, 'Réponse partagée.');
  });

  await test('omega: fetch that never resolves returns 504 omega_timeout', async () => {
    const fetchMock = () => new Promise(() => {}); // never resolves, ignores the signal
    const h = createHandler({
      config: baseConfig({ omegaTimeoutMs: 50 }),
      fetchImpl: fetchMock,
      errors: new ErrorBuffer(),
    });
    const started = Date.now();
    const r = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('relay', 'triage', 'Message test.'),
    });
    const elapsed = Date.now() - started;
    assert.equal(r.status, 504);
    assert.equal(r.json.error, 'omega_timeout');
    assert.ok(elapsed < 2000, `timeout took ${elapsed} ms, expected ~50 ms`);
  });

  await test('omega: no API key configured returns 503 omega_unavailable', async () => {
    const { fetchMock, calls } = geminiMock({ 'gemini-3.8-flash': ['Ne doit pas être appelé.'] });
    const h = createHandler({
      config: baseConfig({ geminiApiKey: '' }),
      fetchImpl: fetchMock,
      errors: new ErrorBuffer(),
    });
    const r = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('relay', 'triage', 'Message test.'),
    });
    assert.equal(r.status, 503);
    assert.equal(r.json.error, 'omega_unavailable');
    assert.equal(calls.length, 0);
  });

  await test('omega: invalid app returns 400 invalid_omega_request', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('tiktok', 'triage', 'Message test.'),
    });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'invalid_omega_request');
  });

    await test('omega: omega_ai ask passes validation (deterministic escalation, no model call)', async () => {
    // Escalation replies are deterministic: they prove the request passes
    // validation (200, not 400 invalid_omega_request) without needing a
    // Gemini key or a network call.
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('omega_ai', 'customer_service', 'Je veux un remboursement.'),
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.model, 'deterministic');
    assert.ok(r.json.answer.includes('transmise'));
  });

  await test('omega: omega_ai ask calls Gemini with the OMEGA AI system prompt, temperature 0.7', async () => {
    const { fetchMock, calls } = geminiMock({ 'gemini-3.8-flash': ['Réponse OMEGA.'] });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('omega_ai', 'customer_service', 'Quels sont vos tarifs ?'),
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.answer, 'Réponse OMEGA.');
    assert.equal(r.json.model, 'gemini-3.8-flash');
    assert.equal(calls.length, 1);
    const sent = JSON.parse(calls[0].body);
    const systemPrompt = sent.system_instruction.parts[0].text;
    assert.ok(systemPrompt.includes('OMEGA AI'), 'system prompt must name OMEGA AI');
    assert.ok(systemPrompt.includes('doctoral'), 'system prompt must state the doctoral level');
    assert.equal(sent.generationConfig.temperature, 0.7);
    // Frozen facts for the OMEGA AI product travel with the request.
    const modelInput = sent.contents[0].parts[0].text;
    assert.ok(modelInput.includes('cot-tacky-45821241.figma.site'));
    assert.ok(modelInput.includes('1,99 $/mois'));
  });

  await test('omega: near-miss app "omega" (sans _ai) still returns 400', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('omega', 'triage', 'Message test.'),
    });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'invalid_omega_request');
  });

await test('omega: empty task or empty input returns 400', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    const noTask = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('relay', '   ', 'Message test.'),
    });
    assert.equal(noTask.status, 400);
    const noInput = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('relay', 'triage', ''),
    });
    assert.equal(noInput.status, 400);
  });

  await test('omega: invalid JSON body returns 400 invalid_json', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'invalid_json');
  });

  await test('omega marketpulse: JSON prediction returns confidence 0-100 + disclaimer', async () => {
    const { fetchMock } = geminiMock({
      'gemini-3.8-flash': ['{"answer": "Signal haussier sur NVDA.", "confidence": 82}'],
    });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('marketpulse', 'prediction', 'NVDA, RSI 62, volume en hausse.'),
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.answer, 'Signal haussier sur NVDA.\n\nPas un conseil financier.');
    assert.equal(r.json.confidence, 82);
    assert.ok(r.json.confidence >= 0 && r.json.confidence <= 100);
    assert.ok(r.json.answer.includes('Pas un conseil financier'));
    assert.equal(r.json.model, 'gemini-3.8-flash');
  });

  await test('omega marketpulse: disclaimer already present is not duplicated', async () => {
    const { fetchMock } = geminiMock({
      'gemini-3.8-flash': ['{"answer": "Attendre. Pas un conseil financier.", "confidence": 45}'],
    });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('marketpulse', 'prediction', 'BTC, volatilité haute.'),
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.confidence, 45);
    assert.equal((r.json.answer.match(/Pas un conseil financier/g) || []).length, 1);
  });

  await test('omega marketpulse: response without confidence is rejected (502)', async () => {
    const { fetchMock, calls } = geminiMock({
      'gemini-3.8-flash': ['Signal haussier, achetez sans hésiter.'],
    });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('marketpulse', 'prediction', 'NVDA.'),
    });
    assert.equal(r.status, 502);
    assert.equal(r.json.error, 'omega_invalid_response');
    assert.equal(calls.length, 1);
  });

  await test('omega: upstream 500 is never cached — retry succeeds with a 2nd fetch', async () => {
    const { fetchMock, calls } = geminiMock({
      'gemini-3.8-flash': [{ status: 500 }, 'Succès après erreur.'],
    });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const opts = {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('relay', 'triage', 'Message test.'),
    };
    const r1 = await call(h, opts);
    assert.equal(r1.status, 502);
    assert.equal(r1.json.error, 'omega_upstream_error');
    const r2 = await call(h, opts);
    assert.equal(r2.status, 200);
    assert.equal(r2.json.answer, 'Succès après erreur.');
    assert.equal(calls.length, 2);
  });

  await test('omega: security headers present on omega responses (200 + error)', async () => {
    const { fetchMock } = geminiMock({ 'gemini-3.8-flash': ['OK.'] });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const ok = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('relay', 'triage', 'Message test.'),
    });
    const err = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('relay', 'triage', ''),
    });
    for (const r of [ok, err]) {
      assert.equal(r.headers['x-content-type-options'], 'nosniff');
      assert.equal(r.headers['x-frame-options'], 'DENY');
      assert.equal(r.headers['cache-control'], 'no-store');
    }
  });

  await test('omega: API key never appears in any HTTP response or log line', async () => {
    const { fetchMock } = geminiMock({
      'gemini-3.8-flash': [
        '{"answer": "Signal haussier.", "confidence": 70}',
        'Brouillon prêt.',
      ],
    });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const logs = [];
    const origLog = console.log;
    console.log = (...args) => logs.push(args.join(' '));
    try {
      const r1 = await call(h, {
        method: 'POST', url: '/api/omega/ask',
        headers: { 'content-type': 'application/json' },
        body: omegaBody('marketpulse', 'prediction', 'NVDA.'),
      });
      const r2 = await call(h, {
        method: 'POST', url: '/api/omega/ask',
        headers: { 'content-type': 'application/json' },
        body: omegaBody('relay', 'triage', 'Message test.'),
      });
      const r3 = await call(h, {
        method: 'POST', url: '/api/omega/ask',
        headers: { 'content-type': 'application/json' },
        body: omegaBody('relay', 'triage', ''),
      });
      const r4 = await call(h, { method: 'GET', url: '/api/debug/errors' });
      for (const r of [r1, r2, r3, r4]) {
        assert.ok(!r.body.includes(FAKE_KEY), 'key leaked in HTTP response');
      }
      assert.ok(!logs.join('\n').includes(FAKE_KEY), 'key leaked in logs');
    } finally {
      console.log = origLog;
    }
  });

  // ---------- OMEGA AI web research (DuckDuckGo, no API key) ----------
  // Fake DuckDuckGo HTML page: 3 results (plain link, uddg redirect link,
  // entities + bold snippet). NEVER fetched from the real web.
  const DDG_FIXTURE = [
    '<html><body>',
    '<div class="result results_links results_links_deep web-result ">',
    '<div class="links_main links_deep result__body">',
    '<h2 class="result__title"><a rel="nofollow" class="result__a" href="https://example.com/alpha">Alpha &amp; Omega</a></h2>',
    '<a class="result__snippet" href="https://example.com/alpha">First snippet about alpha.</a>',
    '</div></div>',
    '<div class="result results_links results_links_deep web-result ">',
    '<div class="links_main links_deep result__body">',
    '<h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fbeta%3Fx%3D1&amp;rut=abc">Beta Title</a></h2>',
    '<a class="result__snippet" href="https://example.com/beta">Second snippet.</a>',
    '</div></div>',
    '<div class="result results_links results_links_deep web-result ">',
    '<div class="links_main links_deep result__body">',
    '<h2 class="result__title"><a rel="nofollow" class="result__a" href="https://example.com/gamma">Gamma &lt;Test&gt;</a></h2>',
    '<div class="result__snippet">Third snippet with <b>bold</b> text.</div>',
    '</div></div>',
    '</body></html>',
  ].join('\n');

  function ddgFetchMock(html, status = 200) {
    return async (url) => {
      if (!String(url).includes('html.duckduckgo.com')) {
        throw new Error('unexpected URL in DDG mock: ' + url);
      }
      return {
        status,
        ok: status >= 200 && status < 300,
        headers: { get: () => 'text/html' },
        text: async () => html,
      };
    };
  }

  await test('websearch: parses DuckDuckGo HTML (titles, urls, snippets)', async () => {
    const results = await searchWeb('test query', { fetchFn: ddgFetchMock(DDG_FIXTURE) });
    assert.equal(results.length, 3);
    assert.equal(results[0].title, 'Alpha & Omega');
    assert.equal(results[0].url, 'https://example.com/alpha');
    assert.equal(results[0].snippet, 'First snippet about alpha.');
    assert.equal(results[1].title, 'Beta Title');
    assert.equal(results[1].url, 'https://example.com/beta?x=1');
    assert.equal(results[1].snippet, 'Second snippet.');
    assert.equal(results[2].title, 'Gamma <Test>');
    assert.equal(results[2].url, 'https://example.com/gamma');
    assert.equal(results[2].snippet, 'Third snippet with bold text.');
  });

  await test('websearch: parseDuckDuckGo caps results at maxResults (5 by default)', async () => {
    let html = '<html><body>';
    for (let i = 1; i <= 7; i += 1) {
      html += `<div class="result"><a class="result__a" href="https://example.com/${i}">Result ${i}</a>`
        + `<a class="result__snippet" href="https://example.com/${i}">Snippet ${i}.</a></div>`;
    }
    html += '</body></html>';
    assert.equal(parseDuckDuckGo(html).length, 5);
    assert.equal(parseDuckDuckGo(html, 2).length, 2);
    assert.equal(parseDuckDuckGo(html)[0].url, 'https://example.com/1');
    assert.equal(parseDuckDuckGo('').length, 0);
    assert.equal(parseDuckDuckGo(null).length, 0);
  });

  await test('websearch: query is URL-encoded and sent to html.duckduckgo.com', async () => {
    let seenUrl = null;
    const fetchMock = async (url) => {
      seenUrl = url;
      return { status: 200, ok: true, headers: { get: () => 'text/html' }, text: async () => '' };
    };
    await searchWeb('salon de thé & café', { fetchFn: fetchMock });
    assert.ok(seenUrl.startsWith('https://html.duckduckgo.com/html/?q='));
    assert.ok(seenUrl.includes('salon%20de%20th%C3%A9%20%26%20caf%C3%A9'));
  });

  await test('websearch: fetch error / non-2xx / timeout / empty query return []', async () => {
    const throwing = async () => {
      throw new Error('ECONNREFUSED');
    };
    assert.deepEqual(await searchWeb('x', { fetchFn: throwing }), []);
    assert.deepEqual(await searchWeb('x', { fetchFn: ddgFetchMock('', 500) }), []);
    assert.deepEqual(await searchWeb('   ', { fetchFn: ddgFetchMock(DDG_FIXTURE) }), []);
    const never = () => new Promise(() => {}); // never resolves, ignores the signal
    const started = Date.now();
    assert.deepEqual(await searchWeb('x', { fetchFn: never, timeoutMs: 50 }), []);
    assert.ok(Date.now() - started < 2000, 'search timeout took too long');
  });

  await test('websearch fetchPageText: strips scripts/styles/comments, readable text only', async () => {
    const html = '<html><head><style>.x{color:red}</style>'
      + '<script>var secret = "nope";</script></head>'
      + '<body><!-- a comment --><h1>Hello World</h1><p>Some text &amp; more.</p></body></html>';
    const fetchMock = async () => ({
      status: 200, ok: true, headers: { get: () => 'text/html' }, text: async () => html,
    });
    const text = await fetchPageText('https://example.com/page', { fetchFn: fetchMock });
    assert.ok(text.includes('Hello World'));
    assert.ok(text.includes('Some text & more.'));
    assert.ok(!text.includes('nope'), 'script content leaked');
    assert.ok(!text.includes('color:red'), 'style content leaked');
    assert.ok(!text.includes('a comment'), 'comment leaked');
  });

  await test('websearch fetchPageText: bounded to maxChars, failures return empty string', async () => {
    const html = '<html><body><p>' + 'a'.repeat(200) + '</p></body></html>';
    const fetchMock = async () => ({
      status: 200, ok: true, headers: { get: () => 'text/html' }, text: async () => html,
    });
    const text = await fetchPageText('https://example.com/page', { fetchFn: fetchMock, maxChars: 20 });
    assert.equal(text.length, 20);
    assert.deepEqual(await fetchPageText('https://example.com/404', {
      fetchFn: async () => ({ status: 404, ok: false, text: async () => '' }),
    }), '');
    assert.deepEqual(await fetchPageText('https://example.com/x', {
      fetchFn: async () => {
        throw new Error('boom');
      },
    }), '');
    assert.deepEqual(await fetchPageText('  ', { fetchFn: fetchMock }), '');
  });

  // ---------- OMEGA AI research (client level, fake search + fake Gemini) ----------
  const FAKE_RESULTS = [
    { title: 'Alpha & Omega', url: 'https://example.com/alpha', snippet: 'First snippet about alpha.' },
    { title: 'Beta Title', url: 'https://example.com/beta?x=1', snippet: 'Second snippet.' },
  ];

  await test('omega research: task research searches the web and returns sources', async () => {
    let searched = null;
    const searchFn = async (query) => {
      searched = query;
      return FAKE_RESULTS;
    };
    const { fetchMock, calls } = geminiMock({ 'gemini-3.8-flash': ['Réponse basée sur les sources.'] });
    const omega = new OmegaClient({ apiKey: FAKE_KEY, fetchImpl: fetchMock, searchFn });
    const r = await omega.ask({ app: 'business_ultimum', task: 'research', input: 'prix du café en 2026' });
    assert.equal(r.answer, 'Réponse basée sur les sources.');
    assert.equal(searched, 'prix du café en 2026');
    assert.deepEqual(r.sources, [
      { title: 'Alpha & Omega', url: 'https://example.com/alpha' },
      { title: 'Beta Title', url: 'https://example.com/beta?x=1' },
    ]);
    // The model prompt must contain the search results (title + URL + snippet).
    const prompt = JSON.parse(calls[0].body).contents[0].parts[0].text;
    assert.ok(prompt.includes('prix du café en 2026'));
    assert.ok(prompt.includes('Alpha & Omega'));
    assert.ok(prompt.includes('https://example.com/alpha'));
    assert.ok(prompt.includes('First snippet about alpha.'));
    assert.equal(calls.length, 1);
  });

  await test('omega research: research:true with another task also searches', async () => {
    let searched = 0;
    const searchFn = async () => {
      searched += 1;
      return FAKE_RESULTS;
    };
    const { fetchMock } = geminiMock({ 'gemini-3.8-flash': ['Brief prêt.'] });
    const omega = new OmegaClient({ apiKey: FAKE_KEY, fetchImpl: fetchMock, searchFn });
    const r = await omega.ask({ app: 'business_ultimum', task: 'brief', input: 'Décision X.', research: true });
    assert.equal(searched, 1);
    assert.equal(r.sources.length, 2);
    assert.equal(r.answer, 'Brief prêt.');
  });

  await test('omega research: no research flag and no research task = no search, no sources', async () => {
    let searched = 0;
    const searchFn = async () => {
      searched += 1;
      return FAKE_RESULTS;
    };
    const { fetchMock } = geminiMock({ 'gemini-3.8-flash': ['Brouillon prêt.'] });
    const omega = new OmegaClient({ apiKey: FAKE_KEY, fetchImpl: fetchMock, searchFn });
    const r = await omega.ask({ app: 'relay', task: 'triage', input: 'Message test.' });
    assert.equal(searched, 0);
    assert.equal(r.sources, undefined);
    assert.equal(r.answer, 'Brouillon prêt.');
  });

  await test('omega research: search failure or empty results never blocks the answer', async () => {
    const { fetchMock } = geminiMock({ 'gemini-3.8-flash': ['Réponse sans sources.', 'Réponse sans sources.'] });
    const failing = new OmegaClient({
      apiKey: FAKE_KEY,
      fetchImpl: fetchMock,
      searchFn: async () => {
        throw new Error('search down');
      },
    });
    const r1 = await failing.ask({ app: 'relay', task: 'research', input: 'Question A.' });
    assert.equal(r1.answer, 'Réponse sans sources.');
    assert.deepEqual(r1.sources, []);
    const empty = new OmegaClient({
      apiKey: FAKE_KEY,
      fetchImpl: fetchMock,
      searchFn: async () => [],
    });
    const r2 = await empty.ask({ app: 'relay', task: 'research', input: 'Question B.' });
    assert.equal(r2.answer, 'Réponse sans sources.');
    assert.deepEqual(r2.sources, []);
  });

  await test('omega research: cache key separates research from plain calls', async () => {
    let searched = 0;
    const searchFn = async () => {
      searched += 1;
      return FAKE_RESULTS;
    };
    const { fetchMock, calls } = geminiMock({ 'gemini-3.8-flash': ['R1', 'R2'] });
    const omega = new OmegaClient({ apiKey: FAKE_KEY, fetchImpl: fetchMock, searchFn });
    const r1 = await omega.ask({ app: 'relay', task: 'triage', input: 'Même question.', research: true });
    const r2 = await omega.ask({ app: 'relay', task: 'triage', input: 'Même question.' });
    assert.equal(searched, 1, 'plain call must not search');
    assert.equal(calls.length, 2, 'research and plain calls are different cache keys');
    assert.equal(r1.sources.length, 2);
    assert.equal(r2.sources, undefined);
    // Second identical research call is served from cache (with sources).
    const r3 = await omega.ask({ app: 'relay', task: 'triage', input: 'Même question.', research: true });
    assert.equal(calls.length, 2);
    assert.equal(r3.cached, true);
    assert.equal(r3.sources.length, 2);
    assert.equal(searched, 1);
  });

  // ---------- OMEGA AI research (HTTP level, real searchWeb wiring) ----------
  // One fetch mock serves both upstreams: DuckDuckGo HTML for duckduckgo.com,
  // a Gemini generateContent response for generativelanguage.googleapis.com.
  function ddgAndGeminiMock(ddgHtml, geminiText) {
    const calls = { ddg: 0, gemini: 0, urls: [] };
    const fetchMock = async (url) => {
      calls.urls.push(String(url));
      if (String(url).includes('duckduckgo.com')) {
        calls.ddg += 1;
        return { status: 200, ok: true, headers: { get: () => 'text/html' }, text: async () => ddgHtml };
      }
      calls.gemini += 1;
      return {
        status: 200,
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({ candidates: [{ content: { parts: [{ text: geminiText }] } }] }),
        text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: geminiText }] } }] }),
      };
    };
    return { fetchMock, calls };
  }

  await test('omega research HTTP: task research returns sources, search + model each called once', async () => {
    const { fetchMock, calls } = ddgAndGeminiMock(DDG_FIXTURE, 'Réponse basée sur les sources.');
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app: 'business_ultimum', task: 'research', input: 'prix du café en 2026' }),
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.answer, 'Réponse basée sur les sources.');
    assert.equal(calls.ddg, 1);
    assert.equal(calls.gemini, 1);
    assert.equal(r.json.sources.length, 3);
    assert.equal(r.json.sources[0].title, 'Alpha & Omega');
    assert.equal(r.json.sources[0].url, 'https://example.com/alpha');
    assert.ok(calls.urls.some((u) => u.includes('html.duckduckgo.com')));
  });

  await test('omega research HTTP: research:true works with any task, research:false does not search', async () => {
    const { fetchMock, calls } = ddgAndGeminiMock(DDG_FIXTURE, 'Brief prêt.');
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const withFlag = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app: 'business_ultimum', task: 'brief', input: 'Décision X.', research: true }),
    });
    assert.equal(withFlag.status, 200);
    assert.equal(withFlag.json.sources.length, 3);
    const withoutFlag = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app: 'business_ultimum', task: 'brief', input: 'Décision Y.' }),
    });
    assert.equal(withoutFlag.status, 200);
    assert.equal(withoutFlag.json.sources, undefined);
    assert.equal(calls.ddg, 1, 'only the research:true call must search');
    assert.equal(calls.gemini, 2);
    // A non-boolean research value is treated as false.
    const stringFlag = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app: 'relay', task: 'triage', input: 'Message test.', research: 'yes' }),
    });
    assert.equal(stringFlag.status, 200);
    assert.equal(stringFlag.json.sources, undefined);
    assert.equal(calls.ddg, 1);
  });

  await test('omega research HTTP: 2nd identical research call is cached (no 2nd search, sources kept)', async () => {
    const { fetchMock, calls } = ddgAndGeminiMock(DDG_FIXTURE, 'Réponse basée sur les sources.');
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const opts = {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app: 'relay', task: 'research', input: 'Même question.' }),
    };
    const r1 = await call(h, opts);
    const r2 = await call(h, opts);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r2.json.cached, true);
    assert.equal(calls.ddg, 1);
    assert.equal(calls.gemini, 1);
    assert.equal(r2.json.sources.length, 3);
    assert.equal(r2.json.sources[0].url, 'https://example.com/alpha');
  });

  // ---------- Support autoresponder (OMEGA AI, famesoftwaresupport@gmail.com) ----------
  // Fake Gmail (in-memory, nothing is ever really sent) + fake OMEGA.
  const FIXED_NOW = Date.parse('2026-11-28T12:00:00.000Z');
  const DAY_MS = 24 * 60 * 60 * 1000;

  function fakeGmail(messages = []) {
    const store = new Map(messages.map((m) => [m.id, { ...m }]));
    const sent = [];
    return {
      sent,
      isConfigured() {
        return true;
      },
      async listUnread() {
        return [...store.values()]
          .filter((m) => m.unread !== false)
          .map((m) =>
            m.summaryOnly ? { id: m.id, threadId: m.threadId } : { ...m }
          );
      },
      async getMessage(id) {
        const m = store.get(id);
        return m ? { ...m } : null;
      },
      async sendReply(threadId, text) {
        sent.push({ threadId, text });
        return { ok: true };
      },
    };
  }

  function fakeOmega(answer = 'Merci pour votre message. Réponse test.') {
    const calls = [];
    return {
      calls,
      async ask({ app, task, input }) {
        calls.push({ app, task, input });
        return { answer, model: 'fake', cached: false, latencyMs: 0 };
      },
    };
  }

  function makeResponder(gmail, omega, nowFn) {
    return new SupportResponder({ gmail, omega, now: nowFn || (() => FIXED_NOW) });
  }

  function supportHandler(responder) {
    return createHandler({ config: baseConfig(), errors: new ErrorBuffer(), support: responder });
  }

  const QUESTION = {
    id: 'm1',
    threadId: 't1',
    from: 'client@example.com',
    subject: 'Question sur Relay',
    body: 'Bonjour, combien coûte Relay Pro par mois ?',
  };

  await test('support classify: plain question is answered', async () => {
    assert.deepEqual(classifyMessage(QUESTION), { action: 'answer' });
  });

  await test('support classify: plain payment question is answered (narrow block-list)', async () => {
    assert.deepEqual(
      classifyMessage({ ...QUESTION, body: 'Comment payer mon abonnement ?' }),
      { action: 'answer' }
    );
  });

  await test('support classify: refund request is flagged, never answered', async () => {
    assert.deepEqual(
      classifyMessage({ ...QUESTION, body: 'Je demande un remboursement de mon abonnement.' }),
      { action: 'skip', reason: 'refund' }
    );
  });

  await test('support classify: password request is flagged', async () => {
    assert.deepEqual(
      classifyMessage({ ...QUESTION, body: 'J’ai oublié mon mot de passe, envoyez-le moi.' }),
      { action: 'skip', reason: 'password' }
    );
  });

  await test('support classify: banking / card question is flagged', async () => {
    assert.deepEqual(
      classifyMessage({ ...QUESTION, body: 'Puis-je payer par carte de crédit ? Voici mon numéro de carte.' }),
      { action: 'skip', reason: 'banking' }
    );
    assert.deepEqual(
      classifyMessage({ ...QUESTION, body: 'Quel est votre compte bancaire pour le virement ?' }),
      { action: 'skip', reason: 'banking' }
    );
  });

  await test('support classify: money transfer request is flagged', async () => {
    assert.deepEqual(
      classifyMessage({ ...QUESTION, body: 'Envoyez-moi un virement de 500 $ par Western Union.' }),
      { action: 'skip', reason: 'money_transfer' }
    );
  });

  await test('support classify: phishing is flagged', async () => {
    assert.deepEqual(
      classifyMessage({ ...QUESTION, body: 'Votre compte est suspendu, vérifiez votre compte en cliquant ici pour le réactiver.' }),
      { action: 'skip', reason: 'phishing' }
    );
  });

  await test('support classify: empty message and self-mail are skipped', async () => {
    assert.deepEqual(
      classifyMessage({ ...QUESTION, body: '   ', subject: '' }),
      { action: 'skip', reason: 'empty' }
    );
    assert.deepEqual(
      classifyMessage({ ...QUESTION, from: 'famesoftwaresupport@gmail.com' }),
      { action: 'skip', reason: 'self' }
    );
  });

  await test('support checkInbox: one question gets one OMEGA reply in its thread', async () => {
    const gmail = fakeGmail([QUESTION]);
    const omega = fakeOmega('Relay Pro coûte 9,99 $/mois. L\u2019équipe Fame Software.');
    const responder = makeResponder(gmail, omega);
    const r = await responder.checkInbox();
    assert.equal(r.checked, 1);
    assert.equal(r.replied, 1);
    assert.equal(r.skipped, 0);
    assert.equal(r.flagged, 0);
    assert.equal(gmail.sent.length, 1);
    assert.equal(gmail.sent[0].threadId, 't1');
    assert.ok(gmail.sent[0].text.includes('9,99'));
    assert.equal(omega.calls.length, 1);
    assert.equal(omega.calls[0].app, 'business_ultimum');
    assert.equal(omega.calls[0].task, 'support_reply');
    assert.ok(omega.calls[0].input.includes('PayPal.me/thastevefame'));
    assert.ok(omega.calls[0].input.includes('14 jours'));
    assert.equal(responder.counters.replied, 1);
    assert.equal(responder.status().log.length, 1);
    assert.equal(responder.status().log[0].action, 'replied');
    assert.equal(responder.status().log[0].from, 'c***@example.com');
  });

  await test('support checkInbox: summary-only message is fetched with getMessage', async () => {
    const gmail = fakeGmail([{ ...QUESTION, summaryOnly: true }]);
    const omega = fakeOmega();
    const responder = makeResponder(gmail, omega);
    const r = await responder.checkInbox();
    assert.equal(r.replied, 1);
    assert.equal(gmail.sent.length, 1);
  });

  await test('support checkInbox: two messages in one thread, same day — only one reply', async () => {
    const gmail = fakeGmail([
      QUESTION,
      { ...QUESTION, id: 'm2', body: 'Et pour MarketPulse ?' },
    ]);
    const responder = makeResponder(gmail, fakeOmega());
    const r = await responder.checkInbox();
    assert.equal(r.checked, 2);
    assert.equal(r.replied, 1);
    assert.equal(r.skipped, 1);
    assert.equal(r.results[1].reason, 'already_replied_today');
    assert.equal(gmail.sent.length, 1);
  });

  await test('support checkInbox: same thread next day is answered again', async () => {
    let nowMs = FIXED_NOW;
    const gmail = fakeGmail([QUESTION]);
    const responder = makeResponder(gmail, fakeOmega(), () => nowMs);
    const r1 = await responder.checkInbox();
    assert.equal(r1.replied, 1);
    nowMs += DAY_MS; // next day, new unread message in the same thread
    gmail.sent.length = 0;
    const r2 = await responder.checkInbox();
    assert.equal(r2.replied, 1);
    assert.equal(gmail.sent.length, 1);
  });

  await test('support checkInbox: blocked message is flagged for Steve, never sent', async () => {
    const gmail = fakeGmail([
      { ...QUESTION, id: 'm9', threadId: 't9', body: 'Je veux un remboursement immédiat.' },
    ]);
    const omega = fakeOmega();
    const responder = makeResponder(gmail, omega);
    const r = await responder.checkInbox();
    assert.equal(r.replied, 0);
    assert.equal(r.flagged, 1);
    assert.equal(r.results[0].action, 'flagged');
    assert.equal(r.results[0].reason, 'refund');
    assert.equal(gmail.sent.length, 0);
    assert.equal(omega.calls.length, 0);
    assert.equal(responder.counters.flagged, 1);
  });

  await test('support checkInbox: kill switch blocks everything, off works again', async () => {
    const gmail = fakeGmail([QUESTION]);
    const responder = makeResponder(gmail, fakeOmega());
    assert.equal(responder.setKillSwitch(true), true);
    const blocked = await responder.checkInbox();
    assert.equal(blocked.killSwitch, true);
    assert.equal(blocked.checked, 0);
    assert.equal(blocked.replied, 0);
    assert.equal(gmail.sent.length, 0);
    assert.equal(responder.setKillSwitch(false), false);
    const ok = await responder.checkInbox();
    assert.equal(ok.replied, 1);
    assert.equal(gmail.sent.length, 1);
  });

  await test('support checkInbox: OMEGA failure sends nothing, reason omega_error', async () => {
    const gmail = fakeGmail([QUESTION]);
    const badOmega = { async ask() { throw new Error('gemini down'); } };
    const responder = makeResponder(gmail, badOmega);
    const r = await responder.checkInbox();
    assert.equal(r.replied, 0);
    assert.equal(r.results[0].reason, 'omega_error');
    assert.equal(gmail.sent.length, 0);
  });

  await test('support checkInbox: no OMEGA client sends nothing, reason omega_unavailable', async () => {
    const gmail = fakeGmail([QUESTION]);
    const responder = makeResponder(gmail, null);
    const r = await responder.checkInbox();
    assert.equal(r.replied, 0);
    assert.equal(r.results[0].reason, 'omega_unavailable');
    assert.equal(gmail.sent.length, 0);
  });

  await test('support null client: not connected, check is a no-op, send refuses', async () => {
    const nullClient = createNullGmailClient();
    assert.equal(nullClient.isConfigured(), false);
    assert.deepEqual(await nullClient.listUnread(), []);
    assert.equal(await nullClient.getMessage('x'), null);
    await assert.rejects(
      () => nullClient.sendReply('t', 'hi'),
      (err) => err && err.code === 'gmail_not_configured'
    );
    const responder = makeResponder(nullClient, fakeOmega());
    assert.equal(responder.status().connected, false);
    const r = await responder.checkInbox();
    assert.equal(r.connected, false);
    assert.equal(r.checked, 0);
    assert.equal(r.replied, 0);
  });

  await test('support HTTP: status with the null client reports not connected', async () => {
    const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer() });
    const r = await call(h, { method: 'GET', url: '/api/support/status' });
    assert.equal(r.status, 200);
    assert.equal(r.json.connected, false);
    assert.equal(r.json.killSwitch, false);
    assert.deepEqual(r.json.counters, { checked: 0, replied: 0, skipped: 0, flagged: 0 });
    assert.deepEqual(r.json.log, []);
  });

  await test('support HTTP: check answers once, second check same day answers nothing', async () => {
    const gmail = fakeGmail([QUESTION]);
    const responder = makeResponder(gmail, fakeOmega());
    const h = supportHandler(responder);
    const r1 = await call(h, { method: 'POST', url: '/api/support/check' });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.replied, 1);
    assert.equal(r1.json.checked, 1);
    assert.equal(gmail.sent.length, 1);
    const r2 = await call(h, { method: 'POST', url: '/api/support/check' });
    assert.equal(r2.status, 200);
    assert.equal(r2.json.replied, 0);
    assert.equal(r2.json.skipped, 1);
    assert.equal(gmail.sent.length, 1);
  });

  await test('support HTTP: kill switch via endpoint blocks check, off restores it', async () => {
    const gmail = fakeGmail([QUESTION]);
    const h = supportHandler(makeResponder(gmail, fakeOmega()));
    const on = await call(h, {
      method: 'POST', url: '/api/support/kill',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(on.status, 200);
    assert.equal(on.json.killSwitch, true);
    const blocked = await call(h, { method: 'POST', url: '/api/support/check' });
    assert.equal(blocked.status, 200);
    assert.equal(blocked.json.replied, 0);
    assert.equal(gmail.sent.length, 0);
    const off = await call(h, {
      method: 'POST', url: '/api/support/kill',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(off.status, 200);
    assert.equal(off.json.killSwitch, false);
    const ok = await call(h, { method: 'POST', url: '/api/support/check' });
    assert.equal(ok.json.replied, 1);
  });

  await test('support HTTP: kill with a bad body is rejected (400)', async () => {
    const h = supportHandler(makeResponder(fakeGmail(), fakeOmega()));
    for (const bad of ['{}', '{"enabled":"yes"}', '{"enabled":1}', 'not json']) {
      const r = await call(h, {
        method: 'POST', url: '/api/support/kill',
        headers: { 'content-type': 'application/json' },
        body: bad,
      });
      assert.equal(r.status, 400);
      assert.equal(r.json.error, 'invalid_kill_request');
    }
  });

  await test('support HTTP: no full email ever leaks in status or check responses', async () => {
    const gmail = fakeGmail([
      { ...QUESTION, id: 'm9', threadId: 't9', body: 'Je veux un remboursement.' },
    ]);
    const h = supportHandler(makeResponder(gmail, fakeOmega()));
    const checked = await call(h, { method: 'POST', url: '/api/support/check' });
    assert.equal(checked.status, 200);
    assert.ok(!JSON.stringify(checked.json).includes('client@example.com'));
    const status = await call(h, { method: 'GET', url: '/api/support/status' });
    assert.equal(status.status, 200);
    assert.ok(!JSON.stringify(status.json).includes('client@example.com'));
    assert.equal(status.json.log[0].from, 'c***@example.com');
    assert.equal(status.json.counters.flagged, 1);
  });

  // ---------- OMEGA AI customer service: 'customer_service', 'debug', 'updates' ----------
  // OMEGA AI also acts as customer service for the 3 apps (Steve, 28 nov 2026),
  // in the in-app chat AND by email (channel-independent task). Frozen facts
  // only, deterministic escalation (refund / password / banking / money /
  // phishing), no invented figures. Fake Gemini, no network.
  function csOmega(answerText) {
    const { fetchMock, calls } = geminiMock({ 'gemini-3.8-flash': [answerText] });
    const omega = new OmegaClient({ apiKey: FAKE_KEY, fetchImpl: fetchMock });
    return { omega, calls };
  }

  // The model input sent to Gemini (contents[0].parts[0].text).
  function modelInputText(calls, i = 0) {
    return JSON.parse(calls[i].body).contents[0].parts[0].text;
  }

  await test('omega customer_service: normal question gets a model answer, frozen facts in the prompt', async () => {
    const { omega, calls } = csOmega('Le plan Pro est à 9,99 $/mois, essai gratuit 14 jours.');
    const r = await omega.ask({ app: 'relay', task: 'customer_service', input: 'Combien coûte le plan Pro ?' });
    assert.equal(r.answer, 'Le plan Pro est à 9,99 $/mois, essai gratuit 14 jours.');
    assert.equal(r.model, 'gemini-3.8-flash');
    assert.equal(calls.length, 1);
    const prompt = modelInputText(calls);
    assert.ok(prompt.includes('Solo 4,99'), 'frozen Relay prices in the prompt');
    assert.ok(prompt.includes('PayPal.me/thastevefame'), 'PayPal.me only in the prompt');
    assert.ok(prompt.includes('famesoftwaresupport@gmail.com'), 'support email in the prompt');
    assert.ok(prompt.includes('n\u2019invente aucun chiffre'), 'no-invention rule in the prompt');
    assert.ok(prompt.includes('Combien coûte le plan Pro ?'), 'customer message in the prompt');
  });

  await test('omega customer_service: refund request escalates deterministically, no model call', async () => {
    const { omega, calls } = csOmega('Ne doit pas être appelé.');
    const r = await omega.ask({ app: 'relay', task: 'customer_service', input: 'Je veux un remboursement de mon abonnement.' });
    assert.equal(calls.length, 0);
    assert.equal(r.model, 'deterministic');
    assert.ok(r.answer.includes('transmise à notre équipe support'));
    assert.ok(!r.answer.includes('remboursement'));
  });

  await test('omega customer_service: password request escalates, no model call', async () => {
    const { omega, calls } = csOmega('Ne doit pas être appelé.');
    const r = await omega.ask({ app: 'business_ultimum', task: 'customer_service', input: 'J\u2019ai oublié mon mot de passe, envoyez-le-moi.' });
    assert.equal(calls.length, 0);
    assert.equal(r.model, 'deterministic');
    assert.ok(r.answer.includes('transmise à notre équipe support'));
  });

  await test('omega customer_service: banking / card question escalates, no model call', async () => {
    const { omega, calls } = csOmega('Ne doit pas être appelé.');
    const r = await omega.ask({ app: 'marketpulse', task: 'customer_service', input: 'Voici mon numéro de carte bancaire pour le paiement.' });
    assert.equal(calls.length, 0);
    assert.equal(r.model, 'deterministic');
    assert.ok(r.answer.includes('transmise à notre équipe support'));
  });

  await test('omega customer_service: English escalation is answered in English', async () => {
    const { omega, calls } = csOmega('Must not be called.');
    const r = await omega.ask({ app: 'relay', task: 'customer_service', input: 'I want a refund for my subscription please.' });
    assert.equal(calls.length, 0);
    assert.ok(r.answer.includes('support team'));
    assert.ok(!r.answer.includes('transmise'));
  });

  await test('omega customer_service: product field targets one app\u2019s facts only', async () => {
    const { omega, calls } = csOmega('Le plan Pro est à 9,99 $/mois.');
    const r = await omega.ask({
      app: 'business_ultimum',
      task: 'customer_service',
      input: { text: 'Combien coûte le plan Pro ?', product: 'relay' },
    });
    assert.equal(r.answer, 'Le plan Pro est à 9,99 $/mois.');
    assert.equal(calls.length, 1);
    const prompt = modelInputText(calls);
    assert.ok(prompt.includes('front-sew-53158063.figma.site'), 'Relay link in the prompt');
    assert.ok(prompt.includes('Solo 4,99'), 'Relay prices in the prompt');
    assert.ok(!prompt.includes('media-cable-98495173'), 'no MarketPulse link when product is relay');
    assert.ok(!prompt.includes('lint-people-27599348'), 'no Business Ultimum link when product is relay');
  });

  await test('omega customer_service: unknown product is rejected (INVALID_PRODUCT)', async () => {
    const { omega } = csOmega('Ne doit pas être appelé.');
    await assert.rejects(
      omega.ask({ app: 'relay', task: 'customer_service', input: { text: 'Bonjour.', product: 'tiktok' } }),
      (err) => err && err.code === 'INVALID_PRODUCT'
    );
  });

  await test('omega customer_service: cache separates customer_service from support_reply and per product', async () => {
    const { omega, calls } = csOmega('Réponse test.');
    await omega.ask({ app: 'relay', task: 'customer_service', input: 'Même question.' });
    await omega.ask({ app: 'relay', task: 'support_reply', input: 'Même question.' });
    assert.equal(calls.length, 2, 'different tasks are different cache keys');
    const cached = await omega.ask({ app: 'relay', task: 'customer_service', input: 'Même question.' });
    assert.equal(calls.length, 2, '2nd identical customer_service call is cached');
    assert.equal(cached.cached, true);
    assert.equal(cached.answer, 'Réponse test.');
    await omega.ask({ app: 'relay', task: 'customer_service', input: { text: 'Même question.', product: 'marketpulse' } });
    assert.equal(calls.length, 3, 'same text with another product is a different cache key');
  });

  await test('omega customer_service: works for the 3 apps, marketpulse needs no confidence here', async () => {
    for (const app of ['relay', 'marketpulse', 'business_ultimum']) {
      const { omega, calls } = csOmega('Voici les tarifs, essai 14 jours.');
      const r = await omega.ask({ app, task: 'customer_service', input: 'Quels sont vos tarifs ?' });
      assert.equal(r.answer, 'Voici les tarifs, essai 14 jours.');
      assert.equal(calls.length, 1);
    }
  });

  await test('omega debug: normal bug gets a diagnosis prompt (cause, steps, fix) and a model answer', async () => {
    const { omega, calls } = csOmega('Cause probable : cache corrompu. Videz le cache et reconnectez-vous.');
    const r = await omega.ask({ app: 'relay', task: 'debug', input: 'L\u2019application se ferme quand j\u2019ouvre les messages.' });
    assert.equal(r.answer, 'Cause probable : cache corrompu. Videz le cache et reconnectez-vous.');
    assert.equal(calls.length, 1);
    const prompt = modelInputText(calls);
    assert.ok(prompt.includes('cause probable'), 'diagnosis instruction in the prompt');
    assert.ok(prompt.includes('dépannage'), 'troubleshooting instruction in the prompt');
    assert.ok(prompt.includes('correctif'), 'fix instruction in the prompt');
    assert.ok(prompt.includes('ne modifies jamais de code'), 'never-modify rule in the prompt');
    assert.ok(prompt.includes('L\u2019application se ferme'), 'bug description in the prompt');
  });

  await test('omega debug: log field is included in the model input', async () => {
    const { omega, calls } = csOmega('Le journal montre une erreur de lecture.');
    const r = await omega.ask({
      app: 'relay',
      task: 'debug',
      input: { text: 'Crash au démarrage.', log: 'TypeError: Cannot read properties of undefined at app.js:42' },
    });
    assert.equal(r.answer, 'Le journal montre une erreur de lecture.');
    assert.equal(calls.length, 1);
    assert.ok(modelInputText(calls).includes('TypeError: Cannot read properties of undefined at app.js:42'));
  });

  await test('omega debug: money problem escalates to the technical team, no model call', async () => {
    const { omega, calls } = csOmega('Ne doit pas être appelé.');
    const r = await omega.ask({ app: 'marketpulse', task: 'debug', input: 'Le paiement a débité deux fois ma carte bancaire.' });
    assert.equal(calls.length, 0);
    assert.equal(r.model, 'deterministic');
    assert.ok(r.answer.includes('équipe technique'));
  });

  await test('omega debug: password problem escalates, no model call', async () => {
    const { omega, calls } = csOmega('Ne doit pas être appelé.');
    const r = await omega.ask({ app: 'relay', task: 'debug', input: 'Mon mot de passe ne fonctionne plus, envoyez-moi un nouveau mot de passe.' });
    assert.equal(calls.length, 0);
    assert.ok(r.answer.includes('équipe technique'));
  });

  await test('omega debug: uncertain-diagnosis rule is in the prompt', async () => {
    const { omega, calls } = csOmega('Cause probable : connexion instable.');
    await omega.ask({ app: 'relay', task: 'debug', input: 'Parfois rien ne s\u2019affiche.' });
    const prompt = modelInputText(calls);
    assert.ok(prompt.includes('incertain'), 'uncertain-diagnosis rule in the prompt');
    assert.ok(prompt.includes('transmis à l\u2019équipe technique'), 'escalation fallback in the prompt');
  });

  await test('omega updates: version object gets a summary prompt and a model answer', async () => {
    const { omega, calls } = csOmega('Version 1.3.0 : nouveau tableau de bord, corrections de bugs.');
    const r = await omega.ask({
      app: 'relay',
      task: 'updates',
      input: { text: 'Quoi de neuf ?', version: { current: '1.2.0', available: '1.3.0', features: 'Nouveau tableau de bord, corrections de bugs' } },
    });
    assert.equal(r.answer, 'Version 1.3.0 : nouveau tableau de bord, corrections de bugs.');
    assert.equal(calls.length, 1);
    const prompt = modelInputText(calls);
    assert.ok(prompt.includes('1.2.0'), 'current version in the prompt');
    assert.ok(prompt.includes('1.3.0'), 'available version in the prompt');
    assert.ok(prompt.includes('Nouveau tableau de bord'), 'features in the prompt');
    assert.ok(prompt.includes('n\u2019invente aucune version'), 'no-invention rule in the prompt');
  });

  await test('omega updates: version as a string works', async () => {
    const { omega, calls } = csOmega('Mise à jour 1.3.0 disponible.');
    const r = await omega.ask({
      app: 'marketpulse',
      task: 'updates',
      input: { text: 'Une mise à jour ?', version: '1.3.0 disponible — nouveautés : mode sombre' },
    });
    assert.equal(r.answer, 'Mise à jour 1.3.0 disponible.');
    assert.ok(modelInputText(calls).includes('1.3.0 disponible'));
  });

  await test('omega updates: no version data → deterministic no-info reply, no model call', async () => {
    const { omega, calls } = csOmega('Ne doit pas être appelé.');
    const r = await omega.ask({ app: 'relay', task: 'updates', input: 'Y a-t-il une mise à jour ?' });
    assert.equal(calls.length, 0);
    assert.equal(r.model, 'deterministic');
    assert.ok(r.answer.includes('Aucune information de mise à jour'));
  });

  await test('omega updates: no version data in English → English no-info reply', async () => {
    const { omega, calls } = csOmega('Must not be called.');
    const r = await omega.ask({ app: 'relay', task: 'updates', input: 'Is there an update available?' });
    assert.equal(calls.length, 0);
    assert.ok(r.answer.includes('No update information is available'));
  });

  await test('omega customer_service HTTP: object input works through /api/omega/ask', async () => {
    const { fetchMock } = geminiMock({ 'gemini-3.8-flash': ['Le plan Pro est à 9,99 $/mois.'] });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app: 'relay', task: 'customer_service', input: { text: 'Combien coûte le plan Pro ?', product: 'relay' } }),
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.answer, 'Le plan Pro est à 9,99 $/mois.');
  });

  await test('omega customer_service HTTP: object input with an invalid product returns 400', async () => {
    const { fetchMock } = geminiMock({ 'gemini-3.8-flash': ['Ne doit pas être appelé.'] });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app: 'relay', task: 'customer_service', input: { text: 'Bonjour.', product: 'tiktok' } }),
    });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'invalid_omega_request');
  });

  await test('omega customer_service HTTP: escalation returns the deterministic reply (200, no model call)', async () => {
    const { fetchMock, calls } = geminiMock({ 'gemini-3.8-flash': ['Ne doit pas être appelé.'] });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app: 'relay', task: 'customer_service', input: 'Je veux un remboursement.' }),
    });
    assert.equal(r.status, 200);
    assert.equal(calls.length, 0);
    assert.equal(r.json.model, 'deterministic');
    assert.ok(r.json.answer.includes('transmise à notre équipe support'));
  });

  await test('omega updates HTTP: no version data returns the no-info reply (200, no model call)', async () => {
    const { fetchMock, calls } = geminiMock({ 'gemini-3.8-flash': ['Ne doit pas être appelé.'] });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app: 'relay', task: 'updates', input: 'Y a-t-il une mise à jour ?' }),
    });
    assert.equal(r.status, 200);
    assert.equal(calls.length, 0);
    assert.ok(r.json.answer.includes('Aucune information de mise à jour'));
  });

  await test('omega HTTP: object input without text returns 400', async () => {
    const { fetchMock } = geminiMock({ 'gemini-3.8-flash': ['Ne doit pas être appelé.'] });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app: 'relay', task: 'customer_service', input: { product: 'relay' } }),
    });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'invalid_omega_request');
  });

  // ---------- OMEGA AI knowledge base (Grok + Gemini + Rio, 28 nov. 2026) ----------
  // Frozen integration facts, each tagged source + verified/unverified.
  // Unverified figures stay labelled indicative. Selection is keyword-based
  // on the user message; nothing is injected for unrelated questions.

  await test('knowledge: every entry has id, topic, source, status, keywords and text', async () => {
    assert.ok(KNOWLEDGE.length >= 10, 'knowledge base must not be empty');
    const ids = new Set();
    for (const entry of KNOWLEDGE) {
      assert.equal(typeof entry.id, 'string');
      assert.ok(entry.id.length > 0);
      assert.ok(!ids.has(entry.id), 'duplicate id: ' + entry.id);
      ids.add(entry.id);
      assert.equal(typeof entry.topic, 'string');
      assert.ok(SOURCES.includes(entry.source), 'unknown source: ' + entry.source);
      assert.ok(STATUSES.includes(entry.status), 'unknown status: ' + entry.status);
      assert.ok(Array.isArray(entry.keywords) && entry.keywords.length > 0, 'no keywords: ' + entry.id);
      assert.equal(typeof entry.text, 'string');
      assert.ok(entry.text.length > 20, 'text too short: ' + entry.id);
    }
  });

  await test('knowledge: Messenger question selects the verified webhook steps', async () => {
    const selected = selectKnowledge('Comment connecter Messenger à Relay ?');
    assert.ok(selected.some((e) => e.id === 'meta-webhook-steps'), 'webhook steps not selected');
    assert.ok(selected.every((e) => e.topic === 'meta'), 'only meta entries expected');
    assert.ok(selected.every((e) => e.status === 'verified'), 'meta webhook steps are verified');
  });

  await test('knowledge: password-refused question selects the password fixes', async () => {
    const selected = selectKnowledge('Meta refuse mon mot de passe, que faire ?');
    assert.ok(selected.some((e) => e.id === 'meta-password-fixes'), 'password fixes not selected');
    assert.ok(selected.some((e) => e.id === 'meta-password-why'), 'password explanation not selected');
  });

  await test('knowledge: X pricing question selects unverified X cost facts only', async () => {
    const selected = selectKnowledge('Quels sont les tarifs de l’API X pour les DM ?');
    assert.ok(selected.some((e) => e.id === 'x-costs'), 'X costs not selected');
    assert.ok(selected.every((e) => e.status === 'unverified'), 'X facts must be unverified');
    assert.ok(selected.every((e) => e.topic === 'x'), 'only X entries expected');
  });

  await test('knowledge: unrelated price question selects nothing (no generic keywords)', async () => {
    assert.deepEqual(selectKnowledge('Combien coûte le plan Pro de Relay ?'), []);
    assert.deepEqual(selectKnowledge('Quels sont vos tarifs ?'), []);
    assert.deepEqual(selectKnowledge(''), []);
  });

  await test('knowledge: format labels unverified facts as indicative with docs.x.com', async () => {
    const costs = KNOWLEDGE.find((e) => e.id === 'x-costs');
    const rendered = formatKnowledge([costs]);
    assert.ok(rendered.includes('NON VÉRIFIÉ'), 'unverified tag missing');
    assert.ok(rendered.includes('Grok'), 'source missing');
    assert.ok(rendered.includes('docs.x.com'), 'confirmation source missing');
    assert.ok(rendered.includes('indicatif'), 'indicative label missing');
    assert.ok(rendered.includes('0,015'), 'figure kept in the fact');
    const verified = KNOWLEDGE.find((e) => e.id === 'meta-webhook-steps');
    const renderedVerified = formatKnowledge([verified]);
    assert.ok(renderedVerified.includes('[vérifié — '), 'verified tag missing');
    assert.ok(!renderedVerified.includes('NON VÉRIFIÉ'), 'verified fact must not carry the unverified tag');
  });

  await test('knowledge: limit caps the number of entries', async () => {
    const many = selectKnowledge('webhook meta messenger');
    assert.ok(many.length > 2, 'expected several matches for a broad query');
    assert.equal(selectKnowledge('webhook meta messenger', { limit: 2 }).length, 2);
    assert.ok(selectKnowledge('webhook meta messenger').length <= 8, 'default cap is 8');
  });

  await test('knowledge: knowledgeBlock is empty when nothing matches', async () => {
    assert.equal(knowledgeBlock('Combien coûte le plan Pro ?'), '');
    const block = knowledgeBlock('Comment brancher Messenger ?');
    assert.ok(block.includes('BASE DE CONNAISSANCES'), 'block header missing');
    assert.ok(block.includes('RÈGLE CONNAISSANCES'), 'model rule missing');
    assert.ok(!block.includes('0,015'), 'no X facts for a Messenger question');
    assert.ok(!block.includes('- [NON VÉRIFIÉ'), 'no unverified entry for a Messenger question');
  });

  await test('omega customer_service: Messenger question gets verified knowledge in the prompt', async () => {
    const { omega, calls } = csOmega('Voici comment brancher Messenger.');
    const r = await omega.ask({ app: 'relay', task: 'customer_service', input: 'Comment connecter Messenger à Relay ?' });
    assert.equal(r.answer, 'Voici comment brancher Messenger.');
    assert.equal(calls.length, 1);
    const prompt = modelInputText(calls);
    assert.ok(prompt.includes('BASE DE CONNAISSANCES'), 'knowledge block missing from the prompt');
    assert.ok(prompt.includes('META_VERIFY_TOKEN'), 'webhook facts missing');
    assert.ok(prompt.includes('hub.challenge'), 'challenge fact missing');
    assert.ok(prompt.includes('118880371309629'), 'Page ID missing');
    assert.ok(prompt.includes('[vérifié'), 'verified tag missing');
  });

  await test('omega customer_service: X question gets unverified-labelled knowledge (indicative prices)', async () => {
    const { omega, calls } = csOmega('Les tarifs X sont indicatifs.');
    const r = await omega.ask({ app: 'relay', task: 'customer_service', input: 'Quels sont les tarifs de l’API X pour les DM ?' });
    assert.equal(r.answer, 'Les tarifs X sont indicatifs.');
    const prompt = modelInputText(calls);
    assert.ok(prompt.includes('BASE DE CONNAISSANCES'), 'knowledge block missing');
    assert.ok(prompt.includes('0,015'), 'X price missing from the prompt');
    assert.ok(prompt.includes('NON VÉRIFIÉ'), 'unverified tag missing');
    assert.ok(prompt.includes('docs.x.com'), 'confirmation source missing');
    assert.ok(prompt.includes('indicatif'), 'indicative label missing');
    assert.ok(prompt.includes('jamais comme des faits établis'), 'model rule missing');
  });

  await test('omega customer_service: unrelated question gets no knowledge block', async () => {
    const { omega, calls } = csOmega('Le plan Pro est à 9,99 $/mois.');
    await omega.ask({ app: 'relay', task: 'customer_service', input: 'Combien coûte le plan Pro ?' });
    assert.ok(!modelInputText(calls).includes('BASE DE CONNAISSANCES'), 'knowledge must not leak into unrelated prompts');
  });

  await test('omega debug: webhook bug question gets knowledge in the prompt', async () => {
    const { omega, calls } = csOmega('Vérifiez le jeton de vérification.');
    const r = await omega.ask({ app: 'relay', task: 'debug', input: 'Le webhook Meta ne reçoit rien, que vérifier ?' });
    assert.equal(r.answer, 'Vérifiez le jeton de vérification.');
    const prompt = modelInputText(calls);
    assert.ok(prompt.includes('BASE DE CONNAISSANCES'), 'knowledge block missing');
    assert.ok(prompt.includes('hub.challenge'), 'challenge fact missing');
    assert.ok(prompt.includes('META_APP_SECRET'), 'app secret fact missing');
  });

  await test('omega updates: version + integration question gets knowledge', async () => {
    const { omega, calls } = csOmega('Le webhook est branché.');
    const r = await omega.ask({
      app: 'relay',
      task: 'updates',
      input: { text: 'Quoi de neuf pour le webhook Messenger ?', version: { current: '1.2.0', available: '1.3.0' } },
    });
    assert.equal(r.answer, 'Le webhook est branché.');
    assert.ok(modelInputText(calls).includes('hub.challenge'), 'knowledge missing from the updates prompt');
  });

  await test('omega research: research task gets knowledge as context, plus web sources', async () => {
    const searchFn = async () => FAKE_RESULTS;
    const { fetchMock, calls } = geminiMock({ 'gemini-3.8-flash': ['Réponse basée sur les sources.'] });
    const omega = new OmegaClient({ apiKey: FAKE_KEY, fetchImpl: fetchMock, searchFn });
    const r = await omega.ask({ app: 'relay', task: 'research', input: 'Comment brancher Messenger à Relay ?' });
    assert.equal(r.answer, 'Réponse basée sur les sources.');
    assert.equal(r.sources.length, 2);
    const prompt = modelInputText(calls);
    assert.ok(prompt.includes('Alpha & Omega'), 'web sources missing from the prompt');
    assert.ok(prompt.includes('BASE DE CONNAISSANCES'), 'knowledge missing from the research prompt');
    assert.ok(prompt.includes('hub.challenge'), 'webhook fact missing');
  });

  // ---------- OMEGA AI cascade on 503 (Gemini overload) ----------
  await test('omega: cascade on 503 — Flash 503 then Lite succeeds, model = Lite', async () => {
    const { fetchMock, calls } = geminiMock({
      'gemini-3.8-flash': [{ status: 503 }],
      'gemini-3.5-flash-lite': ['Réponse Lite après surcharge.'],
    });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('relay', 'triage', 'Message test.'),
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.answer, 'Réponse Lite après surcharge.');
    assert.equal(r.json.model, 'gemini-3.5-flash-lite');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].model, 'gemini-3.8-flash');
    assert.equal(calls[1].model, 'gemini-3.5-flash-lite');
  });

  await test('omega: both models 503 returns OVERLOADED (client level)', async () => {
    const { fetchMock, calls } = geminiMock({
      'gemini-3.8-flash': [{ status: 503 }],
      'gemini-3.5-flash-lite': [{ status: 503 }],
    });
    const omega = new OmegaClient({ apiKey: FAKE_KEY, fetchImpl: fetchMock });
    await assert.rejects(
      omega.ask({ app: 'relay', task: 'triage', input: 'Message test.' }),
      (err) => err && err.code === 'OVERLOADED'
    );
    assert.equal(calls.length, 2);
  });

  await test('omega: mixed 429/503 — last retryable error wins', async () => {
    const first = geminiMock({
      'gemini-3.8-flash': [{ status: 429 }],
      'gemini-3.5-flash-lite': [{ status: 503 }],
    });
    const omega1 = new OmegaClient({ apiKey: FAKE_KEY, fetchImpl: first.fetchMock });
    await assert.rejects(
      omega1.ask({ app: 'relay', task: 'triage', input: 'Message test.' }),
      (err) => err && err.code === 'OVERLOADED'
    );
    const second = geminiMock({
      'gemini-3.8-flash': [{ status: 503 }],
      'gemini-3.5-flash-lite': [{ status: 429 }],
    });
    const omega2 = new OmegaClient({ apiKey: FAKE_KEY, fetchImpl: second.fetchMock });
    await assert.rejects(
      omega2.ask({ app: 'relay', task: 'triage', input: 'Message test.' }),
      (err) => err && err.code === 'RATE_LIMITED'
    );
  });

  await test('omega HTTP: both models 503 returns 502 omega_overloaded', async () => {
    const { fetchMock, calls } = geminiMock({
      'gemini-3.8-flash': [{ status: 503 }],
      'gemini-3.5-flash-lite': [{ status: 503 }],
    });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('relay', 'triage', 'Message test.'),
    });
    assert.equal(r.status, 502);
    assert.equal(r.json.error, 'omega_overloaded');
    assert.equal(calls.length, 2);
  });

  // ---------- Deterministic first: no key needed for deterministic replies ----------
  await test('omega deterministic without key: escalation works, no model call', async () => {
    const { fetchMock, calls } = geminiMock({ 'gemini-3.8-flash': ['Ne doit pas être appelé.'] });
    const omega = new OmegaClient({ apiKey: '', fetchImpl: fetchMock });
    const r = await omega.ask({ app: 'relay', task: 'customer_service', input: 'Je veux un remboursement.' });
    assert.equal(calls.length, 0);
    assert.equal(r.model, 'deterministic');
    assert.ok(r.answer.includes('transmise à notre équipe support'));
  });

  await test('omega deterministic without key: debug escalation works, no model call', async () => {
    const { fetchMock, calls } = geminiMock({ 'gemini-3.8-flash': ['Ne doit pas être appelé.'] });
    const omega = new OmegaClient({ apiKey: '', fetchImpl: fetchMock });
    const r = await omega.ask({ app: 'relay', task: 'debug', input: 'Mon mot de passe ne fonctionne plus.' });
    assert.equal(calls.length, 0);
    assert.equal(r.model, 'deterministic');
    assert.ok(r.answer.includes('équipe technique'));
  });

  await test('omega deterministic without key: updates no-info works, no model call', async () => {
    const { fetchMock, calls } = geminiMock({ 'gemini-3.8-flash': ['Ne doit pas être appelé.'] });
    const omega = new OmegaClient({ apiKey: '', fetchImpl: fetchMock });
    const r = await omega.ask({ app: 'relay', task: 'updates', input: 'Y a-t-il une mise à jour ?' });
    assert.equal(calls.length, 0);
    assert.equal(r.model, 'deterministic');
    assert.ok(r.answer.includes('Aucune information de mise à jour'));
  });

  await test('omega without key: non-deterministic task still returns UNAVAILABLE', async () => {
    const { fetchMock, calls } = geminiMock({ 'gemini-3.8-flash': ['Ne doit pas être appelé.'] });
    const omega = new OmegaClient({ apiKey: '', fetchImpl: fetchMock });
    await assert.rejects(
      omega.ask({ app: 'relay', task: 'triage', input: 'Message test.' }),
      (err) => err && err.code === 'UNAVAILABLE'
    );
    assert.equal(calls.length, 0);
  });

  await test('omega HTTP deterministic without key: escalation returns 200, no model call', async () => {
    const { fetchMock, calls } = geminiMock({ 'gemini-3.8-flash': ['Ne doit pas être appelé.'] });
    const h = createHandler({
      config: baseConfig({ geminiApiKey: '' }),
      fetchImpl: fetchMock,
      errors: new ErrorBuffer(),
    });
    const r = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('relay', 'customer_service', 'Je veux un remboursement.'),
    });
    assert.equal(r.status, 200);
    assert.equal(calls.length, 0);
    assert.equal(r.json.model, 'deterministic');
    assert.ok(r.json.answer.includes('transmise à notre équipe support'));
  });

  await test('omega HTTP without key: non-deterministic task still returns 503 omega_unavailable', async () => {
    const { fetchMock, calls } = geminiMock({ 'gemini-3.8-flash': ['Ne doit pas être appelé.'] });
    const h = createHandler({
      config: baseConfig({ geminiApiKey: '' }),
      fetchImpl: fetchMock,
      errors: new ErrorBuffer(),
    });
    const r = await call(h, {
      method: 'POST', url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('relay', 'triage', 'Message test.'),
    });
    assert.equal(r.status, 503);
    assert.equal(r.json.error, 'omega_unavailable');
    assert.equal(calls.length, 0);
  });

  await test('support buildReplyInput: Messenger question includes integration knowledge', async () => {
    const responder = new SupportResponder({ gmail: createNullGmailClient(), omega: null });
    const withKnowledge = responder.buildReplyInput({
      from: 'client@example.com',
      subject: 'Messenger',
      body: 'Comment brancher Messenger sur Relay ?',
    });
    assert.ok(withKnowledge.includes('BASE DE CONNAISSANCES'), 'knowledge block missing');
    assert.ok(withKnowledge.includes('hub.challenge'), 'webhook fact missing');
    assert.ok(withKnowledge.includes('PayPal.me/thastevefame'), 'frozen facts still present');
    const plain = responder.buildReplyInput({
      from: 'client@example.com',
      subject: 'Question sur Relay',
      body: 'Bonjour, combien coûte Relay Pro par mois ?',
    });
    assert.ok(!plain.includes('BASE DE CONNAISSANCES'), 'knowledge must not leak into unrelated replies');
    assert.ok(plain.includes('PayPal.me/thastevefame'), 'frozen facts still present');
  });

  // ---------- Investissement automatique OMEGA AI ----------
  // Fake NDAX connector: routes by URL suffix. `state` is mutable so
  // one test can change the portfolio value between two runs.
  function ndaxMock(state = {}) {
    const calls = [];
    const st = {
      portfolioValue: state.portfolioValue !== undefined ? state.portfolioValue : 10000,
      positions: state.positions || [],
      evaluate: state.evaluate || null,
    };
    const fetchMock = async (url, opts = {}) => {
      const method = opts.method || 'GET';
      const body = opts.body ? JSON.parse(opts.body) : null;
      calls.push({ url, method, body });
      const json = (status, obj) => ({
        status,
        ok: status >= 200 && status < 300,
        headers: { get: () => 'application/json' },
        json: async () => obj,
        text: async () => JSON.stringify(obj),
      });
      if (url.includes('/auto/enable')) return json(200, { autoTradingEnabled: true });
      if (url.includes('/auto/disable')) return json(200, { autoTradingEnabled: false });
      if (url.includes('/account')) {
        return json(200, { currency: 'CAD', portfolio_value: st.portfolioValue });
      }
      if (url.includes('/positions')) return json(200, st.positions);
      if (url.includes('/signals/evaluate')) {
        if (typeof st.evaluate === 'function') return st.evaluate(body, json);
        return json(201, { allowed: true, orderId: 'paper-1', executionMode: 'paper' });
      }
      return json(404, { error: 'not_found' });
    };
    return { fetchMock, calls, state: st };
  }

  // Fake OMEGA: signals map an asset to { answer, confidence } or an Error.
  function omegaSignalFake(signals) {
    const calls = [];
    return {
      calls,
      async ask({ input }) {
        calls.push({ input });
        const m = String(input || '').match(/Évalue ([A-Z0-9]+)/);
        const asset = m ? m[1] : 'BTC';
        const s = signals[asset];
        if (s instanceof Error) throw s;
        if (!s) {
          return { answer: 'ATTENDRE — rien à faire.', confidence: 50, model: 'fake', cached: false, latencyMs: 0 };
        }
        return { answer: s.answer, confidence: s.confidence, model: 'fake', cached: false, latencyMs: 0 };
      },
    };
  }

  function investSetup({ signals = {}, ndaxState = {} } = {}) {
    const ndax = ndaxMock(ndaxState);
    const omega = omegaSignalFake(signals);
    const h = createHandler({
      config: baseConfig(),
      errors: new ErrorBuffer(),
      omega,
      fetchImpl: ndax.fetchMock,
    });
    return { h, ndax, omega };
  }

  async function investEnable(h, assets) {
    return call(h, {
      method: 'POST', url: '/api/invest/auto',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(assets === undefined ? { enabled: true } : { enabled: true, assets }),
    });
  }

  async function investRun(h, body) {
    return call(h, {
      method: 'POST', url: '/api/invest/auto/run',
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? '' : JSON.stringify(body),
    });
  }

  await test('invest: direction parsing (unit)', async () => {
    assert.equal(parseDirection('ACHETER — momentum.'), 'buy');
    assert.equal(parseDirection('VENDRE — trop haut.'), 'sell');
    assert.equal(parseDirection('ATTENDRE — latéral.'), 'hold');
    assert.equal(parseDirection('Buy the dip.'), 'buy');
    assert.equal(parseDirection('Le marché est incertain.'), 'hold');
    assert.equal(parseDirection(''), 'hold');
  });

  await test('invest: auto OFF by default — status false, run refused, no order call', async () => {
    const { h, ndax } = investSetup({
      signals: { BTC: { answer: 'ACHETER — momentum.', confidence: 80 } },
    });
    const s = await call(h, { method: 'GET', url: '/api/invest/auto/status' });
    assert.equal(s.status, 200);
    assert.equal(s.json.enabled, false);
    assert.deepEqual(s.json.assets, ['BTC']);
    assert.equal(s.json.killSwitch, false);
    const r = await investRun(h, { prices: { BTC: 95000 } });
    assert.equal(r.status, 200);
    assert.equal(r.json.ran, false);
    assert.equal(r.json.reason, 'auto_disabled');
    assert.deepEqual(r.json.results, []);
    assert.equal(ndax.calls.filter((c) => c.url.includes('/signals/evaluate')).length, 0);
  });

  await test('invest: enable/disable syncs the connector switch', async () => {
    const { h, ndax } = investSetup();
    const on = await investEnable(h, ['BTC', 'ETH']);
    assert.equal(on.status, 200);
    assert.equal(on.json.enabled, true);
    assert.deepEqual(on.json.assets, ['BTC', 'ETH']);
    assert.ok(ndax.calls.some((c) => c.url.includes('/auto/enable') && c.method === 'POST'));
    const off = await call(h, {
      method: 'POST', url: '/api/invest/auto',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(off.status, 200);
    assert.equal(off.json.enabled, false);
    assert.ok(ndax.calls.some((c) => c.url.includes('/auto/disable') && c.method === 'POST'));
  });

  await test('invest: enable fails when the connector is unreachable — stays disabled', async () => {
    const fetchMock = async (url) => {
      if (url.includes('/auto/enable')) throw new Error('connect ECONNREFUSED');
      return {
        status: 404, ok: false,
        headers: { get: () => 'application/json' },
        json: async () => ({ error: 'not_found' }),
        text: async () => '{"error":"not_found"}',
      };
    };
    const h = createHandler({
      config: baseConfig(),
      errors: new ErrorBuffer(),
      omega: omegaSignalFake({}),
      fetchImpl: fetchMock,
    });
    const r = await investEnable(h);
    assert.equal(r.status, 502);
    assert.equal(r.json.error, 'ndax_unreachable');
    const s = await call(h, { method: 'GET', url: '/api/invest/auto/status' });
    assert.equal(s.json.enabled, false);
  });

  await test('invest: cycle with confidence 80 places a paper order', async () => {
    const { h, ndax, omega } = investSetup({
      signals: { BTC: { answer: 'ACHETER — momentum haussier.', confidence: 80 } },
    });
    const on = await investEnable(h, ['BTC']);
    assert.equal(on.status, 200);
    const r = await investRun(h, { prices: { BTC: 95000 } });
    assert.equal(r.status, 200);
    assert.equal(r.json.ran, true);
    assert.equal(r.json.results.length, 1);
    const res = r.json.results[0];
    assert.equal(res.asset, 'BTC');
    assert.equal(res.action, 'buy');
    assert.equal(res.confidence, 80);
    assert.equal(res.allowed, true);
    assert.equal(res.orderId, 'paper-1');
    const evalCall = ndax.calls.find((c) => c.url.includes('/signals/evaluate'));
    assert.ok(evalCall, 'evaluate called');
    assert.equal(evalCall.body.symbol, 'BTC');
    assert.equal(evalCall.body.direction, 'bullish');
    assert.equal(evalCall.body.confidence, 80);
    assert.equal(evalCall.body.execution_mode, 'paper');
    assert.equal(evalCall.body.priceHint, 95000);
    assert.ok(evalCall.body.qty > 0);
    assert.ok(evalCall.body.qty * 95000 <= 1000.001, 'order stays within 10% of the portfolio');
    assert.ok(omega.calls[0].input.includes('BTC'));
  });

  await test('invest: confidence 70 places no order', async () => {
    const { h, ndax } = investSetup({
      signals: { BTC: { answer: 'ACHETER — timide.', confidence: 70 } },
    });
    await investEnable(h, ['BTC']);
    const r = await investRun(h, { prices: { BTC: 95000 } });
    assert.equal(r.json.results[0].reason, 'confidence_below_minimum');
    assert.equal(r.json.results[0].confidence, 70);
    assert.equal(ndax.calls.filter((c) => c.url.includes('/signals/evaluate')).length, 0);
  });

  await test('invest: buy at a 10% position is refused (no headroom)', async () => {
    const { h, ndax } = investSetup({
      signals: { BTC: { answer: 'ACHETER — encore.', confidence: 85 } },
      ndaxState: { positions: [{ symbol: 'BTC', qty: 0.01, market_value: 1000 }] },
    });
    await investEnable(h, ['BTC']);
    const r = await investRun(h, { prices: { BTC: 100000 } });
    assert.equal(r.json.results[0].reason, 'position_exceeds_max_pct');
    assert.equal(ndax.calls.filter((c) => c.url.includes('/signals/evaluate')).length, 0);
  });

  await test('invest: kill switch blocks the cycle and manual orders, not reads', async () => {
    const { h, ndax } = investSetup({
      signals: { BTC: { answer: 'ACHETER — momentum.', confidence: 80 } },
    });
    await investEnable(h, ['BTC']);
    const kill = await call(h, {
      method: 'POST', url: '/api/invest/auto/kill',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(kill.status, 200);
    assert.equal(kill.json.killSwitch, true);
    const r = await investRun(h, { prices: { BTC: 95000 } });
    assert.equal(r.json.ran, false);
    assert.equal(r.json.reason, 'kill_switch_on');
    assert.equal(ndax.calls.filter((c) => c.url.includes('/signals/evaluate')).length, 0);
    const manual = await call(h, {
      method: 'POST', url: '/api/ndax/orders',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ symbol: 'BTC', side: 'buy', qty: 0.01 }),
    });
    assert.equal(manual.status, 403);
    assert.equal(manual.json.error, 'invest_kill_switch_on');
    assert.equal(ndax.calls.filter((c) => c.url.includes('/orders')).length, 0);
    const read = await call(h, { method: 'GET', url: '/api/ndax/account' });
    assert.equal(read.status, 200);
    const off = await call(h, {
      method: 'POST', url: '/api/invest/auto/kill',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(off.json.killSwitch, false);
  });

  await test('invest: daily loss -2% blocks the cycle', async () => {
    const { h, ndax } = investSetup({
      signals: { BTC: { answer: 'ACHETER — momentum.', confidence: 80 } },
    });
    await investEnable(h, ['BTC']);
    const first = await investRun(h, { prices: { BTC: 95000 } });
    assert.equal(first.json.ran, true);
    assert.equal(first.json.results[0].allowed, true);
    ndax.state.portfolioValue = 9700; // -3% since the first read today
    const evalBefore = ndax.calls.filter((c) => c.url.includes('/signals/evaluate')).length;
    const second = await investRun(h, { prices: { BTC: 95000 } });
    assert.equal(second.json.ran, false);
    assert.equal(second.json.reason, 'daily_loss_limit');
    assert.equal(ndax.calls.filter((c) => c.url.includes('/signals/evaluate')).length, evalBefore);
  });

  await test('invest: live order is refused with 403', async () => {
    const { h, ndax } = investSetup({
      signals: { BTC: { answer: 'ACHETER — momentum.', confidence: 80 } },
    });
    await investEnable(h, ['BTC']);
    const r1 = await investRun(h, { executionMode: 'live', prices: { BTC: 95000 } });
    assert.equal(r1.status, 403);
    assert.equal(r1.json.error, 'live_not_unlocked');
    const r2 = await investRun(h, { live: true, prices: { BTC: 95000 } });
    assert.equal(r2.status, 403);
    assert.equal(r2.json.error, 'live_not_unlocked');
    assert.equal(ndax.calls.filter((c) => c.url.includes('/signals/evaluate')).length, 0);
  });

  await test('invest: decision journal records signals without amounts', async () => {
    const { h } = investSetup({
      signals: {
        BTC: { answer: 'ACHETER — momentum.', confidence: 80 },
        ETH: { answer: 'ATTENDRE — latéral.', confidence: 85 },
      },
    });
    await investEnable(h, ['BTC', 'ETH']);
    const r = await investRun(h, { prices: { BTC: 95000, ETH: 3200 } });
    assert.equal(r.json.results[0].action, 'buy');
    assert.equal(r.json.results[1].action, 'hold');
    const s = await call(h, { method: 'GET', url: '/api/invest/auto/status' });
    assert.ok(s.json.log.length >= 2);
    const buy = s.json.log.find((e) => e.asset === 'BTC');
    assert.equal(buy.action, 'buy');
    assert.equal(buy.confidence, 80);
    assert.equal(buy.orderId, 'paper-1');
    assert.ok(!JSON.stringify(s.json.log).includes('10000'), 'no portfolio amount in the journal');
    assert.ok(!JSON.stringify(s.json.log).includes('95000'), 'no price in the journal');
  });

  await test('invest: no price and no position skips without calling OMEGA', async () => {
    const { h, omega, ndax } = investSetup({
      signals: { ETH: { answer: 'ACHETER — momentum.', confidence: 80 } },
    });
    await investEnable(h, ['ETH']);
    const r = await investRun(h, {});
    assert.equal(r.json.results[0].reason, 'no_price');
    assert.equal(omega.calls.length, 0);
    assert.equal(ndax.calls.filter((c) => c.url.includes('/signals/evaluate')).length, 0);
  });

  await test('invest: sell without a position is skipped', async () => {
    const { h, ndax } = investSetup({
      signals: { BTC: { answer: 'VENDRE — sommet.', confidence: 90 } },
    });
    await investEnable(h, ['BTC']);
    const r = await investRun(h, { prices: { BTC: 95000 } });
    assert.equal(r.json.results[0].reason, 'no_position');
    assert.equal(ndax.calls.filter((c) => c.url.includes('/signals/evaluate')).length, 0);
  });

  await test('invest: sell with a position places a paper sell order', async () => {
    const { h, ndax } = investSetup({
      signals: { BTC: { answer: 'VENDRE — sommet.', confidence: 88 } },
      ndaxState: { positions: [{ symbol: 'BTC', qty: 0.02, market_value: 1900 }] },
    });
    await investEnable(h, ['BTC']);
    const r = await investRun(h, { prices: { BTC: 95000 } });
    assert.equal(r.json.results[0].action, 'sell');
    assert.equal(r.json.results[0].allowed, true);
    const evalCall = ndax.calls.find((c) => c.url.includes('/signals/evaluate'));
    assert.equal(evalCall.body.direction, 'bearish');
    assert.equal(evalCall.body.qty, 0.02);
    assert.equal(evalCall.body.execution_mode, 'paper');
  });

  await test('invest: run without prices uses the position price', async () => {
    const { h, ndax } = investSetup({
      signals: { BTC: { answer: 'ACHETER — momentum.', confidence: 80 } },
      ndaxState: { positions: [{ symbol: 'BTC', qty: 0.01, market_value: 950 }] },
    });
    await investEnable(h, ['BTC']);
    const r = await investRun(h, {});
    assert.equal(r.json.results[0].allowed, true);
    const evalCall = ndax.calls.find((c) => c.url.includes('/signals/evaluate'));
    assert.equal(evalCall.body.priceHint, 95000);
  });

  await test('invest: OMEGA error is recorded and the cycle continues', async () => {
    const { h, ndax } = investSetup({
      signals: {
        BTC: new Error('gemini down'),
        ETH: { answer: 'ACHETER — momentum.', confidence: 80 },
      },
    });
    await investEnable(h, ['BTC', 'ETH']);
    const r = await investRun(h, { prices: { BTC: 95000, ETH: 3200 } });
    assert.equal(r.json.ran, true);
    assert.equal(r.json.results[0].reason, 'omega_error');
    assert.equal(r.json.results[1].allowed, true);
    assert.equal(ndax.calls.filter((c) => c.url.includes('/signals/evaluate')).length, 1);
  });

  await test('invest: invalid enable and kill bodies return 400', async () => {
    const { h } = investSetup();
    const bad1 = await call(h, {
      method: 'POST', url: '/api/invest/auto',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: 'yes' }),
    });
    assert.equal(bad1.status, 400);
    assert.equal(bad1.json.error, 'invalid_invest_request');
    const bad2 = await investEnable(h, ['btc!']);
    assert.equal(bad2.status, 400);
    const bad3 = await investEnable(h, []);
    assert.equal(bad3.status, 400);
    const bad4 = await call(h, {
      method: 'POST', url: '/api/invest/auto/kill',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: 'x' }),
    });
    assert.equal(bad4.status, 400);
    assert.equal(bad4.json.error, 'invalid_kill_request');
  });

  // ---------- Cotations en direct (Stooq + Yahoo Finance, sans clé) ----------
const NL = String.fromCharCode(10);
const STOOQ_CSV = 'Date,Open,High,Low,Close,Volume' + NL + '2026-11-26,7200,7230,7190,7216.2,1000' + NL + '2026-11-27,7216.2,7300,7210,7295.67,1200' + NL;
const YAHOO_JSON = {
  chart: { result: [{ meta: { regularMarketPrice: 47123.45, previousClose: 46800, regularMarketTime: 1795804719, currency: 'USD' } }] },
};

function quotesFetch({ stooqOk = true, yahooOk = true } = {}) {
  return async (url) => {
    if (String(url).includes('stooq.com')) {
      if (!stooqOk) return { ok: false, status: 404, text: async () => 'not found', json: async () => ({}) };
      return { ok: true, status: 200, text: async () => STOOQ_CSV, json: async () => ({}) };
    }
    if (!yahooOk) return { ok: false, status: 404, text: async () => 'not found', json: async () => ({}) };
    return { ok: true, status: 200, text: async () => JSON.stringify(YAHOO_JSON), json: async () => YAHOO_JSON };
  };
}

await test('quotes: le CSV Stooq donne la dernière clôture et la variation', async () => {
  const parsed = parseStooqCsv(STOOQ_CSV);
  assert.equal(parsed.value, 7295.67);
  assert.equal(parsed.date, '2026-11-27');
  assert.equal(parsed.previousClose, 7216.2);
  assert.equal(parsed.changePercent, 1.1);
  assert.equal(parseStooqCsv(''), null);
  assert.equal(parseStooqCsv('Date,Open,High,Low,Close,Volume' + NL), null);
});

await test('quotes: le chart Yahoo donne le prix, la variation et l’horodatage', async () => {
  const parsed = parseYahooChart(YAHOO_JSON);
  assert.equal(parsed.value, 47123.45);
  assert.equal(parsed.previousClose, 46800);
  assert.equal(parsed.changePercent, 0.69);
  assert.ok(String(parsed.timestamp).startsWith('2026-11-27'));
  assert.equal(parseYahooChart({}), null);
  assert.equal(parseYahooChart({ chart: { result: [{ meta: { regularMarketPrice: -1 } }] } }), null);
});

await test('quotes: getQuotes lit Stooq d’abord (15 indices, source Stooq)', async () => {
  const client = createQuotesClient({ fetchImpl: quotesFetch(), cacheTtlMs: 60 * 1000 });
  const result = await client.getQuotes();
  assert.equal(result.quotes.length, 15);
  const sp500 = result.quotes.find((q) => q.id === 'sp500');
  assert.equal(sp500.value, 7295.67);
  assert.equal(sp500.source, 'Stooq');
  assert.equal(sp500.symbol, '^uslc');
  assert.equal(sp500.timestamp, '2026-11-27T00:00:00.000Z');
  assert.equal(sp500.changePercent, 1.1);
  assert.equal(sp500.currency, 'USD');
  assert.ok(result.fetchedAt);
  assert.ok(String(result.sources).includes('Stooq'));
});

await test('quotes: repli Yahoo Finance quand Stooq échoue', async () => {
  const client = createQuotesClient({ fetchImpl: quotesFetch({ stooqOk: false }), cacheTtlMs: 60 * 1000 });
  const result = await client.getQuotes();
  const dow = result.quotes.find((q) => q.id === 'dow');
  assert.equal(dow.value, 47123.45);
  assert.equal(dow.source, 'Yahoo Finance');
  assert.equal(dow.symbol, '^DJI');
  assert.equal(dow.changePercent, 0.69);
});

await test('quotes: null avec raison quand les deux sources échouent', async () => {
  const client = createQuotesClient({ fetchImpl: quotesFetch({ stooqOk: false, yahooOk: false }), cacheTtlMs: 60 * 1000 });
  const result = await client.getQuotes();
  assert.equal(result.quotes.length, 15);
  for (const quote of result.quotes) {
    assert.equal(quote.value, null);
    assert.ok(quote.reason, 'chaque indice sans cotation doit avoir une raison');
  }
  const sp500 = result.quotes.find((q) => q.id === 'sp500');
  assert.equal(sp500.reason, 'Aucune source gratuite sans clé n’a renvoyé de cotation vérifiable (Stooq puis Yahoo Finance).');
});

await test('quotes: needsQuotes détecte les demandes macro', async () => {
  assert.equal(needsQuotes('Quelle est la cotation du S&P 500 ?'), true);
  assert.equal(needsQuotes('le CAC 40 aujourd’hui'), true);
  assert.equal(needsQuotes('le cours du pétrole Brent'), true);
  assert.equal(needsQuotes('Bonjour, comment ça va ?'), false);
  assert.equal(needsQuotes(''), false);
});

await test('quotes: formatQuotesBlock liste chaque valeur avec source et date', async () => {
  const block = formatQuotesBlock({
    quotes: [
      { id: 'sp500', label: 'S&P 500', value: 7295.67, changePercent: 1.1, currency: 'USD', source: 'Stooq', timestamp: '2026-11-27T00:00:00.000Z', reason: null },
      { id: 'dow', label: 'Dow Jones', value: null, changePercent: null, currency: 'USD', source: null, timestamp: null, reason: 'Aucune source gratuite sans clé n’a renvoyé de cotation vérifiable (Stooq puis Yahoo Finance).' },
    ],
  });
  assert.ok(block.startsWith('[Cotations vérifiées en direct'));
  assert.ok(block.includes('7295.67'));
  assert.ok(block.includes('Stooq'));
  assert.ok(block.includes('2026-11-27'));
  assert.ok(block.includes('Dow Jones : null'));
  assert.equal(formatQuotesBlock(null), '');
});

await test('quotes: GET /api/quotes renvoie les 15 indices', async () => {
  const h = createHandler({ config: baseConfig(), errors: new ErrorBuffer(), fetchImpl: quotesFetch() });
  const r = await call(h, { method: 'GET', url: '/api/quotes' });
  assert.equal(r.status, 200);
  assert.equal(r.json.quotes.length, 15);
  const sp500 = r.json.quotes.find((q) => q.id === 'sp500');
  assert.equal(sp500.value, 7295.67);
  assert.equal(sp500.source, 'Stooq');
  assert.ok(r.json.fetchedAt);
});

await test('omega: une demande macro injecte les cotations vérifiées dans le prompt Gemini', async () => {
  const { fetchMock, calls } = geminiMock({ 'gemini-3.8-flash': ['Le S&P 500 est à 7295.67.'] });
  const quotes = {
    fetchedAt: '2026-11-28T00:00:00.000Z',
    sources: 'test',
    quotes: [
      { id: 'sp500', label: 'S&P 500', value: 7295.67, changePercent: 1.1, previousClose: 7216.2, currency: 'USD', unit: 'points', source: 'Stooq', symbol: '^USLC', timestamp: '2026-11-27T00:00:00.000Z', reason: null },
    ],
  };
  const omega = new OmegaClient({ apiKey: FAKE_KEY, timeoutMs: 5000, fetchImpl: fetchMock, quotesFn: async () => quotes });
  const h = createHandler({ config: baseConfig(), omega, errors: new ErrorBuffer() });
  const r = await call(h, { method: 'POST', url: '/api/omega/ask', headers: { 'content-type': 'application/json' }, body: omegaBody('business_ultimum', 'macro', 'Quelle est la cotation du S&P 500 ?') });
  assert.equal(r.status, 200);
  assert.equal(r.json.answer, 'Le S&P 500 est à 7295.67.');
  assert.ok(String(calls[0].body).includes('7295.67'), 'le prompt Gemini doit contenir la cotation vérifiée');
  assert.ok(String(calls[0].body).includes('Cotations vérifiées en direct'), 'le prompt Gemini doit contenir l’en-tête des cotations');
  assert.ok(r.json.quotes, 'la réponse doit inclure les cotations');
  assert.equal(r.json.quotes.quotes[0].value, 7295.67);
});

await test('omega: une question non macro n’appelle pas les cotations', async () => {
  let called = 0;
  const { fetchMock } = geminiMock({ 'gemini-3.8-flash': ['Bonjour.'] });
  const omega = new OmegaClient({ apiKey: FAKE_KEY, timeoutMs: 5000, fetchImpl: fetchMock, quotesFn: async () => { called += 1; return null; } });
  const h = createHandler({ config: baseConfig(), omega, errors: new ErrorBuffer() });
  const r = await call(h, { method: 'POST', url: '/api/omega/ask', headers: { 'content-type': 'application/json' }, body: omegaBody('business_ultimum', 'brief', 'Bonjour, prépare-moi un résumé.') });
  assert.equal(r.status, 200);
  assert.equal(called, 0);
  assert.equal(r.json.quotes, undefined);
});

await test('invest: connector-refused order is recorded with its reason', async () => {
    const { h } = investSetup({
      signals: { BTC: { answer: 'ACHETER — momentum.', confidence: 80 } },
      ndaxState: {
        evaluate: (body, json) =>
          json(403, { allowed: false, blockReason: 'confidence_below_minimum', detail: 'connector-side check' }),
      },
    });
    await investEnable(h, ['BTC']);
    const r = await investRun(h, { prices: { BTC: 95000 } });
    assert.equal(r.json.results[0].allowed, false);
    assert.equal(r.json.results[0].reason, 'confidence_below_minimum');
  });

  // ---------- OMEGA AI image generation (Pollinations free tier) ----------
    const FAKE_JPEG = Buffer.from([
          0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
        ]);
    function imageFetchMock({ status = 200, contentType = 'image/jpeg', body = FAKE_JPEG } = {} {
          const calls = [];
          const fn = async (url, opts) => {
                  calls.push({ url, opts });
                  return {
                            status,
                            ok: status >= 200 && status < 300,
                            headers: {
                                        get: (name) =>
                                                      String(name).toLowerCase() === 'content-type' ? contentType : null,
                            },
                            arrayBuffer: async () =>
                                        body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
                  };
          }
                fn.calls = calls;
          return fn;
    }
    function makeBinaryRes() {
          const res = {
                  statusCode: 200,
                  headers: {},
                  chunks: [],
                  setHeader(k, v) {
                            this.headers[k.toLowerCase()] = v;
                  },
                  end(chunk) {
                            if (chunk !== undefined) {
                                        this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
                            }
                  },
          };
          return res;
    }
    async function callBinary(handler, opts) {
          const req = makeReq(opts);
          const res = makeBinaryRes();
          await handler(req, res);
          return { status: res.statusCode, headers: res.headers, body: Buffer.concat(res.chunks) };
    }
    function imageHandler(fetchMock) {
          return createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    }
  
  await test('imagegen: empty and over-long prompts are rejected', async () => {
        const { ImageGenerator } = require('../src/imagegen');
        const gen = new ImageGenerator({ fetchImpl: imageFetchMock() });
        await assert.rejects(gen.generate({ prompt: '   ' }), (e) => e.code === 'INVALID_PROMPT');
        await assert.rejects(gen.generate({ prompt: 'x'.repeat(1001) }), (e) => e.code === 'INVALID_PROMPT');
        await assert.rejects(gen.generate({}), (e) => e.code === 'INVALID_PROMPT');
  });
  
  await test('imagegen: sizes clamp to the free-tier range and the URL is deterministic', async () => {
        const { ImageGenerator } = require('../src/imagegen');
        const fetchMock = imageFetchMock();
        const gen = new ImageGenerator({ fetchImpl: fetchMock });
        const r = await gen.generate({ prompt: 'red clock', width: 100, height: 5000 });
        assert.equal(r.width, 256);
        assert.equal(r.height, 768);
        assert.equal(r.model, 'flux');
        assert.equal(r.cached, false);
        assert.ok(Buffer.isBuffer(r.buffer));
        const url = fetchMock.calls[0].url;
        assert.ok(url.startsWith('https://image.pollinations.ai/prompt/red%20clock?'));
        assert.ok(url.includes('width=256'));
        assert.ok(url.includes('height=768'));
        assert.ok(url.includes('model=flux'));
        assert.ok(url.includes('nologo=true'));
        const gen2 = new ImageGenerator({ fetchImpl: imageFetchMock() });
        const url2 = gen2.buildUrl('red clock', 256, 768);
        assert.equal(url, url2);
  });
  
  await test('imagegen: second identical prompt is served from cache without a second fetch', async () => {
        const { ImageGenerator } = require('../src/imagegen');
        const fetchMock = imageFetchMock();
        const gen = new ImageGenerator({ fetchImpl: fetchMock });
        const first = await gen.generate({ prompt: 'blue ocean' });
        const second = await gen.generate({ prompt: 'blue ocean' });
        assert.equal(fetchMock.calls.length, 1);
        assert.equal(first.cached, false);
        assert.equal(second.cached, true);
        assert.ok(second.buffer.equals(first.buffer));
  });
  
  await test('imagegen: 429, 402 (free limit) , 500 and non-image responses become honest errors', async () => {
        const { ImageGenerator } = require('../src/imagegen');
        const limited = new ImageGenerator({ fetchImpl: imageFetchMock({ status: 429 }) });
        await assert.rejects(limited.generate({ prompt: 'x' }), (e) => e.code === 'RATE_LIMITED');
        const freeLimit = new ImageGenerator({ fetchImpl: imageFetchMock({ status: 402 }) });
        await assert.rejects(
                freeLimit.generate({ prompt: 'x' }),
                (e) => e.code === 'RATE_LIMITED' && e.retryAfter === 45
                      );
        const broken = new ImageGenerator({ fetchImpl: imageFetchMock({ status: 500 }) });
        await assert.rejects(broken.generate({ prompt: 'x' }), (e) => e.code === 'UPSTREAM');
        const html = new ImageGenerator({
                fetchImpl: imageFetchMock({ status: 200, contentType: 'text/html', body: Buffer.from('<html>') }),
        });
        await assert.rejects(html.generate({ prompt: 'x' }), (e) => e.code === 'UPSTREAM');
  });
  
  await test('image route: valid prompt returns the JPEG bytes with image headers', async () => {
        const fetchMock = imageFetchMock();
        const h = imageHandler(fetchMock);
        const r = await callBinary(h, {
                method: 'POST',
                url: '/api/omega/image/generate',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ prompt: 'red clock', width: 512, height: 512 }),
        });
        assert.equal(r.status, 200);
        assert.equal(r.headers['content-type'], 'image/jpeg');
        assert.equal(r.headers['x-image-model'], 'flux');
        assert.equal(r.headers['x-image-cached'], 'false');
        assert.ok(r.body.equals(FAKE_JPEG));
        assert.equal(fetchMock.calls.length, 1);
  });
  
  await test('image route: missing, empty and over-long prompts return 400 invalid_image_request', async () => {
        const h = imageHandler(imageFetchMock());
        for (const body of [{}, { prompt: '' }, { prompt: '   ' }, { prompt: 'x'.repeat(1001) }]) {
                const r = await call(h, {
                          method: 'POST',
                          url: '/api/omega/image/generate',
                          headers: { 'content-type': 'application/json' },
                          body: JSON.stringify(body),
                });
                assert.equal(r.status, 400);
                assert.equal(r.json.error, 'invalid_image_request');
        }
  });
  
  await test('image route: upstream 429 becomes 429 image_rate_limited with retry-after', async () => {
        const h = imageHandler(imageFetchMock({ status: 429 }));
        const r = await call(h, {
                method: 'POST',
                url: '/api/omega/image/generate',
              headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ prompt: 'red clock' }),
        });
        assert.equal(r.status, 429);
        assert.equal(r.json.error, 'image_rate_limited');
        assert.equal(r.headers['retry-after'], '45');
  });
  
  await test('image route: upstream 500 becomes 502 image_upstream_error; bad JSON is 400', async () => {
        const h = imageHandler(imageFetchMock({ status: 500 }));
        const r = await call(h, {
                method: 'POST',
                url: '/api/omega/image/generate',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ prompt: 'red clock' }),
        });
      assert.equal(r.status, 502);
        assert.equal(r.json.error, 'image_upstream_error');
        const h2 = imageHandler(imageFetchMock());
        const bad = await call(h2, {
                method: 'POST',
                url: '/api/omega/image/generate',
                headers: { 'content-type': 'application/json' },
                body: '{not json',
        });
        assert.equal(bad.status, 400);
        assert.equal(bad.json.error, 'invalid_json');
  });
  
  await test('imagegen config: IMAGEGEN_TIMEOUT_MS defaults to 45000 and honours env', async () => {
        assert.equal(loadConfig({}).imagegenTimeoutMs, 45000);
        assert.equal(loadConfig({ IMAGEGEN_TIMEOUT_MS: '5000' }).imagegenTimeoutMs, 5000);
        assert.equal(loadConfig({ IMAGEGEN_TIMEOUT_MS: 'nope' }).imagegenTimeoutMs, 45000);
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
