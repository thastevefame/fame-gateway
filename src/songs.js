'use strict';

/**
 * OMEGA AI songs — deterministic instrumental demo (WAV, no vocals).
 *
 * HONEST LIMIT: there is NO free provider that generates sung songs
 * (vocals + music) as MP3 files. Suno and Udio are paid (free tiers are
 * account-bound, non-commercial, and have no official public API), and
 * Hugging Face Inference is no longer free. This module does the closest
 * thing that is real, free, and testable server-side: it composes a
 * deterministic instrumental (chords + melody + bass + drums) from the
 * prompt as a seed, and returns a real playable WAV file.
 *
 * - Lyrics come from OMEGA AI itself: POST /api/omega/ask
 *   {app:"omega_ai", task:"customer_service", input:"Écris les paroles
 *   d'une chanson sur <sujet>"} — that endpoint already works live.
 * - The chant in a real voice (a client's voice, or a simulated voice)
 *   needs the owner's explicit consent AND a paid provider (Suno/Udio)
 *   — it is NOT what this endpoint does, and the app must say so.
 * - Output is WAV (16-bit PCM, mono, 22050 Hz), NOT MP3: encoding MP3
 *   needs an encoder (lame) that a zero-dependency server does not have.
 *   The app offers the WAV as "instrumental démo" and converts to MP3
 *   only if the user exports it elsewhere.
 *
 * Behaviour: pure computation (no network, no key), deterministic — the
 * same prompt + duration + style returns the same bytes. 5-minute
 * in-memory cache (max 10 entries). Generation is fast (< 1 s for 60 s
 * of audio). The prompt is used as a seed only and is never logged.
 */

const crypto = require('node:crypto');

const SAMPLE_RATE = 22050;
const MIN_DURATION_S = 10;
const MAX_DURATION_S = 180;
const DEFAULT_DURATION_S = 60;
const MAX_PROMPT_CHARS = 200;
const MAX_CACHE_ENTRIES = 10;
const CACHE_TTL_MS = 5 * 60 * 1000;

const STYLES = {
  pop: { bpm: 100, roots: [48, 43, 45, 41], scale: [0, 2, 4, 7, 9], minor: false, kick: true, hat: false },
  rock: { bpm: 120, roots: [45, 41, 48, 43], scale: [0, 3, 5, 7, 10], minor: true, kick: true, hat: true },
  chill: { bpm: 80, roots: [45, 41, 48, 43], scale: [0, 3, 5, 7, 10], minor: true, kick: false, hat: false },
  electro: { bpm: 122, roots: [45, 41, 43, 40], scale: [0, 3, 5, 7, 10], minor: true, kick: true, hat: true },
};

const STYLE_NAMES = Object.keys(STYLES);

/** mulberry32 — small deterministic PRNG seeded from the prompt hash. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function midiToFreq(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

function seedInt(prompt, durationSeconds, style) {
  const hash = crypto
    .createHash('sha256')
    .update(prompt + '|' + durationSeconds + '|' + style)
    .digest('hex');
  return Number.parseInt(hash.slice(0, 8), 16);
}

function cacheKey(prompt, durationSeconds, style) {
  return crypto
    .createHash('sha256')
    .update(prompt + '|' + durationSeconds + '|' + style)
    .digest('hex');
}

class SongError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

/** Add a sine note with a simple attack/decay envelope into the mix. */
function addNote(mix, start, len, freq, gain, harmonics) {
  const sr = SAMPLE_RATE;
  const s0 = Math.max(0, Math.floor(start * sr));
  const s1 = Math.min(mix.length, Math.floor((start + len) * sr));
  const attack = Math.floor(0.01 * sr);
  for (let i = s0; i < s1; i++) {
    const t = (i - s0) / sr;
    const pos = (i - s0) / Math.max(1, s1 - s0);
    const env = Math.min(1, (i - s0) / Math.max(1, attack)) * Math.pow(1 - pos, 1.6);
    let v = Math.sin(2 * Math.PI * freq * t);
    for (let h = 2; h <= harmonics; h++) {
      v += (0.3 / h) * Math.sin(2 * Math.PI * freq * h * t);
    }
    mix[i] += gain * env * v;
  }
}

/** Add a kick drum (sine pitch drop) at `start`. */
function addKick(mix, start, gain) {
  const sr = SAMPLE_RATE;
  const dur = 0.14;
  const s0 = Math.floor(start * sr);
  const s1 = Math.min(mix.length, Math.floor((start + dur) * sr));
  for (let i = s0; i < s1; i++) {
    const t = (i - s0) / sr;
    const freq = 45 + 85 * Math.exp(-t * 30);
    const env = Math.exp(-t * 28);
    mix[i] += gain * env * Math.sin(2 * Math.PI * freq * t);
  }
}

/** Add a short noise hi-hat at `start`. */
function addHat(mix, start, gain, rand) {
  const sr = SAMPLE_RATE;
  const dur = 0.03;
  const s0 = Math.floor(start * sr);
  const s1 = Math.min(mix.length, Math.floor((start + dur) * sr));
  for (let i = s0; i < s1; i++) {
    const pos = (i - s0) / Math.max(1, s1 - s0);
    mix[i] += gain * (1 - pos) * (rand() * 2 - 1);
  }
}

