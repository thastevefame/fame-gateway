'use strict';

/**
 * fame-gateway HTTP handler (plain node:http, zero dependencies).
 *
 * Routes:
 *  GET  /api/health            — service health (paperOnly: true)
 *  GET  /api/quotes            — live quotes, 15 indices (Stooq/Yahoo, no key)
 *  GET  /api/wb1/paypal-balance — solde PayPal réel de WB1 (CAD, lecture
 *                               seule, API Reporting ; sans identifiants
 *                               PayPal -> 503 mode manuel, jamais un
 *                               solde inventé)
 *  POST /api/paypal/client-token — jeton navigateur SDK v6 (15 min)
 *  POST /api/paypal/orders      — créer une commande (achat unique, prix
 *                               serveur uniquement, jamais un montant du
 *                               navigateur)
 *  POST /api/paypal/orders/{id}/capture — capturer une commande approuvée
 *  POST /api/paypal/subscriptions — créer un abonnement (compte PayPal
 *                               requis, jamais d'invité)
 *  GET  /api/paypal/subscriptions/{id} — statut d'un abonnement
 *  POST /api/paypal/subscriptions/{id}/cancel — annuler un abonnement
 *  POST /api/webhooks/paypal    — webhook PayPal (signature vérifiée,
 *                               PAYPAL_WEBHOOK_ID ; sans lui -> 503)
 *  POST /api/session/role      — {email, assignedRole} -> {role, lifetimeFree, paywall}
 *  /api/alpaca/*               — proxy to the local Alpaca PAPER connector (paper only)
 *  /api/ndax/*                 — proxy to the NDAX connector (paper only;
 *                               live double lock stays in the connector)
 *  GET  /api/webhooks/meta     — Meta hub verification (hub.mode / verify_token / challenge)
 *  POST /api/webhooks/meta     — Meta signed webhook (X-Hub-Signature-256, HMAC SHA-256)
 *  POST /api/omega/ask        — OMEGA AI (Gemini cascade + cache + coalescing,
 *                               task 'research' or research:true = web search first)
 *  POST /api/omega/image/generate — OMEGA AI image generation (Pollinations
 *                               free tier, no key; returns a JPEG, honest errors)
 *  POST /api/omega/voice/synthesize — OMEGA AI voice (Google Translate
 *                               TTS, free, no key; returns an MP3)
 *  POST /api/omega/song/compose   — OMEGA AI instrumental demo (WAV,
 *                               deterministic, no vocals, no network)
 *  POST /api/omega/evaluate      — OMEGA AI product evaluation (Gemini
 *                               estimate, strict JSON, 8 products)
 *  POST /api/omega/credits/quote — price one creation (free tiers first)
 *  GET  /api/omega/credits/tiers — free tiers + frozen prices
 *  GET  /api/omega/capabilities  — honest status of every OMEGA AI feature
 *  GET  /api/support/status   — support autoresponder: mailbox connected?,
 *                               kill switch, counters, recent journal
 *  POST /api/support/check    — run one inbox check (OMEGA AI auto-replies)
 *  POST /api/support/kill     — {enabled: bool} kill switch on/off
 *  POST /api/invest/auto      — {enabled: bool, assets?: [...]} enable/disable
 *                               OMEGA AI auto investing (explicit only, OFF
 *                               by default, paper only)
 *  GET  /api/invest/auto/status — auto mode state, counters, decision journal
 *  POST /api/invest/auto/run  — one evaluation cycle (OMEGA signals -> paper
 *                               orders via the NDAX connector)
 *  POST /api/invest/auto/kill — {enabled: bool} global kill switch (blocks
 *                               every order, manual included, via the proxy)
 *  GET  /api/debug/errors      — last 50 errors (in-memory ring buffer, no secrets)
 *
 * CORS: toutes les routes /api/* renvoient Access-Control-Allow-Origin: *
 * (le gateway n'utilise ni cookies ; les boîtes PayPal du navigateur
 * envoient un en-tête Authorization Bearer, autorisé en CORS) et le
 * preflight OPTIONS est répondu 204 — les apps Figma (*.figma.site) et le
 * portail GitHub Pages appellent /api/omega/ask depuis le navigateur.
 *
 * Security: secrets only from env; nothing secret is logged (emails are masked,
 * tokens/signatures are never logged). Every failed request is recorded in the
 * error buffer with method/path/status/message only.
 */

