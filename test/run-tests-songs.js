'use strict';

/**
 * Offline tests for src/songs.js — pure computation, no network, no keys.
 *
 * Run: node test/run-tests-songs.js
 */

const assert = require('node:assert/strict');
const { SongSynthesizer, SongError, STYLE_NAMES, SAMPLE_RATE, encodeWav } = require('../src/songs');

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

function readWavHeader(buf) {
  return {
    riff: buf.toString('ascii', 0, 4),
    wave: buf.toString('ascii', 8, 12),
    fmt: buf.toString('ascii', 12, 16),
    audioFormat: buf.readUInt16LE(20),
    channels: buf.readUInt16LE(22),
    sampleRate: buf.readUInt32LE(24),
    bits: buf.readUInt16LE(34),
    data: buf.toString('ascii', 36, 40),
    dataBytes: buf.readUInt32LE(40),
  };
}

async function main() {
  await test('songs: the 4 styles exist', async () => {
    assert.deepEqual([...STYLE_NAMES].sort(), ['chill', 'electro', 'pop', 'rock']);
  });

  await test('songs: compose returns a valid 16-bit mono WAV of the right length', async () => {
    const synth = new SongSynthesizer();
    const res = await synth.compose({ prompt: 'une chanson douce', durationSeconds: 10, style: 'pop' });
    assert.equal(res.contentType, 'audio/wav');
    assert.equal(res.durationSeconds, 10);
    assert.equal(res.style, 'pop');
    assert.equal(res.cached, false);
    const h = readWavHeader(res.buffer);
    assert.equal(h.riff, 'RIFF');
    assert.equal(h.wave, 'WAVE');
    assert.equal(h.fmt, 'fmt ');
    assert.equal(h.audioFormat, 1);
    assert.equal(h.channels, 1);
    assert.equal(h.sampleRate, SAMPLE_RATE);
    assert.equal(h.bits, 16);
    assert.equal(h.data, 'data');
    assert.equal(h.dataBytes, 10 * SAMPLE_RATE * 2);
    assert.equal(res.buffer.length, 44 + 10 * SAMPLE_RATE * 2);
  });

  await test('songs: the same prompt + duration + style returns identical bytes', async () => {
    const synth = new SongSynthesizer();
    const a = await synth.compose({ prompt: 'test déterministe', durationSeconds: 10, style: 'rock' });
    const b = await synth.compose({ prompt: 'test déterministe', durationSeconds: 10, style: 'rock' });
    assert.equal(b.cached, true);
    assert.ok(a.buffer.equals(b.buffer));
    assert.equal(a.seed, b.seed);
  });

  await test('songs: different styles and prompts produce different audio', async () => {
    const synth = new SongSynthesizer();
    const a = await synth.compose({ prompt: 'même texte', durationSeconds: 10, style: 'pop' });
    const b = await synth.compose({ prompt: 'même texte', durationSeconds: 10, style: 'chill' });
    const c = await synth.compose({ prompt: 'autre texte', durationSeconds: 10, style: 'pop' });
    assert.ok(!a.buffer.equals(b.buffer), 'style changes the audio');
    assert.ok(!a.buffer.equals(c.buffer), 'prompt changes the audio');
  });

  await test('songs: the audio is not silence (samples vary)', async () => {
    const synth = new SongSynthesizer();
    const res = await synth.compose({ prompt: 'bruit', durationSeconds: 10, style: 'electro' });
    let min = 32767;
    let max = -32768;
    let sumAbs = 0;
    const n = Math.floor(res.buffer.length / 2);
    for (let i = 44; i + 1 < res.buffer.length; i += 2) {
      const v = res.buffer.readInt16LE(i);
      if (v < min) min = v;
      if (v > max) max = v;
      sumAbs += Math.abs(v);
    }
    assert.ok(max - min > 5000, 'peak-to-peak range is audible, got ' + (max - min));
    assert.ok(sumAbs / n > 100, 'average level is not silence');
  });

  await test('songs: invalid prompt, duration and style are rejected', async () => {
    const synth = new SongSynthesizer();
    assert.throws(() => synth.compose({ prompt: '', durationSeconds: 10 }), (e) => e instanceof SongError && e.code === 'INVALID_REQUEST');
    assert.throws(() => synth.compose({ prompt: 'x'.repeat(201), durationSeconds: 10 }), (e) => e.code === 'INVALID_REQUEST');
    assert.throws(() => synth.compose({ prompt: 'ok', durationSeconds: 5 }), (e) => e.code === 'INVALID_REQUEST');
    assert.throws(() => synth.compose({ prompt: 'ok', durationSeconds: 181 }), (e) => e.code === 'INVALID_REQUEST');
    assert.throws(() => synth.compose({ prompt: 'ok', durationSeconds: 10.5 }), (e) => e.code === 'INVALID_REQUEST');
    assert.throws(() => synth.compose({ prompt: 'ok', durationSeconds: 10, style: 'jazz' }), (e) => e.code === 'INVALID_REQUEST');
  });

  await test('songs: encodeWav writes a correct header for a known mix', async () => {
    const mix = new Float32Array([0, 0.5, -0.5, 1, -1]);
    const buf = encodeWav(mix);
    const h = readWavHeader(buf);
    assert.equal(h.riff, 'RIFF');
    assert.equal(h.dataBytes, 10);
    assert.equal(buf.readInt16LE(44), 0);
    assert.equal(buf.readInt16LE(46), Math.round(0.5 * 0.85 * 32767));
    assert.equal(buf.readInt16LE(50), Math.round(0.85 * 32767));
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