/** Encode a Float32Array mix (-1..1) as a 16-bit PCM mono WAV Buffer. */
function encodeWav(mix) {
  const n = mix.length;
  const dataBytes = n * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(SAMPLE_RATE, 24);
  buf.writeUInt32LE(SAMPLE_RATE * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  let peak = 0;
  for (let i = 0; i < n; i++) {
    const a = Math.abs(mix[i]);
    if (a > peak) peak = a;
  }
  const norm = peak > 0 ? 0.85 / peak : 1;
  for (let i = 0; i < n; i++) {
    let v = mix[i] * norm;
    if (v > 1) v = 1;
    if (v < -1) v = -1;
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  return buf;
}

class SongSynthesizer {
  constructor({ now } = {}) {
    this.now = now || Date.now;
    this.cache = new Map(); // key -> { expiresAt, buffer, durationSeconds, style, seed }
  }

  /**
   * Compose one instrumental.
   * Returns { buffer, contentType, durationSeconds, style, seed, cached }.
   * Throws SongError INVALID_REQUEST (bad prompt, duration 10-180 s,
   * or unknown style).
   */
  compose({ prompt, durationSeconds, style } = {}) {
    const text = typeof prompt === 'string' ? prompt.trim() : '';
    if (!text || text.length > MAX_PROMPT_CHARS) {
      throw new SongError('INVALID_REQUEST', 'prompt is required (1-200 chars)');
    }
    const dur = durationSeconds === undefined ? DEFAULT_DURATION_S : Number(durationSeconds);
    if (!Number.isInteger(dur) || dur < MIN_DURATION_S || dur > MAX_DURATION_S) {
      throw new SongError('INVALID_REQUEST', 'durationSeconds must be an integer 10-180');
    }
    const st = typeof style === 'string' ? style.trim().toLowerCase() : 'pop';
    const cfg = STYLES[st];
    if (!cfg) {
      throw new SongError('INVALID_REQUEST', 'unknown style (pop, rock, chill, electro)');
    }
    const key = cacheKey(text, dur, st);
    const hit = this.cache.get(key);
    if (hit && this.now() <= hit.expiresAt) {
      return { ...hit, cached: true };
    }
    if (hit) this.cache.delete(key);

    const seed = seedInt(text, dur, st);
    const rand = mulberry32(seed);
    const total = Math.floor(dur * SAMPLE_RATE);
    const mix = new Float32Array(total);
    const beat = 60 / cfg.bpm; // seconds per beat
    const bar = beat * 4;
    const bars = Math.max(1, Math.round(dur / bar));
    const scale = cfg.scale;
    let degree = 2; // melody starts mid-scale

    for (let b = 0; b < bars; b++) {
      const barStart = b * bar;
      if (barStart >= dur) break;
      const root = cfg.roots[b % cfg.roots.length];
      // Chord pad: root + third + fifth, whole bar, quiet.
      const third = root + (cfg.minor ? 3 : 4);
      const fifth = root + 7;
      for (const m of [root + 12, third + 12, fifth + 12]) {
        addNote(mix, barStart, bar, midiToFreq(m), 0.045, 1);
      }
      // Bass: root, one octave down, quarter notes.
      for (let q = 0; q < 4; q++) {
        addNote(mix, barStart + q * beat, beat * 0.9, midiToFreq(root - 12), 0.16, 1);
      }
      // Drums.
      if (cfg.kick) {
        for (let q = 0; q < 4; q++) addKick(mix, barStart + q * beat, 0.5);
      }
      if (cfg.hat) {
        for (let e = 0; e < 8; e++) {
          if (e % 2 === 1) addHat(mix, barStart + e * (beat / 2), 0.05, rand);
        }
      }
      // Melody: 8th-note random walk on the scale, 2 octaves.
      const eighth = beat / 2;
      for (let e = 0; e < 8; e++) {
        if (rand() < 0.28) continue; // rest
        degree += Math.floor(rand() * 5) - 2;
        if (degree < 0) degree = 0;
        if (degree > 9) degree = 9;
        const octave = 12 * Math.floor(degree / scale.length);
        const note = 60 + octave + scale[degree % scale.length];
        const len = rand() < 0.3 ? eighth * 2 : eighth;
        addNote(mix, barStart + e * eighth, len, midiToFreq(note), 0.11, 2);
      }
    }

    const buffer = encodeWav(mix);
    const result = {
      buffer,
      contentType: 'audio/wav',
      durationSeconds: dur,
      style: st,
      seed: seed.toString(16),
      cached: false,
    };
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, { ...result, expiresAt: this.now() + CACHE_TTL_MS });
    return result;
  }
}

module.exports = {
  SongSynthesizer,
  SongError,
  STYLES,
  STYLE_NAMES,
  SAMPLE_RATE,
  MIN_DURATION_S,
  MAX_DURATION_S,
  DEFAULT_DURATION_S,
  MAX_PROMPT_CHARS,
  encodeWav,
};
