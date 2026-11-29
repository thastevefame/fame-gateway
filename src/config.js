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
    metaVerifyToken: env.META_VERIFY_TOKEN || '',
    metaAppSecret: env.META_APP_SECRET || '',
  };
}

module.exports = { loadConfig, parseOwnerEmails };