const crypto = require('node:crypto');
const { ErrorBuffer } = require('./errors');
const { resolveRole, maskEmail } = require('./roles');
const { OmegaClient, OmegaError, APPS: OMEGA_APPS } = require('./omega');
const { SupportResponder, createNullGmailClient } = require('./support');
const { InvestAuto, InvestError } = require('./invest');
const { ImageGenerator, ImageGenError } = require('./imagegen');
const { VoiceSynthesizer, VoiceError } = require('./voice');
const { SongSynthesizer, SongError } = require('./songs');
const { ProductEvaluator, EvaluateError } = require('./evaluate');
const { quote: quoteCredits, tiers: creditTiers, PRICES: CREDIT_PRICES, CreditsError } = require('./credits');
const { getCapabilities } = require('./capabilities');
const { RelayRouter } = require('./relay');
const { createQuotesClient } = require('./quotes');
const { createPaypalClient, PayPalError } = require('./paypal');
const { createPaypalCheckoutClient, CheckoutError } = require('./paypal-checkout');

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

// --- CORS (every /api/* response) ---
// The gateway uses no cookies, so `*` is acceptable and the simplest.
// The PayPal boxes in the browser send an Authorization Bearer header,
// so it must be listed in Access-Control-Allow-Headers or the browser
// blocks the preflight (Failed to fetch) — seen live 2026-12-01 on the
// BU subscription flow. The gateway itself does not require the header
// (createSubscription validates the body only); it is accepted, not checked.
// Applied to all /api/* responses (including errors and proxied
// responses) so a browser client can always read the body.
const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'Content-Type, Authorization',
};

