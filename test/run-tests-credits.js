'use strict';

/**
 * Offline tests for src/credits.js — pure computation, no network.
 *
 * Run: node test/run-tests-credits.js
 */

const assert = require('node:assert/strict');
const { quote, tierFor, tiers, PRICES } = require('../src/credits');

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

async function main() {
  await test('credits: the frozen prices are 0.09 $/min songs, 0.99 $/min video, 1.99 $/mo pro', async () => {
    assert.equal(PRICES.songPerMinuteUsd, 0.09);
    assert.equal(PRICES.videoPerMinuteUsd, 0.99);
    assert.equal(PRICES.proMonthlyUsd, 1.99);
    assert.equal(PRICES.currency, 'USD');
  });

  await test('credits: tiers are 30 s unlimited, 1 min x50, 2 min x20, 3 min x10', async () => {
    assert.deepEqual(tiers(), [
      { seconds: 30, freePerMonth: null },
      { seconds: 60, freePerMonth: 50 },
      { seconds: 120, freePerMonth: 20 },
      { seconds: 180, freePerMonth: 10 },
    ]);
    assert.equal(tierFor(30).seconds, 30);
    assert.equal(tierFor(31).seconds, 60);
    assert.equal(tierFor(120).seconds, 120);
    assert.equal(tierFor(180).seconds, 180);
    assert.equal(tierFor(181), null);
  });

  await test('credits: 30 seconds or less is always free and unlimited', async () => {
    const r = quote({ kind: 'song', seconds: 30, used: { 60: 50, 120: 20, 180: 10 } });
    assert.equal(r.free, true);
    assert.equal(r.costUsd, 0);
    assert.equal(r.freeRemaining, null);
  });

  await test('credits: a 3-minute song inside the tier is free, the 11th costs 0.27 $', async () => {
    const inside = quote({ kind: 'song', seconds: 180, used: { 180: 9 } });
    assert.equal(inside.free, true);
    assert.equal(inside.costUsd, 0);
    assert.equal(inside.freeRemaining, 0);
    const outside = quote({ kind: 'song', seconds: 180, used: { 180: 10 } });
    assert.equal(outside.free, false);
    assert.equal(outside.costUsd, 0.27);
    assert.equal(outside.billableMinutes, 3);
  });

  await test('credits: a 1-minute creation inside the 50/month tier is free, the 51st costs 0.09 $', async () => {
    const inside = quote({ kind: 'video', seconds: 60, used: { 60: 49 } });
    assert.equal(inside.free, true);
    assert.equal(inside.freeRemaining, 0);
    const outside = quote({ kind: 'video', seconds: 60, used: { 60: 50 } });
    assert.equal(outside.free, false);
    assert.equal(outside.costUsd, 0.99);
  });

  await test('credits: a 10-minute video has no free tier and costs 9.90 $', async () => {
    const r = quote({ kind: 'video', seconds: 600, used: {} });
    assert.equal(r.free, false);
    assert.equal(r.tierSeconds, null);
    assert.equal(r.costUsd, 9.9);
    assert.equal(r.billableMinutes, 10);
  });

  await test('credits: partial minutes bill rounded up (3 min 20 s = 4 min)', async () => {
    const r = quote({ kind: 'song', seconds: 200, used: {} });
    assert.equal(r.billableMinutes, 4);
    assert.equal(r.costUsd, 0.36);
  });

  await test('credits: Creator and beta accounts are never billed', async () => {
    const creator = quote({ kind: 'video', seconds: 600, used: { 60: 50, 120: 20, 180: 10 }, isCreator: true });
    assert.equal(creator.free, true);
    assert.equal(creator.costUsd, 0);
    const beta = quote({ kind: 'song', seconds: 180, used: { 180: 10 }, isBeta: true });
    assert.equal(beta.free, true);
    assert.equal(beta.costUsd, 0);
  });

  await test('credits: invalid kind, seconds and used counts are rejected', async () => {
    const invalid = (e) => e && e.code === 'INVALID_REQUEST';
    assert.throws(() => quote({ kind: 'image', seconds: 60 }), invalid);
    assert.throws(() => quote({ kind: 'song', seconds: 0 }), invalid);
    assert.throws(() => quote({ kind: 'song', seconds: 3601 }), invalid);
    assert.throws(() => quote({ kind: 'song', seconds: 60.5 }), invalid);
    assert.throws(() => quote({ kind: 'song', seconds: 60, used: { 60: -1 } }), invalid);
    assert.throws(() => quote({ kind: 'song', seconds: 60, used: 'lots' }), invalid);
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
