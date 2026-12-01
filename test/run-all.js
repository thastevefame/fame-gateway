'use strict';

/**
 * Run every gateway test file (existing suite + new OMEGA AI modules)
 * and print one total. Each file runs in its own process so a failure
 * in one cannot hide the results of the others.
 *
 * Run: node test/run-all.js
 */

const { spawnSync } = require('node:child_process');
const path = require('node:path');

const FILES = [
  'run-tests.js',
  'run-tests-voice.js',
  'run-tests-songs.js',
  'run-tests-evaluate.js',
  'run-tests-credits.js',
  'run-tests-capabilities.js',
  'run-tests-relay.js',
  'run-tests-paypal.js',
  'run-tests-paypal-checkout.js',
];

let totalPassed = 0;
let totalFailed = 0;
const failedFiles = [];

for (const file of FILES) {
  const full = path.join(__dirname, file);
  const res = spawnSync(process.execPath, [full], { encoding: 'utf8' });
  const out = (res.stdout || '') + (res.stderr || '');
  const match = out.match(/(\d+) passed, (\d+) failed/);
  const passed = match ? Number(match[1]) : 0;
  const failed = match ? Number(match[2]) : 1;
  totalPassed += passed;
  totalFailed += failed;
  console.log(`\n=== ${file}: ${passed} passed, ${failed} failed ===`);
  if (failed > 0 || res.status !== 0) {
    failedFiles.push(file);
    console.log(out.split('\n').filter((l) => l.includes('FAIL') || l.includes('Failures')).join('\n'));
  }
}

console.log(`\nTOTAL: ${totalPassed} passed, ${totalFailed} failed`);
if (failedFiles.length > 0) {
  console.log('Failed files: ' + failedFiles.join(', '));
  process.exitCode = 1;
}
