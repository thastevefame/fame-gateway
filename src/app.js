'use strict';

/**
 * fame-gateway HTTP handler (plain node:http, zero dependencies).
 *
 * Routes:
 *  GET  /api/health            — service health (paperOnly: true)
 *  POST /api/session/role      — {email, assignedRole} -> {role, lifetimeFree, paywall}
 *  /api/alpaca/*               — proxy to the local Alpaca PAPER connector (paper only)
 *  GET  /api/webhooks/meta     — Meta hub verification (hub.mode / verify_token / challenge)
 *  POST /api/webhooks/meta     — Meta signed webhook (X-Hub-Signature-256, HMAC SHA-256)
 *  POST /api/omega/ask        — OMEGA AI (Gemini cascade + cache + coalescing)
 *  GET  /api/debug/errors      — last 50 errors (in-memory ring buffer, no secrets)
 *
 * Security: secrets only from env; nothing secret is logged (emails are masked,
 * tokens/signatures are never logged). Every failed request is recorded in the
 * error buffer with method/path/status/message only.
 */

const crypto = require('node:crypto');
const { ErrorBuffer } = require('./errors');
const { resolveRole, maskEmail } = require('./roles');
const { OmegaClient, OmegaError, APPS: OMEGA_APPS } = require('./omega');

const MAX_BODY_BYTES = 1024 * 1024; // 1 MB

// --- Security headers (every JSON response) ---
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};

function setSecurityHeaders(res) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(name, value);
  }
}

// --- Per-IP rate limit: 120 requests / 60 s (fixed window) ---
const RATE_LIMIT_MAX = 120;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;

function createRateLimiter() {
  const buckets = new Map(); // ip -> { count, windowStart }
  return {
    /** Returns { limited: boolean, retryAfter: number } for this IP. */
    check(ip) {
      const now = Date.now();
      let bucket = buckets.get(ip);
      if (!bucket || now - bucket.windowStart >= RATE_LIMIT_WINDOW_MS) {
        bucket = { count: 0, windowStart: now };
        buckets.set(ip, bucket);
      }
      bucket.count += 1;
      if (bucket.count > RATE_LIMIT_MAX) {
        const retryAfter = Math.max(
          1,
          Math.ceil((bucket.windowStart + RATE_LIMIT_WINDOW_MS - now) / 1000)
        );
        return { limited: true, retryAfter };
      }
      return { limited: false, retryAfter: 0 };
    },
  };
}

function clientIp(req) {
  if (req.socket && req.socket.remoteAddress) return String(req.socket.remoteAddress);
  const forwarded = req.headers && req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded) return forwarded.split(',')[0].trim();
  return 'unknown';
}

// --- Alpaca proxy GET cache: 5 s TTL, in-memory, GET only, 2xx only ---
const PROXY_CACHE_TTL_MS = 5 * 1000;

function createProxyCache() {
  const entries = new Map(); // key -> { expiresAt, status, contentType, text }
  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return null;
      if (Date.now() > entry.expiresAt) {
        entries.delete(key);
        return null;
      }
      return entry;
    },
    set(key, value) {
      entries.set(key, { ...value, expiresAt: Date.now() + PROXY_CACHE_TTL_MS });
    },
  };
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  setSecurityHeaders(res);
  for (const [name, value] of Object.entries(extraHeaders)) {
    res.setHeader(name, value);
  }
  res.end(body);
}

async function readRawBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY_BYTES) {
      const err = new Error('body too large');
      err.code = 'BODY_TOO_LARGE';
      throw err;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function safeJsonParse(buf) {
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return null;
  }
}

