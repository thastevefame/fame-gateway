'use strict';

/**
 * Offline tests for src/relay.js — mocked fetch, no network, no keys.
 *
 * Run: node test/run-tests-relay.js
 */

const assert = require('node:assert/strict');
const { RelayRouter, RelayError, GROQ_URL, OPENROUTER_URL, parseChatContent } = require('../src/relay');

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

function omegaMock({ answer = 'gemini answer', model = 'gemini-3.5-flash-lite', fail = null } = {}) {
  return {
    ask: async () => {
      if (fail) {
        const e = new Error(fail.message);
        e.code = fail.code;
        throw e;
      }
      return { answer, model, cached: false, latencyMs: 5 };
    },
  };
}

function chatFetchMock({ status = 200, content = 'groq answer', model = 'llama-3.3-70b-versatile' } = {}) {
  let calls = 0;
  let lastUrl = '';
  let lastHeaders = null;
  const fetchMock = async (url, opts) => {
    calls += 1;
    lastUrl = String(url);
    lastHeaders = (opts && opts.headers) || null;
    return {
      status,
      json: async () => ({ choices: [{ message: { content } }], model }),
    };
  };
  fetchMock.calls = () => calls;
  fetchMock.lastUrl = () => lastUrl;
  fetchMock.lastHeaders = () => lastHeaders;
  return fetchMock;
}

async function main() {
  await test('relay: with no keys, only gemini is configured', async () => {
    const router = new RelayRouter({ omega: omegaMock() });
    assert.deepEqual(router.providers(), ['gemini']);
  });

  await test('relay: keys add groq and openrouter, in order', async () => {
    const router = new RelayRouter({
      omega: omegaMock(),
      groqApiKey: 'gsk_test',
      openRouterApiKey: 'sk-or-test',
    });
    assert.deepEqual(router.providers(), ['gemini', 'groq', 'openrouter']);
  });

  await test('relay: a gemini success returns immediately, provider gemini', async () => {
    const fetchMock = chatFetchMock();
    const router = new RelayRouter({
      omega: omegaMock(),
      fetchImpl: fetchMock,
      groqApiKey: 'gsk_test',
    });
    const res = await router.ask({ app: 'omega_ai', task: 'customer_service', input: 'Bonjour' });
    assert.equal(res.answer, 'gemini answer');
    assert.equal(res.provider, 'gemini');
    assert.equal(fetchMock.calls(), 0, 'no fallback call when gemini works');
  });

  await test('relay: when gemini fails, groq takes over with a Bearer key', async () => {
    const fetchMock = chatFetchMock({ content: 'groq a répondu' });
    const router = new RelayRouter({
      omega: omegaMock({ fail: { message: 'overloaded', code: 'OVERLOADED' } }),
      fetchImpl: fetchMock,
      groqApiKey: 'gsk_test',
    });
    const res = await router.ask({ app: 'omega_ai', task: 'customer_service', input: 'Bonjour' });
    assert.equal(res.answer, 'groq a répondu');
    assert.equal(res.provider, 'groq');
    assert.equal(fetchMock.lastUrl(), GROQ_URL);
    assert.equal(fetchMock.lastHeaders().authorization, 'Bearer gsk_test');
  });

  await test('relay: when gemini and groq fail, openrouter takes over', async () => {
    const fetchMock = chatFetchMock({ content: 'openrouter a répondu' });
    const router = new RelayRouter({
      omega: omegaMock({ fail: { message: 'down', code: 'UPSTREAM' } }),
      fetchImpl: async (url, opts) => {
        if (String(url).includes('groq')) {
          return { status: 500, json: async () => ({}) };
        }
        return fetchMock(url, opts);
      },
      groqApiKey: 'gsk_test',
      openRouterApiKey: 'sk-or-test',
    });
    const res = await router.ask({ app: 'omega_ai', task: 'customer_service', input: 'Bonjour' });
    assert.equal(res.answer, 'openrouter a répondu');
    assert.equal(res.provider, 'openrouter');
    assert.equal(fetchMock.lastUrl(), OPENROUTER_URL);
  });

  await test('relay: when every provider fails, UNAVAILABLE is thrown', async () => {
    const failingFetch = async () => ({ status: 500, json: async () => ({}) });
    const router = new RelayRouter({
      omega: omegaMock({ fail: { message: 'down', code: 'UPSTREAM' } }),
      fetchImpl: failingFetch,
      groqApiKey: 'gsk_test',
      openRouterApiKey: 'sk-or-test',
    });
    await assert.rejects(
      router.ask({ app: 'omega_ai', task: 'customer_service', input: 'Bonjour' }),
      (e) => e instanceof RelayError && e.code === 'UNAVAILABLE'
    );
  });

  await test('relay: empty input is rejected before any provider is called', async () => {
    const fetchMock = chatFetchMock();
    const router = new RelayRouter({ omega: omegaMock(), fetchImpl: fetchMock, groqApiKey: 'x' });
    await assert.rejects(router.ask({ app: 'omega_ai', task: 'customer_service', input: '   ' }), (e) => e.code === 'INVALID_INPUT');
    assert.equal(fetchMock.calls(), 0);
  });

  await test('relay: parseChatContent extracts the first choice', async () => {
    assert.equal(parseChatContent({ choices: [{ message: { content: '  hello  ' } }] }), 'hello');
    assert.equal(parseChatContent({ choices: [] }), '');
    assert.equal(parseChatContent(null), '');
    assert.equal(parseChatContent({}), '');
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
