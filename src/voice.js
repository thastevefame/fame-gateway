'use strict';

/**
 * OMEGA AI voice synthesis — Google Translate TTS (free, no key, no signup).
 *
 * Free-tier facts (verified live 29 nov. 2026): GET
 *   https://translate.google.com/translate_tts?ie=UTF-8&client=gtx
 *     &q=<text>&tl=<lang>&total=1&idx=0&textlen=<len>
 * returns an MP3 (64 kbps, 24 kHz, mono; ~19 KB for 27 chars, ~1 s).
 * Limits: ~200 characters per request, ONE voice per language (no pitch,
 * no rate, no voice choice on the provider side). Unofficial endpoint:
 * Google can rate-limit or block it at any time (429/403 -> RATE_LIMITED);
 * the app must never present it as a guaranteed service.
 *
 * The 6 simulated voices of the app (Aurora, Atlas, Léa, Nova, Orion,
 * Sofia) are mapped onto 4 languages — the mapping is a product choice,
 * documented here, not a provider feature: the free tier has exactly one
 * voice per language. Real voice cloning (a client's own voice, or a
 * distinct voice per name) needs the owner's explicit consent AND a paid
 * provider (ElevenLabs) — it is NOT what this endpoint does.
 *
 * Behaviour: 5-minute in-memory cache (max 20 entries), 15 s upstream
 * timeout, honest errors — never silence, never a placeholder file.
 * The text is never logged.
 */

const crypto = require('node:crypto');

const GTTS_BASE = 'https://translate.google.com/translate_tts';
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_TEXT_CHARS = 200;
const MAX_CACHE_ENTRIES = 20;
const CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * The app's simulated voice library. `lang` is the language the free
 * provider actually speaks in — one voice per language.
 */
const VOICES = [
  { id: 'lea', name: 'Léa', lang: 'fr' },
  { id: 'sofia', name: 'Sofia', lang: 'fr' },
  { id: 'aurora', name: 'Aurora', lang: 'en' },
  { id: 'atlas', name: 'Atlas', lang: 'en' },
  { id: 'nova', name: 'Nova', lang: 'es' },
  { id: 'orion', name: 'Orion', lang: 'de' },
];

const VOICE_IDS = new Set(VOICES.map((v) => v.id));

function voiceFor(id) {
  return VOICES.find((v) => v.id === id) || null;
}

function cacheKey(text, lang) {
  return crypto.createHash('sha256').update(text + '|' + lang).digest('hex');
}

class VoiceError extends Error {
  constructor(code, message, details = {}) {
    super(message || code);
    this.code = code;
    if (details.upstreamStatus !== undefined) this.upstreamStatus = details.upstreamStatus;
    if (details.retryAfter !== undefined) this.retryAfter = details.retryAfter;
  }
}

class VoiceSynthesizer {
  constructor({ fetchImpl, timeoutMs = DEFAULT_TIMEOUT_MS, now } = {}) {
    this.fetchFn = fetchImpl || globalThis.fetch;
    this.timeoutMs =
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
    this.now = now || Date.now;
    this.cache = new Map(); // key -> { expiresAt, buffer, contentType, voice, lang }
  }

  buildUrl(text, lang) {
    const params = new URLSearchParams({
      ie: 'UTF-8',
      client: 'gtx',
      q: text,
      tl: lang,
      total: '1',
      idx: '0',
      textlen: String(text.length),
    });
    return GTTS_BASE + '?' + params.toString();
  }

  /**
   * Synthesize one short text.
   * Returns { buffer, contentType, voice, lang, cached }.
   * Throws VoiceError: INVALID_TEXT (empty or > 200 chars), INVALID_VOICE,
   * TIMEOUT, RATE_LIMITED (429 or 403 upstream), UPSTREAM (non-2xx,
   * non-audio body, or empty body).
   */
  async synthesize({ text, voice } = {}) {
    const clean = typeof text === 'string' ? text.trim() : '';
    if (!clean || clean.length > MAX_TEXT_CHARS) {
      throw new VoiceError('INVALID_TEXT', 'text is required (1-200 chars)');
    }
    const v = voiceFor(typeof voice === 'string' ? voice.trim().toLowerCase() : '');
    if (!v) {
      throw new VoiceError('INVALID_VOICE', 'unknown voice (lea, sofia, aurora, atlas, nova, orion)');
    }
    const key = cacheKey(clean, v.lang);

    const hit = this.cache.get(key);
    if (hit && this.now() <= hit.expiresAt) {
      return {
        buffer: hit.buffer,
        contentType: hit.contentType,
        voice: v.id,
        lang: v.lang,
        cached: true,
      };
    }
    if (hit) this.cache.delete(key);

    const url = this.buildUrl(clean, v.lang);
    let timeoutId;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        reject(new VoiceError('TIMEOUT', 'voice synthesis timed out'));
      }, this.timeoutMs);
    });

    let res;
    try {
      res = await Promise.race([
        this.fetchFn(url, {
          method: 'GET',
          headers: {
            accept: 'audio/mpeg',
            'user-agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          },
          signal: AbortSignal.timeout(this.timeoutMs),
        }),
        timeoutPromise,
      ]);
    } catch (err) {
      clearTimeout(timeoutId);
      if (err && err.code === 'TIMEOUT') throw err;
      if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new VoiceError('TIMEOUT', 'voice synthesis timed out');
      }
      throw new VoiceError('UPSTREAM', 'voice provider unreachable');
    }
    clearTimeout(timeoutId);

    const status = typeof res.status === 'number' ? res.status : 0;
    if (status === 429 || status === 403) {
      // Google rate-limits the unofficial endpoint without warning —
      // same meaning as 429: back off and retry later.
      throw new VoiceError('RATE_LIMITED', `voice provider rate limited (${status})`, {
        retryAfter: 60,
      });
    }
    if (status < 200 || status >= 300) {
      throw new VoiceError('UPSTREAM', 'voice provider error', { upstreamStatus: status });
    }
    const contentType =
      res.headers && typeof res.headers.get === 'function'
        ? res.headers.get('content-type') || ''
        : '';
    if (contentType && !contentType.startsWith('audio/')) {
      throw new VoiceError('UPSTREAM', 'voice provider returned a non-audio response', {
        upstreamStatus: status,
      });
    }
    let bytes;
    try {
      if (typeof res.arrayBuffer === 'function') {
        bytes = Buffer.from(await res.arrayBuffer());
      } else if (typeof res.text === 'function') {
        bytes = Buffer.from(await res.text(), 'latin1');
      } else {
        bytes = Buffer.alloc(0);
      }
    } catch {
      throw new VoiceError('UPSTREAM', 'voice provider response unreadable', {
        upstreamStatus: status,
      });
    }
    if (!bytes || bytes.length === 0) {
      throw new VoiceError('UPSTREAM', 'voice provider returned an empty body', {
        upstreamStatus: status,
      });
    }

    const type = contentType.startsWith('audio/') ? contentType.split(';')[0].trim() : 'audio/mpeg';
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, { expiresAt: this.now() + CACHE_TTL_MS, buffer: bytes, contentType: type, voice: v.id, lang: v.lang });
    return { buffer: bytes, contentType: type, voice: v.id, lang: v.lang, cached: false };
  }
}

module.exports = {
  VoiceSynthesizer,
  VoiceError,
  VOICES,
  VOICE_IDS,
  GTTS_BASE,
  DEFAULT_TIMEOUT_MS,
  MAX_TEXT_CHARS,
  voiceFor,
};
