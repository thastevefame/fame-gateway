'use strict';

/**
 * Offline tests for src/capabilities.js — pure data, no network.
 *
 * Run: node test/run-tests-capabilities.js
 */

const assert = require('node:assert/strict');
const { CAPABILITIES, STATUSES, getCapabilities, statusOf } = require('../src/capabilities');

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
  await test('capabilities: all 9 features are listed', async () => {
    const keys = Object.keys(CAPABILITIES).sort();
    assert.deepEqual(keys, [
      'accounts', 'ask', 'credits', 'evaluations', 'image',
      'payments', 'songs', 'video', 'voice',
    ]);
  });

  await test('capabilities: every status is in the allowed set', async () => {
    for (const [name, entry] of Object.entries(CAPABILITIES)) {
      assert.ok(STATUSES.includes(entry.status), name + ' has status ' + entry.status);
      assert.ok(typeof entry.label === 'string' && entry.label.length > 0);
      assert.ok(typeof entry.detail === 'string' && entry.detail.length > 0);
    }
  });

  await test('capabilities: video is honestly unavailable with an alternative', async () => {
    assert.equal(CAPABILITIES.video.status, 'unavailable');
    assert.ok(typeof CAPABILITIES.video.alternative === 'string');
    assert.equal(CAPABILITIES.video.endpoint, null);
  });

  await test('capabilities: ask, voice and image are live', async () => {
    assert.equal(CAPABILITIES.ask.status, 'live');
    assert.equal(CAPABILITIES.voice.status, 'live');
    assert.equal(CAPABILITIES.image.status, 'live');
    assert.equal(CAPABILITIES.songs.status, 'demo');
    assert.equal(CAPABILITIES.credits.status, 'local');
    assert.equal(CAPABILITIES.accounts.status, 'local');
    assert.equal(CAPABILITIES.payments.status, 'manual');
  });

  await test('capabilities: getCapabilities returns a copy (mutations do not leak)', async () => {
    const a = getCapabilities();
    a.ask.status = 'broken';
    assert.equal(getCapabilities().ask.status, 'live');
    assert.equal(statusOf('ask').status, 'live');
    assert.equal(statusOf('nope'), null);
    assert.equal(statusOf(null), null);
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
