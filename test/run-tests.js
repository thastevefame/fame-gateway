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
      const model = url.includes('gemini-2.5-flash-lite')
        ? 'gemini-2.5-flash-lite'
        : 'gemini-2.5-flash';
      calls.push({ url, model, headers: opts.headers || {}, body: opts.body });
      const next = (queues[model] || []).shift();
      if (typeof next === 'function') return next();
      if (next && next.status) {
        return {
          status: next.status,
          ok: next.status >= 200 && next.status < 300,
          headers: { get: () => 'application/json' },
          json: async () => next.json || { error: { message: 'upstream error' } },
          text: async () => JSON.stringify(next.json || { error: { message: 'upstream error' } }),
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

  await test('config: OMEGA_TIMEOUT_MS defaults to 8000, invalid values fall back', async () => {
    assert.equal(loadConfig({}).omegaTimeoutMs, 8000);
    assert.equal(loadConfig({}).geminiApiKey, '');
    assert.equal(loadConfig({ OMEGA_TIMEOUT_MS: 'abc' }).omegaTimeoutMs, 8000);
    assert.equal(loadConfig({ OMEGA_TIMEOUT_MS: '-5' }).omegaTimeoutMs, 8000);
  });

  await test('omega: relay ask returns answer + model + latencyMs, cached:false', async () => {
    const { fetchMock, calls } = geminiMock({ 'gemini-2.5-flash': ['Brouillon prêt.'] });
    const h = createHandler({ config: baseConfig(), fetchImpl: fetchMock, errors: new ErrorBuffer() });
    const r = await call(h, {
      method: 'POST',
      url: '/api/omega/ask',
      headers: { 'content-type': 'application/json' },
      body: omegaBody('relay', 'triage', 'Bonjour, je veux un devis.'),
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.answer, 'Brouillon prêt.');
    assert.equal(r.json.model, 'gemini-2.5-flash');
    assert.equal(r.json.cached, false);
    assert.equal(typeof r.json.latencyMs, 'number');
    assert.ok(r.json.latencyMs >= 0);
    assert.equal(r.json.confidence, undefined);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.includes('gemini-2.5-flash'));
    assert.ok(!calls[0].url.includes(FAKE_KEY), 'key must never be in the URL');
    assert.equal(calls[0].headers['x-goog-api-key'], FAKE_KEY);
  });

  await test('omega: cascade on 429 — Flash 429 then Lite succeeds, model = Lite', async () => {
    const { fetchMock, calls } = geminiMock({
      'gemini-2.5-flash': [{ status: 429 }],
      'gemini-2.5-flash-lite': ['Réponse Lite.'],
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
    assert.equal(r.json.model, 'gemini-2.5-flash-lite');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].model, 'gemini-2.5-flash');
    assert.equal(calls[1].model, 'gemini-2.5-flash-lite');
  });

  await test('omega: both models 429 returns 502 omega_rate_limited', async () => {
    const { fetchMock, calls } = geminiMock({
      'gemini-2.5-flash': [{ status: 429 }],
      'gemini-2.5-flash-lite': [{ status: 429 }],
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

  await test('omega: cache — 2nd identical call served from cache, no 2nd fetch', async () => {
    const { fetchMock, calls } = geminiMock({ 'gemini-2.5-flash': ['Première réponse.'] });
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
    const { fetchMock, calls } = geminiMock({ 'gemini-2.5-flash': ['R1', 'R2'] });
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
    const { fetchMock, calls } = geminiMock({ 'gemini-2.5-flash': ['V1', 'V2'] });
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
    const { fetchMock, calls } = geminiMock({ 'gemini-2.5-flash': ['Ne doit pas être appelé.'] });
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
      'gemini-2.5-flash': ['{"answer": "Signal haussier sur NVDA.", "confidence": 82}'],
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
    assert.equal(r.json.model, 'gemini-2.5-flash');
  });

  await test('omega marketpulse: disclaimer already present is not duplicated', async () => {
    const { fetchMock } = geminiMock({
      'gemini-2.5-flash': ['{"answer": "Attendre. Pas un conseil financier.", "confidence": 45}'],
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
      'gemini-2.5-flash': ['Signal haussier, achetez sans hésiter.'],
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
      'gemini-2.5-flash': [{ status: 500 }, 'Succès après erreur.'],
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
    const { fetchMock } = geminiMock({ 'gemini-2.5-flash': ['OK.'] });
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
      'gemini-2.5-flash': [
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