/** Constant-time comparison that tolerates different lengths (returns false). */
function signaturesMatch(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function createHandler({ config, fetchImpl, errors, omega } = {}) {
  const fetchFn = fetchImpl || globalThis.fetch;
  const errorBuffer = errors || new ErrorBuffer();
  const rateLimiter = createRateLimiter();
  const proxyCache = createProxyCache();
  // OMEGA AI client — built from config unless a pre-built client is
  // injected (tests). The Gemini key never leaves this process: it is
  // sent only in the x-goog-api-key header, never in a URL or a log.
  const omegaClient =
    omega ||
    new OmegaClient({
      apiKey: config.geminiApiKey || '',
      timeoutMs: config.omegaTimeoutMs || 8000,
      fetchImpl: fetchFn,
    });

  function fail(res, req, status, message, extraHeaders = {}) {
    errorBuffer.push({ method: req.method, path: req.url, status, message });
    sendJson(res, status, { error: message }, extraHeaders);
  }

  async function handleAlpacaProxy(req, res, url) {
    // /api/alpaca/<path> -> <ALPACA_LOCAL_URL>/<path>?<query>  (paper only)
    const stripped = url.pathname.replace(/^\/api\/alpaca/, '') || '/';
    if (stripped === '/' && req.method === 'GET' && url.search === '') {
      // No sub-path: point the caller at the connector health endpoint.
      return fail(res, req, 404, 'alpaca_path_required');
    }

    // GET cache (5 s TTL): method + path + query is the key. Errors
    // upstream are never cached; only 2xx responses are stored.
    const cacheKey = req.method === 'GET' ? `GET ${url.pathname}${url.search}` : null;
    if (cacheKey) {
      const hit = proxyCache.get(cacheKey);
      if (hit) {
        res.statusCode = hit.status;
        res.setHeader('content-type', hit.contentType);
        if (hit.contentType.includes('application/json')) setSecurityHeaders(res);
        return res.end(hit.text);
      }
    }

    const target = config.alpacaLocalUrl + stripped + url.search;

    let body;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      body = await readRawBody(req);
    }

    const headers = {};
    const contentType = req.headers['content-type'];
    if (contentType) headers['content-type'] = contentType;
    headers.accept = 'application/json';

    // Upstream timeout: AbortSignal.timeout aborts the real fetch, and
    // the Promise.race covers fetch implementations that ignore the
    // signal (e.g. a mock that never resolves). Both paths -> 504.
    const timeoutMs = config.alpacaTimeoutMs || 10000;
    let timeoutId;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        const err = new Error('alpaca fetch timed out');
        err.name = 'TimeoutError';
        reject(err);
      }, timeoutMs);
    });

    let upstream;
    try {
      upstream = await Promise.race([
        fetchFn(target, {
          method: req.method,
          headers,
          body,
          signal: AbortSignal.timeout(timeoutMs),
        }),
        timeoutPromise,
      ]);
    } catch (err) {
      clearTimeout(timeoutId);
      if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        return fail(res, req, 504, 'alpaca_timeout');
      }
      return fail(res, req, 502, 'alpaca_unreachable');
    }
    clearTimeout(timeoutId);

    const text = await upstream.text();
    const upstreamType = upstream.headers && upstream.headers.get
      ? upstream.headers.get('content-type') || ''
      : '';
    const isJson = upstreamType.includes('application/json');
    const outType = isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8';
    if (cacheKey && upstream.status >= 200 && upstream.status < 300) {
      proxyCache.set(cacheKey, { status: upstream.status, contentType: outType, text });
    }
    res.statusCode = upstream.status;
    res.setHeader('content-type', outType);
    if (isJson) setSecurityHeaders(res);
    res.end(text);
  }

  function handleMetaGet(req, res, url) {
    const mode = url.searchParams.get('hub.mode');
    const token = url.searchParams.get('hub.verify_token');
    const challenge = url.searchParams.get('hub.challenge');
    if (
      mode === 'subscribe' &&
      config.metaVerifyToken &&
      token === config.metaVerifyToken &&
      challenge
    ) {
      res.statusCode = 200;
      res.setHeader('content-type', 'text/plain; charset=utf-8');
      res.end(challenge);
      return;
    }
    return fail(res, req, 403, 'meta_verify_failed');
  }

  async function handleMetaPost(req, res) {
    if (!config.metaAppSecret) {
      return fail(res, req, 500, 'webhook_not_configured');
    }
    const raw = await readRawBody(req);
    const signature = req.headers['x-hub-signature-256'] || '';
    const expected =
      'sha256=' + crypto.createHmac('sha256', config.metaAppSecret).update(raw).digest('hex');
    if (!signature || !signaturesMatch(expected, signature)) {
      return fail(res, req, 401, 'meta_signature_invalid');
    }
    const payload = safeJsonParse(raw) || {};
    // Log event metadata only — never the message content, never tokens.
    const firstEntry = Array.isArray(payload.entry) ? payload.entry[0] : null;
    console.log(
      JSON.stringify({
        level: 'info',
        event: 'meta_webhook',
        object: String(payload.object || '').slice(0, 64),
        pageId: firstEntry && firstEntry.id ? String(firstEntry.id).slice(0, 64) : null,
        timestamp: new Date().toISOString(),
      })
    );
    sendJson(res, 200, { received: true });
  }

  async function handleRole(req, res) {
    const raw = await readRawBody(req);
    const body = safeJsonParse(raw);
    if (!body || typeof body !== 'object') {
      return fail(res, req, 400, 'invalid_json');
    }
    const email = typeof body.email === 'string' ? body.email : '';
    const assignedRole = typeof body.assignedRole === 'string' ? body.assignedRole : '';
    const result = resolveRole(email, assignedRole, config.ownerEmails);
    console.log(
      JSON.stringify({
        level: 'info',
        event: 'role_resolved',
        email: maskEmail(email),
        role: result.role,
        lifetimeFree: result.lifetimeFree,
      })
    );
    sendJson(res, 200, result);
  }

  async function handleOmega(req, res) {
    const raw = await readRawBody(req);
    const body = safeJsonParse(raw);
    if (!body || typeof body !== 'object') {
      return fail(res, req, 400, 'invalid_json');
    }
    const app = typeof body.app === 'string' ? body.app : '';
    const task = typeof body.task === 'string' ? body.task : '';
    const input = typeof body.input === 'string' ? body.input : '';
    if (!OMEGA_APPS.includes(app) || !task.trim() || !input.trim()) {
      return fail(res, req, 400, 'invalid_omega_request');
    }
    try {
      const result = await omegaClient.ask({ app, task, input });
      // Log metadata only — never the input, the answer, or the key.
      console.log(
        JSON.stringify({
          level: 'info',
          event: 'omega_ask',
          app,
          model: result.model,
          cached: result.cached,
          latencyMs: result.latencyMs,
        })
      );
      return sendJson(res, 200, result);
    } catch (err) {
      if (err && err instanceof OmegaError) {
        switch (err.code) {
          case 'UNAVAILABLE':
            return fail(res, req, 503, 'omega_unavailable');
          case 'TIMEOUT':
            return fail(res, req, 504, 'omega_timeout');
          case 'RATE_LIMITED':
            return fail(res, req, 502, 'omega_rate_limited');
          case 'NO_CONFIDENCE':
            return fail(res, req, 502, 'omega_invalid_response');
          default:
            return fail(res, req, 502, 'omega_upstream_error');
        }
      }
      throw err;
    }
  }

  async function handler(req, res) {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return fail(res, req, 400, 'invalid_url');
    }
    const path = url.pathname;

    // Per-IP rate limit (120 req/min) — applies to every route.
    const limit = rateLimiter.check(clientIp(req));
    if (limit.limited) {
      return fail(res, req, 429, 'rate_limited', { 'retry-after': String(limit.retryAfter) });
    }

    try {
      if (req.method === 'GET' && path === '/api/health') {
        return sendJson(res, 200, {
          status: 'ok',
          service: 'fame-gateway',
          paperOnly: true,
          uptimeSeconds: Math.floor(process.uptime()),
          timestamp: new Date().toISOString(),
        });
      }
      if (req.method === 'POST' && path === '/api/session/role') {
        return await handleRole(req, res);
      }
      if (path === '/api/alpaca' || path.startsWith('/api/alpaca/')) {
        return await handleAlpacaProxy(req, res, url);
      }
      if (req.method === 'GET' && path === '/api/webhooks/meta') {
        return handleMetaGet(req, res, url);
      }
      if (req.method === 'POST' && path === '/api/webhooks/meta') {
        return await handleMetaPost(req, res);
      }
      if (req.method === 'POST' && path === '/api/omega/ask') {
        return await handleOmega(req, res);
      }
      if (req.method === 'GET' && path === '/api/debug/errors') {
        return sendJson(res, 200, { errors: errorBuffer.list() });
      }
      return fail(res, req, 404, 'not_found');
    } catch (err) {
      if (err && err.code === 'BODY_TOO_LARGE') {
        return fail(res, req, 413, 'body_too_large');
      }
      return fail(res, req, 500, 'internal_error');
    }
  }

  handler.errorBuffer = errorBuffer;
  return handler;
}

module.exports = { createHandler, signaturesMatch };
