'use strict';

/**
 * Offline tests for src/voice.js — mocked fetch, no network, no keys.
 *
 * Run: node test/run-tests-voice.js
 */

const assert = require('node:assert/strict');
const { VoiceSynthesizer, VoiceError, VOICES, voiceFor } = require('../src/voice');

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

function mp3FetchMock({ status = 200, contentType = 'audio/mpeg', bytes = null } = {}) {
  let calls = 0;
  let lastUrl = '';
  const payload = bytes || Buffer.from([0xff, 0xfb, 0x90, 0x00, 1, 2, 3, 4]);
  const fetchMock = async (url) => {
    calls += 1;
    lastUrl = String(url);
    return {
      status,
      headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? contentType : '') },
      arrayBuffer: async () => payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength),
    };
  };
  fetchMock.calls = () => calls;
  fetchMock.lastUrl = () => lastUrl;
  return fetchMock;
}

async function main() {
  await test('voice: the 6 simulated voices are catalogued with a language each', async () => {
    assert.equal(VOICES.length, 6);
    for (const v of VOICES) {
      assert.ok(typeof v.id === 'string' && v.id.length > 0);
      assert.ok(['fr', 'en', 'es', 'de'].includes(v.lang), 'lang for ' + v.id);
    }
    assert.equal(voiceFor('lea').lang, 'fr');
    assert.equal(voiceFor('aurora').lang, 'en');
    assert.equal(voiceFor('nope'), null);
  });

  await test('voice: synthesis returns MP3 bytes with voice and lang', async () => {
    const fetchMock = mp3FetchMock();
    const synth = new VoiceSynthesizer({ fetchImpl: fetchMock });
    const res = await synth.synthesize({ text: 'Bonjour, je suis OMEGA AI.', voice: 'lea' });
    assert.equal(res.contentType, 'audio/mpeg');
    assert.equal(res.voice, 'lea');
    assert.equal(res.lang, 'fr');
    assert.equal(res.cached, false);
    assert.ok(Buffer.isBuffer(res.buffer) && res.buffer.length > 0);
    assert.ok(fetchMock.lastUrl().includes('tl=fr'), 'URL carries tl=fr');
    assert.ok(fetchMock.lastUrl().includes('client=gtx'), 'URL carries client=gtx');
  });

  await test('voice: english voice maps to tl=en', async () => {
    const fetchMock = mp3FetchMock();
    const synth = new VoiceSynthesizer({ fetchImpl: fetchMock });
    const res = await synth.synthesize({ text: 'Hello, I am OMEGA AI.', voice: 'aurora' });
    assert.equal(res.lang, 'en');
    assert.ok(fetchMock.lastUrl().includes('tl=en'));
  });

  await test('voice: empty and over-long texts are rejected', async () => {
    const synth = new VoiceSynthesizer({ fetchImpl: mp3FetchMock() });
    await assert.rejects(synth.synthesize({ text: '', voice: 'lea' }), (e) => e instanceof VoiceError && e.code === 'INVALID_TEXT');
    await assert.rejects(synth.synthesize({ text: 'x'.repeat(201), voice: 'lea' }), (e) => e.code === 'INVALID_TEXT');
    await assert.rejects(synth.synthesize({ text: 'ok' }), (e) => e.code === 'INVALID_VOICE');
    await assert.rejects(synth.synthesize({ text: 'ok', voice: 'mickey' }), (e) => e.code === 'INVALID_VOICE');
  });

  await test('voice: second identical text is served from cache without a second fetch', async () => {
    const fetchMock = mp3FetchMock();
    const synth = new VoiceSynthesizer({ fetchImpl: fetchMock });
    const a = await synth.synthesize({ text: 'Bonjour.', voice: 'lea' });
    const b = await synth.synthesize({ text: 'Bonjour.', voice: 'lea' });
    assert.equal(a.cached, false);
    assert.equal(b.cached, true);
    assert.equal(fetchMock.calls(), 1);
    assert.ok(a.buffer.equals(b.buffer));
  });

  await test('voice: 429 and 403 upstream become RATE_LIMITED with retryAfter 60', async () => {
    for (const status of [429, 403]) {
      const synth = new VoiceSynthesizer({ fetchImpl: mp3FetchMock({ status }) });
      await assert.rejects(
        synth.synthesize({ text: 'Bonjour.', voice: 'lea' }),
        (e) => e instanceof VoiceError && e.code === 'RATE_LIMITED' && e.retryAfter === 60
      );
    }
  });

  await test('voice: 500, non-audio and empty bodies become UPSTREAM', async () => {
    const s500 = new VoiceSynthesizer({ fetchImpl: mp3FetchMock({ status: 500 }) });
    await assert.rejects(s500.synthesize({ text: 'Bonjour.', voice: 'lea' }), (e) => e.code === 'UPSTREAM');
    const sHtml = new VoiceSynthesizer({ fetchImpl: mp3FetchMock({ contentType: 'text/html' }) });
    await assert.rejects(sHtml.synthesize({ text: 'Bonjour.', voice: 'lea' }), (e) => e.code === 'UPSTREAM');
    const sEmpty = new VoiceSynthesizer({ fetchImpl: mp3FetchMock({ bytes: Buffer.alloc(0) }) });
    await assert.rejects(sEmpty.synthesize({ text: 'Bonjour.', voice: 'lea' }), (e) => e.code === 'UPSTREAM');
  });

  await test('voice: a fetch that never resolves becomes TIMEOUT', async () => {
    const hanging = () => new Promise(() => {});
    const synth = new VoiceSynthesizer({ fetchImpl: hanging, timeoutMs: 50 });
    await assert.rejects(synth.synthesize({ text: 'Bonjour.', voice: 'lea' }), (e) => e instanceof VoiceError && e.code === 'TIMEOUT');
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
