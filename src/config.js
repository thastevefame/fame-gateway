'use strict';

/**
 * Configuration — every secret comes from the environment, never from code.
 * No email address is ever hardcoded here: OWNER_EMAILS is an env list.
 */

function parseOwnerEmails(raw) {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

function loadConfig(env = process.env) {
  const port = Number.parseInt(env.PORT || '3000', 10);
  const alpacaLocalUrl = (env.ALPACA_LOCAL_URL || 'http://127.0.0.1:3001').replace(/\/+$/, '');
  // Upstream fetch timeout for the Alpaca proxy (ms). Must be a positive
  // integer; anything else falls back to the 10 000 ms default.
  const timeoutRaw = Number.parseInt(env.ALPACA_TIMEOUT_MS || '10000', 10);
  const alpacaTimeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 10000;
  // NDAX (crypto, CAD) — même règle que pour Alpaca : URL locale par
  // défaut (connecteur sur 127.0.0.1:3002), URL publique en production
  // (NDAX_BASE_URL, ex. https://ndax-connector.fly.dev) qui prime sur la
  // locale quand elle est définie. Le gateway ne détient AUCUNE clé NDAX :
  // les secrets vivent uniquement dans le connecteur (Fly secrets, saisis
  // par Steve) ; le gateway ne transmet donc jamais de secret et ne peut
  // pas déverrouiller le live — le double verrou du connecteur reste
  // l'autorité (papier par défaut, live refusé sinon).
  const ndaxLocalUrl = (env.NDAX_LOCAL_URL || 'http://127.0.0.1:3002').replace(/\/+$/, '');
  const ndaxBaseUrl = (env.NDAX_BASE_URL || '').replace(/\/+$/, '');
  const ndaxTimeoutRaw = Number.parseInt(env.NDAX_TIMEOUT_MS || '10000', 10);
  const ndaxTimeoutMs = Number.isFinite(ndaxTimeoutRaw) && ndaxTimeoutRaw > 0 ? ndaxTimeoutRaw : 10000;
  // OMEGA AI (Gemini) — key from env only, never hardcoded; timeout per
  // call, 15 000 ms default (same positive-integer fallback rule).
  // Raised from 8 000 ms on 28 nov. 2026 (optimisation pass): measured
  // long answers need > 8 s, short Lite answers take 0.8-1.5 s; worst
  // case 2 x 15 s = 30 s, inside Fly's 60 s proxy window.
  const omegaTimeoutRaw = Number.parseInt(env.OMEGA_TIMEOUT_MS || '15000', 10);
  const omegaTimeoutMs = Number.isFinite(omegaTimeoutRaw) && omegaTimeoutRaw > 0 ? omegaTimeoutRaw : 15000;
  // OMEGA AI image generation (Pollinations, no key) — upstream timeout
  // per call, 45 000 ms default (same positive-integer fallback rule;
  // inside Fly's 60 s proxy window).
  const imagegenTimeoutRaw = Number.parseInt(env.IMAGEGEN_TIMEOUT_MS || '45000', 10);
  const imagegenTimeoutMs = Number.isFinite(imagegenTimeoutRaw) && imagegenTimeoutRaw > 0 ? imagegenTimeoutRaw : 45000;
  // OMEGA AI voice synthesis (Google Translate TTS, no key) — upstream
  // timeout per call, 15 000 ms default (same positive-integer fallback).
  const voiceTimeoutRaw = Number.parseInt(env.VOICE_TIMEOUT_MS || '15000', 10);
  const voiceTimeoutMs = Number.isFinite(voiceTimeoutRaw) && voiceTimeoutRaw > 0 ? voiceTimeoutRaw : 15000;
  // OMEGA AI multi-engine relay — free-tier keys, env only, never
  // hardcoded. Empty = provider skipped (Gemini only, no change).
  const groqApiKey = env.GROQ_API_KEY || '';
  const openRouterApiKey = env.OPENROUTER_API_KEY || '';
  // PayPal (WB1, seul compte de stockage) — lecture SEULE du solde via
  // l'API Reporting (GET /v1/reporting/balances, CAD). Client ID +
  // Secret = secrets Fly (PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET),
  // jamais dans le code. Vides = mode manuel : le gateway répond
  // « identifiants absents, mode manuel » et l'app reste en mode manuel
  // (le président déclare le solde, Rio l'enregistre). PAYPAL_ENV :
  // 'live' (défaut) ou 'sandbox'. Aucun déplacement d'argent n'est
  // possible par ce module (pas de Payouts, pas de paiement).
  const paypalClientId = env.PAYPAL_CLIENT_ID || '';
  const paypalClientSecret = env.PAYPAL_CLIENT_SECRET || '';
  const paypalEnvRaw = String(env.PAYPAL_ENV || 'live').trim().toLowerCase();
  const paypalEnv = paypalEnvRaw === 'sandbox' ? 'sandbox' : 'live';
  const paypalTimeoutRaw = Number.parseInt(env.PAYPAL_TIMEOUT_MS || '10000', 10);
  const paypalTimeoutMs = Number.isFinite(paypalTimeoutRaw) && paypalTimeoutRaw > 0 ? paypalTimeoutRaw : 10000;
  const paypalCacheRaw = Number.parseInt(env.PAYPAL_BALANCE_CACHE_MS || String(15 * 60 * 1000), 10);
  const paypalBalanceCacheMs = Number.isFinite(paypalCacheRaw) && paypalCacheRaw > 0 ? paypalCacheRaw : 15 * 60 * 1000;
  // Boîte PayPal (6 apps) — spec paypal-box-6-apps-spec-2026-11-30.md
  // §6.3 : un identifiant de plan de facturation PayPal par abonnement
  // (PAYPAL_PLAN_<APP>_<PLAN>, secrets Fly, jamais dans le code) et
  // l'ID du webhook PayPal (PAYPAL_WEBHOOK_ID). Vides = abonnements /
  // webhook refusés proprement (400 plan_not_configured, 503
  // webhook_not_configured), jamais acceptés à l'aveugle.
  const paypalWebhookId = env.PAYPAL_WEBHOOK_ID || '';
  const paypalPlanIds = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith('PAYPAL_PLAN_') && typeof value === 'string' && value) {
      paypalPlanIds[key] = value;
    }
  }
  return {
    port: Number.isFinite(port) && port > 0 ? port : 3000,
    ownerEmails: parseOwnerEmails(env.OWNER_EMAILS),
    alpacaLocalUrl,
    alpacaTimeoutMs,
    ndaxLocalUrl,
    ndaxBaseUrl,
    ndaxTimeoutMs,
    geminiApiKey: env.GEMINI_API_KEY || '',
    omegaTimeoutMs,
    imagegenTimeoutMs,
    voiceTimeoutMs,
    groqApiKey,
    openRouterApiKey,
    paypalClientId,
    paypalClientSecret,
    paypalEnv,
    paypalTimeoutMs,
    paypalBalanceCacheMs,
    paypalWebhookId,
    paypalPlanIds,
    metaVerifyToken: env.META_VERIFY_TOKEN || '',
    metaAppSecret: env.META_APP_SECRET || '',
  };
}

module.exports = { loadConfig, parseOwnerEmails };
