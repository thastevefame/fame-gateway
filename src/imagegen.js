'use strict';

/**
 * OMEGA AI image generation — Pollinations (free tier, no API key).
 *
 * Free-tier facts (verified live 29 nov. 2026): GET
 *   https://image.pollinations.ai/prompt/<prompt>?width=&height=&model=flux&nologo=true&seed=
 * returns a JPEG (512x512 tested, ~27 KB, ~6 s). Limits: 1 request / 45 s
 * per IP, images up to 768x768, best-effort (no SLA). The returned image
 * carries a small "pollinations.ai" watermark in the corner (seen live
 * 29 nov. 2026 — nologo=true does not remove it on the free tier). No
 * signup, no key, no card. Commercial use of the free tier is
 * unconfirmed — the app must not claim the images are watermark-free.
 *
 * Behaviour: deterministic seed derived from prompt+size (same prompt =
 * same image), 5-minute in-memory cache (max 20 entries, so a repeated
 * prompt never spends the 45 s upstream budget twice), 45 s upstream
 * timeout (inside Fly's 60 s proxy window), honest errors — never a
 * placeholder image. The prompt is never logged.
 */

const crypto = require('node:crypto');

const POLLINATIONS_BASE = 'https://image.pollinations.ai/prompt';
const POLLINATIONS_MODEL = 'flux';
const DEFAULT_TIMEOUT_MS = 45000;
const MAX_PROMPT_CHARS = 1000;
const MIN_SIZE = 256;
const MAX_SIZE = 768; // free-tier cap
const DEFAULT_SIZE = 768;
const MAX_CACHE_ENTRIES = 20;
const CACHE_TTL_MS = 5 * 60 * 1000;

/** Clamp a requested side to the free-tier range; non-integers fall back. */
function clampSize(value, fallback = DEFAULT_SIZE) {
    const n = Number(value);
    if (!Number.isFinite(n) || !Number.isInteger(n)) return fallback;
    if (n < MIN_SIZE) return MIN_SIZE;
    if (n > MAX_SIZE) return MAX_SIZE;
    return n;
}

/** Deterministic seed for one prompt+size, so the same prompt returns the same image. */
function seedFor(prompt, width, height) {
    const hash = crypto
      .createHash('sha256')
      .update(prompt + '|' + width + 'x' + height)
      .digest('hex');
    return Number.parseInt(hash.slice(0, 8), 16);
}

function cacheKey(prompt, width, height) {
    return crypto
      .createHash('sha256')
      .update(prompt + '|' + width + 'x' + height)
      .digest('hex');
}

class ImageGenError extends Error {
    constructor(code, message, details = {}) {
          super(message || code);
          this.code = code;
          if (details.upstreamStatus !== undefined) this.upstreamStatus = details.upstreamStatus;
          if (details.retryAfter !== undefined) this.retryAfter = details.retryAfter;
    }
}

class ImageGenerator {
    constructor({ fetchImpl, timeoutMs = DEFAULT_TIMEOUT_MS, now } = {}) {
          this.fetchFn = fetchImpl || globalThis.fetch;
          this.timeoutMs =
                  Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
          this.now = now || Date.now;
          this.cache = new Map(); // key -> { expiresAt, buffer, contentType, width, height }
    }

  buildUrl(prompt, width, height) {
        const seed = seedFor(prompt, width, height);
        const params = new URLSearchParams({
                width: String(width),
                height: String(height),
                model: POLLINATIONS_MODEL,
                nologo: 'true',
                seed: String(seed),
        });
        return POLLINATIONS_BASE + '/' + encodeURIComponent(prompt) + '?' + params.toString();
  }

  /**
     * Generate one image.
     * Returns { buffer, contentType, model, width, height, cached }.
     * Throws ImageGenError: INVALID_PROMPT, RATE_LIMITED (429 or 402 upstream),
     * TIMEOUT, UPSTREAM (non-2xx, non-image body, or empty body).
     */
  async generate({ prompt, width, height } = {}) {
        const text = typeof prompt === 'string' ? prompt.trim() : '';
        if (!text || text.length > MAX_PROMPT_CHARS) {
                throw new ImageGenError('INVALID_PROMPT', 'prompt is required (1-1000 chars)');
        }
        const w = clampSize(width);
        const h = clampSize(height);
        const key = cacheKey(text, w, h);

      const hit = this.cache.get(key);
        if (hit && this.now() <= hit.expiresAt) {
                return {
                          buffer: hit.buffer,
                          contentType: hit.contentType,
                          model: POLLINATIONS_MODEL,
                          width: w,
                          height: h,
                          cached: true,
                };
        }
        if (hit) this.cache.delete(key);

      const url = this.buildUrl(text, w, h);
        let timeoutId;
        const timeoutPromise = new Promise((_, reject) => {
                timeoutId = setTimeout(() => {
                          reject(new ImageGenError('TIMEOUT', 'image generation timed out'));
                }, this.timeoutMs);
        });

      let res;
        try {
                res = await Promise.race([
                          this.fetchFn(url, {
                                      method: 'GET',
                                      headers: { accept: 'image/*' },
                                      signal: AbortSignal.timeout(this.timeoutMs),
                          }),
                          timeoutPromise,
                        ]);
        } catch (err) {
                clearTimeout(timeoutId);
                if (err && err.code === 'TIMEOUT') throw err;
                if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
                          throw new ImageGenError('TIMEOUT', 'image generation timed out');
                }
                throw new ImageGenError('UPSTREAM', 'image provider unreachable');
        }
        clearTimeout(timeoutId);

      const status = typeof res.status === 'number' ? res.status : 0;
        if (status === 429 || status === 402) {
                // Pollinations answers 402 (not 429) when the free tier's
          // "1 image every 45 s per IP" limit is hit (body code FREE_LIMIT) —
          // same meaning as 429: back off and retry later.
          throw new ImageGenError('RATE_LIMITED', `image provider rate limited (${status})`, {
                    retryAfter: 45,
          });
        }
        if (status < 200 || status >= 300) {
                throw new ImageGenError('UPSTREAM', 'image provider error', { upstreamStatus: status });
        }
        const contentType =
                res.headers && typeof res.headers.get === 'function'
            ? res.headers.get('content-type') || ''
                  : '';
        if (contentType && !contentType.startsWith('image/')) {
                throw new ImageGenError('UPSTREAM', 'image provider returned a non-image response', {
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
                throw new ImageGenError('UPSTREAM', 'image provider response unreadable', {
                          upstreamStatus: status,
                });
        }
        if (!bytes || bytes.length === 0) {
                throw new ImageGenError('UPSTREAM', 'image provider returned an empty body', {
                          upstreamStatus: status,
                });
        }

      const type = contentType.startsWith('image/') ? contentType.split(';')[0].trim() : 'image/jpeg';
        if (this.cache.size >= MAX_CACHE_ENTRIES) {
                const oldest = this.cache.keys().next().value;
                if (oldest !== undefined) this.cache.delete(oldest);
        }
        this.cache.set(key, { expiresAt: this.now() + CACHE_TTL_MS, buffer: bytes, contentType: type, width: w, height: h });
        return { buffer: bytes, contentType: type, model: POLLINATIONS_MODEL, width: w, height: h, cached: false };
  }
}

module.exports = {
    ImageGenerator,
    ImageGenError,
    POLLINATIONS_BASE,
    POLLINATIONS_MODEL,
    DEFAULT_TIMEOUT_MS,
    MAX_PROMPT_CHARS,
    MIN_SIZE,
    MAX_SIZE,
    DEFAULT_SIZE,
    clampSize,
    seedFor,
};
