'use strict';

/**
 * Offline tests for src/evaluate.js — mocked omega client, no network.
 *
 * Run: node test/run-tests-evaluate.js
 */

const assert = require('node:assert/strict');
const { ProductEvaluator, EvaluateError, PRODUCTS, parseValuation } = require('../src/evaluate');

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

function omegaMock(answer, { model = 'gemini-3.5-flash-lite' } = {}) {
  let calls = 0;
  let lastArgs = null;
  const omega = {
    calls: () => calls,
    lastArgs: () => lastArgs,
    ask: async (args) => {
      calls += 1;
      lastArgs = args;
      return { answer, model, cached: false, latencyMs: 10 };
    },
  };
  return omega;
}

async function main() {
  await test('evaluate: the 8 products are listed (5 artists + 3 apps)', async () => {
    assert.equal(PRODUCTS.length, 8);
    assert.equal(PRODUCTS.filter((p) => p.kind === 'artist').length, 5);
    assert.equal(PRODUCTS.filter((p) => p.kind === 'app').length, 3);
  });

  await test('evaluate: a JSON valuation is parsed and flagged evaluated', async () => {
    const omega = omegaMock('{"low": 50000, "high": 400000, "currency": "USD", "summary": "Bonne base, sans revenus."}');
    const ev = new ProductEvaluator({ omega });
    const res = await ev.evaluate({ product: 'relay' });
    assert.equal(res.product, 'relay');
    assert.equal(res.name, 'Relay');
    assert.equal(res.low, 50000);
    assert.equal(res.high, 400000);
    assert.equal(res.currency, 'USD');
    assert.equal(res.summary, 'Bonne base, sans revenus.');
    assert.equal(res.evaluated, true);
    assert.equal(res.cached, false);
    assert.ok(res.disclaimer.includes('non vérifiée'));
    assert.equal(omega.lastArgs().app, 'business_ultimum');
    assert.equal(omega.lastArgs().task, 'evaluate_product');
    assert.ok(omega.lastArgs().input.includes('Relay'));
  });

  await test('evaluate: JSON embedded in surrounding text is still parsed', async () => {
    const omega = omegaMock('Voici mon évaluation :\n{"low": 1000, "high": 2500, "currency": "USD", "summary": "Petit projet."}\nFin.');
    const ev = new ProductEvaluator({ omega });
    const res = await ev.evaluate({ product: 'chikas' });
    assert.equal(res.evaluated, true);
    assert.equal(res.low, 1000);
    assert.equal(res.high, 2500);
  });

  await test('evaluate: a non-JSON answer is returned raw, evaluated false, nothing invented', async () => {
    const omega = omegaMock('Je ne peux pas évaluer ce produit sans données financières.');
    const ev = new ProductEvaluator({ omega });
    const res = await ev.evaluate({ product: 'el-padre' });
    assert.equal(res.evaluated, false);
    assert.equal(res.low, null);
    assert.equal(res.high, null);
    assert.equal(res.answer, 'Je ne peux pas évaluer ce produit sans données financières.');
  });

  await test('evaluate: null values from the model stay null', async () => {
    const omega = omegaMock('{"low": null, "high": null, "currency": "USD", "summary": "Valeur réelle non disponible"}');
    const ev = new ProductEvaluator({ omega });
    const res = await ev.evaluate({ product: 'king-cognac-bear' });
    assert.equal(res.evaluated, false);
    assert.equal(res.summary, 'Valeur réelle non disponible');
  });

  await test('evaluate: unknown product is rejected', async () => {
    const omega = omegaMock('{}');
    const ev = new ProductEvaluator({ omega });
    await assert.rejects(ev.evaluate({ product: 'spotify' }), (e) => e instanceof EvaluateError && e.code === 'INVALID_PRODUCT');
    await assert.rejects(ev.evaluate({}), (e) => e.code === 'INVALID_PRODUCT');
    assert.equal(omega.calls(), 0);
  });

  await test('evaluate: second identical evaluation comes from cache', async () => {
    const omega = omegaMock('{"low": 1, "high": 2, "currency": "USD", "summary": "x"}');
    const ev = new ProductEvaluator({ omega });
    const a = await ev.evaluate({ product: 'marketpulse' });
    const b = await ev.evaluate({ product: 'marketpulse' });
    assert.equal(a.cached, false);
    assert.equal(b.cached, true);
    assert.equal(omega.calls(), 1);
  });

  await test('evaluate: omega timeouts and rate limits map to typed errors', async () => {
    const omegaTimeout = { ask: async () => { const e = new Error('timeout'); e.code = 'TIMEOUT'; throw e; } };
    const ev1 = new ProductEvaluator({ omega: omegaTimeout });
    await assert.rejects(ev1.evaluate({ product: 'relay' }), (e) => e instanceof EvaluateError && e.code === 'TIMEOUT');
    const omegaLimited = { ask: async () => { const e = new Error('limited'); e.code = 'RATE_LIMITED'; throw e; } };
    const ev2 = new ProductEvaluator({ omega: omegaLimited });
    await assert.rejects(ev2.evaluate({ product: 'relay' }), (e) => e.code === 'RATE_LIMITED');
  });

  await test('evaluate: parseValuation rejects malformed JSON', async () => {
    assert.equal(parseValuation('no json here'), null);
    assert.equal(parseValuation('{"low": "abc", "high": 5}'), null);
    assert.equal(parseValuation('{broken'), null);
    assert.equal(parseValuation(null), null);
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