function setCorsHeaders(res) {
  for (const [name, value] of Object.entries(CORS_HEADERS)) {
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

/** decodeURIComponent qui ne lève jamais (segment d'URL invalide -> ''). */
function decodeURIComponentSafe(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return '';
  }
}

function createHandler({ config, fetchImpl, errors, omega, support, invest, imagegen, voice, songs, evaluator, relay, paypal, checkout } = {}) {
  const fetchFn = fetchImpl || globalThis.fetch;
  const quotesClient = createQuotesClient({ fetchImpl: fetchFn });
  // PayPal (WB1, seul compte de stockage) — lecture seule du solde,
  // secrets Fly uniquement (config.paypalClientId/Secret). Sans eux, le
  // client répond CREDENTIALS_MISSING et la route renvoie 503 mode
  // manuel : l'app WB1 reste en mode manuel, rien ne casse.
  const paypalClient =
    paypal ||
    createPaypalClient({
      clientId: config.paypalClientId || '',
      clientSecret: config.paypalClientSecret || '',
      env: config.paypalEnv || 'live',
      timeoutMs: config.paypalTimeoutMs || 10000,
      cacheTtlMs: config.paypalBalanceCacheMs || 15 * 60 * 1000,
      fetchImpl: fetchFn,
    });
  const errorBuffer = errors || new ErrorBuffer();
  const rateLimiter = createRateLimiter();
  const proxyCache = createProxyCache();
  // Boîte PayPal (6 apps) — encaissement : mêmes secrets Fly que la
  // lecture du solde (un seul jeu de secrets sert la lecture ET la
  // boîte). Sans eux, les routes renvoient 503 mode manuel : la boîte
  // passe en démo, rien ne casse.
  const paypalCheckout =
    checkout ||
    createPaypalCheckoutClient({
      paypalClient,
      fetchImpl: fetchFn,
      env: config.paypalEnv || 'live',
      timeoutMs: config.paypalTimeoutMs || 10000,
      planIds: config.paypalPlanIds || {},
      webhookId: config.paypalWebhookId || '',
    });
  // OMEGA AI client — built from config unless a pre-built client is
  // injected (tests). The Gemini key never leaves this process: it is
  // sent only in the x-goog-api-key header, never in a URL or a log.
  const omegaClient =
    omega ||
    new OmegaClient({
      quotesFn: () => quotesClient.getQuotes(),
      apiKey: config.geminiApiKey || '',
      timeoutMs: config.omegaTimeoutMs || 15000,
      fetchImpl: fetchFn,
    });
  // Support autoresponder — OMEGA AI auto-replies to
  // famesoftwaresupport@gmail.com (Steve's decision: automatic replies).
  // Default Gmail client is the NULL client (connected: false, never
  // sends); the real Gmail OAuth client is wired later, never here.
  const supportResponder =
    support || new SupportResponder({ gmail: createNullGmailClient(), omega: omegaClient });
  // Investissement automatique OMEGA AI — Mode Auto-Ultimate Best Gestion
  // (MarketPulse + Business Ultimum). OFF by default at every start;
  // enabled explicitly via POST /api/invest/auto. Paper only, always.
  // The kill switch also blocks manual orders through the NDAX proxy.
  const investAuto =
    invest ||
    new InvestAuto({
      omega: omegaClient,
      ndaxBaseUrl: config.ndaxBaseUrl || config.ndaxLocalUrl,
      fetchImpl: fetchFn,
    });
  // OMEGA AI image generation (Pollinations free tier, no key) — the
  // generator is built from config unless a pre-built one is injected
  // (tests). No API key exists for this provider.
  const imageGen =
    imagegen ||
    new ImageGenerator({
      fetchImpl: fetchFn,
      timeoutMs: config.imagegenTimeoutMs || 45000,
    });
  // OMEGA AI voice synthesis (Google Translate TTS, free, no key) —
  // built from config unless a pre-built one is injected (tests).
  const voiceSynth =
    voice ||
    new VoiceSynthesizer({
      fetchImpl: fetchFn,
      timeoutMs: config.voiceTimeoutMs || 15000,
    });
  // OMEGA AI songs — deterministic instrumental demo (WAV, no vocals),
  // pure computation, no network, no key.
  const songSynth = songs || new SongSynthesizer();
  // OMEGA AI product evaluations — Gemini estimates via the working
  // ask path (fixed prompt, strict JSON, 10-minute cache).
  const productEvaluator =
    evaluator || new ProductEvaluator({ omega: omegaClient });
  // OMEGA AI multi-engine relay — Gemini first, then Groq, then
  // OpenRouter when their keys are configured; Gemini-only otherwise
  // (zero behaviour change without keys).
  const relayRouter =
    relay ||
    new RelayRouter({
      omega: omegaClient,
      fetchImpl: fetchFn,
      groqApiKey: config.groqApiKey || '',
      openRouterApiKey: config.openRouterApiKey || '',
    });

  function fail(res, req, status, message, extraHeaders = {}, extraFields = {}) {
    errorBuffer.push({ method: req.method, path: req.url, status, message });
    sendJson(res, status, { error: message, ...extraFields }, extraHeaders);
  }

  async function handleBrokerProxy(req, res, url, broker) {
    // /api/<name>/<path> -> <baseUrl>/<path>?<query>  (paper only)
    // The gateway holds no broker credentials and forwards no auth
    // header: only content-type is copied, plus accept: application/json.
    // The connector enforces its own rules (paper default, live double
    // lock, guardrails) — the gateway never unlocks live and never
    // rewrites the request.
    const stripped = url.pathname.replace(new RegExp(`^/api/${broker.name}`), '') || '/';
    if (stripped === '/' && req.method === 'GET' && url.search === '') {
      // No sub-path: point the caller at the connector health endpoint.
      return fail(res, req, 404, broker.pathRequired);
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

    const target = broker.baseUrl + stripped + url.search;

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
    const timeoutMs = broker.timeoutMs || 10000;
    let timeoutId;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        const err = new Error(`${broker.name} fetch timed out`);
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
        return fail(res, req, 504, broker.timeout);
      }
      return fail(res, req, 502, broker.unreachable);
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
    // Input may be a string, or an object { text, product?, log?, version? }
    // (customer-service tasks). Anything else is rejected below.
    const input =
      typeof body.input === 'string' ||
      (body.input && typeof body.input === 'object' && !Array.isArray(body.input))
        ? body.input
        : '';
    // Optional research flag: true triggers a web search before the model
    // call (same as task === 'research'). Any non-boolean value = false.
    const research = body.research === true;
    const inputText = typeof input === 'string' ? input : input && input.text;
    if (
      !OMEGA_APPS.includes(app) ||
      !task.trim() ||
      typeof inputText !== 'string' ||
      !inputText.trim()
    ) {
      return fail(res, req, 400, 'invalid_omega_request');
    }
    try {
      const result = await omegaClient.ask({ app, task, input, research });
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
          case 'INVALID_APP':
          case 'INVALID_TASK':
          case 'INVALID_INPUT':
          case 'INVALID_PRODUCT':
            return fail(res, req, 400, 'invalid_omega_request');
          case 'UNAVAILABLE':
            return fail(res, req, 503, 'omega_unavailable');
          case 'TIMEOUT':
            return fail(res, req, 504, 'omega_timeout');
          case 'RATE_LIMITED':
            return fail(res, req, 502, 'omega_rate_limited');
          case 'OVERLOADED':
            return fail(res, req, 502, 'omega_overloaded');
          case 'NO_CONFIDENCE':
            return fail(res, req, 502, 'omega_invalid_response');
          case 'UPSTREAM':
            // Surface why Google refused (status + error.message) so
            // the caller can diagnose — e.g. 404 NOT_FOUND = model or
            // API version unknown, 403 = key invalid. The key is never
            // exposed.
            return fail(res, req, 502, 'omega_upstream_error', {}, {
              upstreamStatus:
                typeof err.upstreamStatus === 'number' ? err.upstreamStatus : null,
              upstreamMessage:
                typeof err.upstreamMessage === 'string' ? err.upstreamMessage : '',
            });
          default:
            return fail(res, req, 502, 'omega_upstream_error');
        }
      }
      throw err;
    }
  }

  async function handleImageGenerate(req, res) {
    const started = Date.now();
    const raw = await readRawBody(req);
    const body = safeJsonParse(raw);
    if (!body || typeof body !== 'object') {
      return fail(res, req, 400, 'invalid_json');
    }
    const prompt = typeof body.prompt === 'string' ? body.prompt : '';
    try {
      const result = await imageGen.generate({ prompt, width: body.width, height: body.height });
      // Log metadata only — never the prompt.
      console.log(
        JSON.stringify({
          level: 'info',
          event: 'image_generate',
          model: result.model,
          width: result.width,
          height: result.height,
          cached: result.cached,
          latencyMs: Date.now() - started,
        })
      );
      res.statusCode = 200;
      res.setHeader('content-type', result.contentType);
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('x-image-model', result.model);
      res.setHeader('x-image-cached', result.cached ? 'true' : 'false');
      res.setHeader('cache-control', 'no-store');
      return res.end(result.buffer);
    } catch (err) {
      if (err && err instanceof ImageGenError) {
        switch (err.code) {
          case 'INVALID_PROMPT':
            return fail(res, req, 400, 'invalid_image_request');
          case 'RATE_LIMITED':
            return fail(res, req, 429, 'image_rate_limited', {
              'retry-after': String(typeof err.retryAfter === 'number' ? err.retryAfter : 45),
            });
          case 'TIMEOUT':
            return fail(res, req, 504, 'image_timeout');
          default:
            return fail(res, req, 502, 'image_upstream_error');
        }
      }
      throw err;
    }
  }

  async function handleVoiceSynthesize(req, res) {
    const started = Date.now();
    const raw = await readRawBody(req);
    const body = safeJsonParse(raw);
    if (!body || typeof body !== 'object') {
      return fail(res, req, 400, 'invalid_json');
    }
    try {
      const result = await voiceSynth.synthesize({ text: body.text, voice: body.voice });
      // Log metadata only — never the text.
      console.log(
        JSON.stringify({
          level: 'info',
          event: 'voice_synthesize',
          voice: result.voice,
          lang: result.lang,
          cached: result.cached,
          latencyMs: Date.now() - started,
        })
      );
      res.statusCode = 200;
      res.setHeader('content-type', result.contentType);
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('x-voice', result.voice);
      res.setHeader('x-voice-cached', result.cached ? 'true' : 'false');
      res.setHeader('cache-control', 'no-store');
      return res.end(result.buffer);
    } catch (err) {
      if (err && err instanceof VoiceError) {
        switch (err.code) {
          case 'INVALID_TEXT':
          case 'INVALID_VOICE':
            return fail(res, req, 400, 'invalid_voice_request');
          case 'RATE_LIMITED':
            return fail(res, req, 429, 'voice_rate_limited', {
              'retry-after': String(typeof err.retryAfter === 'number' ? err.retryAfter : 60),
            });
          case 'TIMEOUT':
            return fail(res, req, 504, 'voice_timeout');
          default:
            return fail(res, req, 502, 'voice_upstream_error');
        }
      }
      throw err;
    }
  }

  async function handleSongCompose(req, res) {
    const started = Date.now();
    const raw = await readRawBody(req);
    const body = safeJsonParse(raw);
    if (!body || typeof body !== 'object') {
      return fail(res, req, 400, 'invalid_json');
    }
    try {
      const result = await songSynth.compose({
        prompt: body.prompt,
        durationSeconds: body.durationSeconds,
        style: body.style,
      });
      // Log metadata only — never the prompt.
      console.log(
        JSON.stringify({
          level: 'info',
          event: 'song_compose',
          style: result.style,
          durationSeconds: result.durationSeconds,
          cached: result.cached,
          latencyMs: Date.now() - started,
        })
      );
      res.statusCode = 200;
      res.setHeader('content-type', result.contentType);
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('x-song-style', result.style);
      res.setHeader('x-song-duration', String(result.durationSeconds));
      res.setHeader('x-song-cached', result.cached ? 'true' : 'false');
      res.setHeader('cache-control', 'no-store');
      return res.end(result.buffer);
    } catch (err) {
      if (err && err instanceof SongError) {
        return fail(res, req, 400, 'invalid_song_request');
      }
      throw err;
    }
  }

  async function handleEvaluate(req, res) {
    const raw = await readRawBody(req);
    const body = safeJsonParse(raw);
    if (!body || typeof body !== 'object') {
      return fail(res, req, 400, 'invalid_json');
    }
    try {
      const result = await productEvaluator.evaluate({ product: body.product, lang: body.lang });
      // Log metadata only — never the answer content.
      console.log(
        JSON.stringify({
          level: 'info',
          event: 'omega_evaluate',
          product: result.product,
          evaluated: result.evaluated,
          cached: result.cached,
        })
      );
      return sendJson(res, 200, result);
    } catch (err) {
      if (err && err instanceof EvaluateError) {
        switch (err.code) {
          case 'INVALID_PRODUCT':
            return fail(res, req, 400, 'invalid_evaluate_request');
          case 'TIMEOUT':
            return fail(res, req, 504, 'evaluate_timeout');
          case 'RATE_LIMITED':
            return fail(res, req, 429, 'evaluate_rate_limited', {
              'retry-after': String(typeof err.retryAfter === 'number' ? err.retryAfter : 60),
            });
          default:
            return fail(res, req, 502, 'evaluate_upstream_error');
        }
      }
      throw err;
    }
  }

  async function handleCreditsQuote(req, res) {
    const raw = await readRawBody(req);
    const body = safeJsonParse(raw);
    if (!body || typeof body !== 'object') {
      return fail(res, req, 400, 'invalid_json');
    }
    try {
      const result = quoteCredits({
        kind: body.kind,
        seconds: body.seconds,
        used: body.used,
        isCreator: body.isCreator === true,
        isBeta: body.isBeta === true,
      });
      return sendJson(res, 200, result);
    } catch (err) {
      if (err && err instanceof CreditsError) {
        return fail(res, req, 400, 'invalid_credits_request');
      }
      throw err;
    }
  }

  async function handleSupportCheck(req, res) {
    try {
      const result = await supportResponder.checkInbox();
      // Log metadata only — never message content, never a full address.
      console.log(
        JSON.stringify({
          level: 'info',
          event: 'support_check',
          checked: result.checked,
          replied: result.replied,
          skipped: result.skipped,
          flagged: result.flagged,
          killSwitch: result.killSwitch,
        })
      );
      return sendJson(res, 200, result);
    } catch {
      return fail(res, req, 500, 'support_check_failed');
    }
  }

  async function handleSupportKill(req, res) {
    const raw = await readRawBody(req);
    const body = safeJsonParse(raw);
    if (!body || typeof body !== 'object' || typeof body.enabled !== 'boolean') {
      return fail(res, req, 400, 'invalid_kill_request');
    }
    const killSwitch = supportResponder.setKillSwitch(body.enabled);
    return sendJson(res, 200, { killSwitch });
  }

  async function handleInvestAuto(req, res) {
    const raw = await readRawBody(req);
    const body = safeJsonParse(raw);
    if (!body || typeof body !== 'object' || typeof body.enabled !== 'boolean') {
      return fail(res, req, 400, 'invalid_invest_request');
    }
    try {
      const result = body.enabled
        ? await investAuto.enable(body.assets)
        : await investAuto.disable();
      return sendJson(res, 200, result);
    } catch (err) {
      if (err && err instanceof InvestError) {
        if (err.code === 'invalid_assets') {
          return fail(res, req, 400, 'invalid_invest_request');
        }
        if (err.code === 'ndax_unreachable') {
          return fail(res, req, 502, 'ndax_unreachable');
        }
      }
      throw err;
    }
  }

  async function handleInvestRun(req, res) {
    const raw = await readRawBody(req);
    const body = raw.length ? safeJsonParse(raw) : {};
    if (body === null || typeof body !== 'object') {
      return fail(res, req, 400, 'invalid_invest_request');
    }
    try {
      const result = await investAuto.run({
        prices: body.prices,
        executionMode: body.executionMode,
        live: body.live,
      });
      return sendJson(res, 200, result);
    } catch (err) {
      if (err && err instanceof InvestError) {
        if (err.code === 'live_not_unlocked') {
          return fail(res, req, 403, 'live_not_unlocked');
        }
        if (err.code === 'ndax_unreachable') {
          return fail(res, req, 502, 'ndax_unreachable');
        }
      }
      throw err;
    }
  }

  async function handleInvestKill(req, res) {
    const raw = await readRawBody(req);
    const body = safeJsonParse(raw);
    if (!body || typeof body !== 'object' || typeof body.enabled !== 'boolean') {
      return fail(res, req, 400, 'invalid_kill_request');
    }
    const killSwitch = investAuto.setKillSwitch(body.enabled);
    return sendJson(res, 200, { killSwitch });
  }

  async function handlePaypalBalance(req, res) {
    const started = Date.now();
    try {
      const result = await paypalClient.getBalance();
      // Journal : métadonnées seulement — jamais le montant, jamais un
      // identifiant de compte, jamais un secret.
      console.log(
        JSON.stringify({
          level: 'info',
          event: 'paypal_balance',
          mode: result.mode,
          cached: result.cached,
          latencyMs: Date.now() - started,
        })
      );
      return sendJson(res, 200, result);
    } catch (err) {
      if (err && err instanceof PayPalError) {
        if (err.code === 'CREDENTIALS_MISSING') {
          // Sans identifiants PayPal Developer : mode manuel, explicite.
          // L'app WB1 demande alors le solde au président au lieu de
          // lire PayPal — jamais un solde inventé, jamais un solde
          // périmé présenté comme frais.
          return fail(res, req, 503, 'paypal_credentials_missing', {}, {
            mode: 'manual',
            message:
              'Identifiants PayPal Developer absents — mode manuel : le solde réel est déclaré par le président.',
          });
        }
        if (err.code === 'AUTH_FAILED') {
          return fail(res, req, 502, 'paypal_auth_failed', {}, { mode: 'auto' });
        }
        if (err.code === 'FORBIDDEN') {
          return fail(res, req, 502, 'paypal_forbidden', {}, { mode: 'auto' });
        }
        return fail(res, req, 502, 'paypal_unavailable', {}, { mode: 'auto' });
      }
      throw err;
    }
  }

  // --- Boîte PayPal (6 apps) — erreurs -> HTTP (spec §5.1) ------------
  // Erreurs amont PayPal (communes au solde et à la boîte).
  function paypalErrorToHttp(err) {
    if (err.code === 'CREDENTIALS_MISSING') {
      return { status: 503, error: 'paypal_credentials_missing', extra: { mode: 'manual' } };
    }
    if (err.code === 'AUTH_FAILED') return { status: 502, error: 'paypal_auth_failed', extra: {} };
    if (err.code === 'FORBIDDEN') return { status: 502, error: 'paypal_forbidden', extra: {} };
    return { status: 502, error: 'paypal_unavailable', extra: {} };
  }

  // Erreurs métier de la boîte (CheckoutError.code -> [statut, error]).
  const CHECKOUT_HTTP = {
    INVALID_PRODUCT: [400, 'invalid_product'],
    PRODUCT_IS_SUBSCRIPTION: [400, 'product_is_subscription'],
    PRODUCT_IS_ONE_TIME: [400, 'product_is_one_time'],
    INVALID_PLAN: [400, 'invalid_plan'],
    CURRENCY_UNCONFIRMED: [400, 'product_currency_unconfirmed'],
    AMOUNT_NOT_ACCEPTED: [400, 'amount_not_accepted'],
    PRODUCT_NOT_PAYABLE: [400, 'product_not_payable'],
    PLAN_NOT_CONFIGURED: [400, 'plan_not_configured'],
    ORDER_NOT_FOUND: [404, 'paypal_order_not_found'],
    ORDER_NOT_APPROVED: [400, 'order_not_approved'],
    ALREADY_CAPTURED: [409, 'paypal_already_captured'],
    SUBSCRIPTION_NOT_FOUND: [404, 'paypal_subscription_not_found'],
    SUBSCRIPTION_NOT_ACTIVE: [409, 'paypal_subscription_not_active'],
    WEBHOOK_NOT_CONFIGURED: [503, 'webhook_not_configured'],
    INVALID_WEBHOOK_SIGNATURE: [400, 'invalid_webhook_signature'],
    INVALID_REQUEST: [400, 'invalid_checkout_request'],
  };

  function failPaypalCheckout(res, req, err) {
    if (err && err instanceof PayPalError) {
      const mapped = paypalErrorToHttp(err);
      return fail(res, req, mapped.status, mapped.error, {}, mapped.extra);
    }
    if (err && err instanceof CheckoutError) {
      const mapped = CHECKOUT_HTTP[err.code];
      if (mapped) {
        const extra = {};
        // Double capture : l'id de capture d'origine est renvoyé si
        // PayPal l'a fourni (spec §5.4).
        if (err.code === 'ALREADY_CAPTURED' && typeof err.capture_id === 'string' && err.capture_id) {
          extra.capture_id = err.capture_id;
        }
        return fail(res, req, mapped[0], mapped[1], {}, extra);
      }
    }
    throw err;
  }

  async function handlePaypalClientToken(req, res) {
    try {
      const result = await paypalCheckout.getClientToken();
      return sendJson(res, 200, result);
    } catch (err) {
      return failPaypalCheckout(res, req, err);
    }
  }

  // Le montant ne vient jamais du navigateur (spec §5.2) : tout champ
  // de montant dans le corps est rejeté (400 amount_not_accepted).
  function clientAmountPresent(body) {
    return body.amount !== undefined || body.price !== undefined || body.value !== undefined;
  }

  async function handlePaypalCreateOrder(req, res) {
    const raw = await readRawBody(req);
    const body = safeJsonParse(raw);
    if (!body || typeof body !== 'object') {
      return fail(res, req, 400, 'invalid_json');
    }
    if (clientAmountPresent(body)) {
      return fail(res, req, 400, 'amount_not_accepted');
    }
    try {
      const result = await paypalCheckout.createOrder({ app: body.app, product: body.product });
      return sendJson(res, 200, result);
    } catch (err) {
      return failPaypalCheckout(res, req, err);
    }
  }

  async function handlePaypalCaptureOrder(req, res, orderId) {
    try {
      const result = await paypalCheckout.captureOrder(orderId);
      return sendJson(res, 200, result);
    } catch (err) {
      return failPaypalCheckout(res, req, err);
    }
  }

  async function handlePaypalCreateSubscription(req, res) {
    const raw = await readRawBody(req);
    const body = safeJsonParse(raw);
    if (!body || typeof body !== 'object') {
      return fail(res, req, 400, 'invalid_json');
    }
    if (clientAmountPresent(body)) {
      return fail(res, req, 400, 'amount_not_accepted');
    }
    try {
      const result = await paypalCheckout.createSubscription({ app: body.app, plan: body.plan });
      return sendJson(res, 200, result);
    } catch (err) {
      return failPaypalCheckout(res, req, err);
    }
  }

  async function handlePaypalGetSubscription(req, res, subscriptionId) {
    try {
      const result = await paypalCheckout.getSubscription(subscriptionId);
      return sendJson(res, 200, result);
    } catch (err) {
      return failPaypalCheckout(res, req, err);
    }
  }

  async function handlePaypalCancelSubscription(req, res, subscriptionId) {
    const raw = await readRawBody(req);
    const body = raw.length ? safeJsonParse(raw) : {};
    if (body === null || typeof body !== 'object') {
      return fail(res, req, 400, 'invalid_json');
    }
    try {
      const result = await paypalCheckout.cancelSubscription(
        subscriptionId,
        typeof body.reason === 'string' ? body.reason : undefined
      );
      return sendJson(res, 200, result);
    } catch (err) {
      return failPaypalCheckout(res, req, err);
    }
  }

  async function handlePaypalWebhook(req, res) {
    const raw = await readRawBody(req);
    const event = safeJsonParse(raw);
    if (!event || typeof event !== 'object') {
      return fail(res, req, 400, 'invalid_json');
    }
    try {
      await paypalCheckout.verifyWebhookSignature({
        transmissionId: req.headers['paypal-transmission-id'],
        transmissionTime: req.headers['paypal-transmission-time'],
        certUrl: req.headers['paypal-cert-url'],
        authAlgo: req.headers['paypal-auth-algo'],
        transmissionSig: req.headers['paypal-transmission-sig'],
        webhookEvent: event,
      });
    } catch (err) {
      return failPaypalCheckout(res, req, err);
    }
    const handled = paypalCheckout.handleWebhookEvent(event);
    // Journal : métadonnées seulement — jamais le contenu de l'événement.
    console.log(
      JSON.stringify({
        level: 'info',
        event: 'paypal_webhook',
        event_type: handled.event_type,
        handled: handled.handled,
        action: handled.action || null,
      })
    );
    return sendJson(res, 200, { received: true });
  }

  async function handler(req, res) {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return fail(res, req, 400, 'invalid_url');
    }
    const path = url.pathname;

    // CORS — les apps Figma (*.figma.site) et le portail GitHub Pages
    // appellent /api/* depuis le navigateur. Le preflight OPTIONS est
    // répondu 204 avant le rate limit (il ne consomme pas le budget).
    if (path.startsWith('/api/')) {
      setCorsHeaders(res);
      if (req.method === 'OPTIONS') {
        res.statusCode = 204;
        return res.end();
      }
    }

    // Per-IP rate limit (120 req/min) — applies to every route.
    const limit = rateLimiter.check(clientIp(req));
    if (limit.limited) {
      return fail(res, req, 429, 'rate_limited', { 'retry-after': String(limit.retryAfter) });
    }

    try {
      if (req.method === 'GET' && path === '/api/quotes') {
        return sendJson(res, 200, await quotesClient.getQuotes());
      }
      if (req.method === 'GET' && path === '/api/wb1/paypal-balance') {
        return await handlePaypalBalance(req, res);
      }
      if (req.method === 'POST' && path === '/api/paypal/client-token') {
        return await handlePaypalClientToken(req, res);
      }
      if (req.method === 'POST' && path === '/api/paypal/orders') {
        return await handlePaypalCreateOrder(req, res);
      }
      if (req.method === 'POST' && path.startsWith('/api/paypal/orders/') && path.endsWith('/capture')) {
        const orderId = decodeURIComponentSafe(
          path.slice('/api/paypal/orders/'.length, -'/capture'.length)
        );
        if (!orderId) return fail(res, req, 400, 'invalid_checkout_request');
        return await handlePaypalCaptureOrder(req, res, orderId);
      }
      if (req.method === 'POST' && path === '/api/paypal/subscriptions') {
        return await handlePaypalCreateSubscription(req, res);
      }
      if (req.method === 'GET' && path.startsWith('/api/paypal/subscriptions/')) {
        const subscriptionId = decodeURIComponentSafe(
          path.slice('/api/paypal/subscriptions/'.length)
        );
        if (!subscriptionId) return fail(res, req, 400, 'invalid_checkout_request');
        return await handlePaypalGetSubscription(req, res, subscriptionId);
      }
      if (req.method === 'POST' && path.startsWith('/api/paypal/subscriptions/') && path.endsWith('/cancel')) {
        const subscriptionId = decodeURIComponentSafe(
          path.slice('/api/paypal/subscriptions/'.length, -'/cancel'.length)
        );
        if (!subscriptionId) return fail(res, req, 400, 'invalid_checkout_request');
        return await handlePaypalCancelSubscription(req, res, subscriptionId);
      }
      if (req.method === 'POST' && path === '/api/webhooks/paypal') {
        return await handlePaypalWebhook(req, res);
      }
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
        return await handleBrokerProxy(req, res, url, {
          name: 'alpaca',
          baseUrl: config.alpacaLocalUrl,
          timeoutMs: config.alpacaTimeoutMs || 10000,
          pathRequired: 'alpaca_path_required',
          timeout: 'alpaca_timeout',
          unreachable: 'alpaca_unreachable',
        });
      }
      if (path === '/api/ndax' || path.startsWith('/api/ndax/')) {
        // Kill switch global de l'investissement auto : bloque tout
        // ordre (manuel compris) — la lecture n'est jamais bloquée, et
        // désactiver l'auto reste toujours possible.
        if (
          investAuto.killSwitch &&
          (req.method === 'POST' || req.method === 'DELETE') &&
          path !== '/api/ndax/auto/disable'
        ) {
          return fail(res, req, 403, 'invest_kill_switch_on');
        }
        return await handleBrokerProxy(req, res, url, {
          name: 'ndax',
          // Production URL (NDAX_BASE_URL, ex. https://ndax-connector.fly.dev)
          // wins when set; otherwise the local connector (NDAX_LOCAL_URL).
          baseUrl: config.ndaxBaseUrl || config.ndaxLocalUrl,
          timeoutMs: config.ndaxTimeoutMs || 10000,
          pathRequired: 'ndax_path_required',
          timeout: 'ndax_timeout',
          unreachable: 'ndax_unreachable',
        });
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
      if (req.method === 'POST' && path === '/api/omega/image/generate') {
        return await handleImageGenerate(req, res);
      }
      if (req.method === 'POST' && path === '/api/omega/voice/synthesize') {
        return await handleVoiceSynthesize(req, res);
      }
      if (req.method === 'POST' && path === '/api/omega/song/compose') {
        return await handleSongCompose(req, res);
      }
      if (req.method === 'POST' && path === '/api/omega/evaluate') {
        return await handleEvaluate(req, res);
      }
      if (req.method === 'POST' && path === '/api/omega/credits/quote') {
        return await handleCreditsQuote(req, res);
      }
      if (req.method === 'GET' && path === '/api/omega/credits/tiers') {
        return sendJson(res, 200, { tiers: creditTiers(), prices: CREDIT_PRICES });
      }
      if (req.method === 'GET' && path === '/api/omega/capabilities') {
        return sendJson(res, 200, { capabilities: getCapabilities() });
      }
      if (req.method === 'GET' && path === '/api/support/status') {
        return sendJson(res, 200, supportResponder.status());
      }
      if (req.method === 'POST' && path === '/api/support/check') {
        return await handleSupportCheck(req, res);
      }
      if (req.method === 'POST' && path === '/api/support/kill') {
        return await handleSupportKill(req, res);
      }
      if (req.method === 'POST' && path === '/api/invest/auto') {
        return await handleInvestAuto(req, res);
      }
      if (req.method === 'GET' && path === '/api/invest/auto/status') {
        return sendJson(res, 200, investAuto.status());
      }
      if (req.method === 'POST' && path === '/api/invest/auto/run') {
        return await handleInvestRun(req, res);
      }
      if (req.method === 'POST' && path === '/api/invest/auto/kill') {
        return await handleInvestKill(req, res);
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
