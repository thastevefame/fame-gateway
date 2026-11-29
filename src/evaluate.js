'use strict';

/**
 * OMEGA AI product evaluations — Gemini estimates via the working ask path.
 *
 * The spec asked for a task `evaluate_product` on /api/omega/ask, but the
 * gateway accepts ANY non-empty task string and sends it to Gemini with
 * no task-specific instruction: calling it returns a free-form answer
 * (verified live 29 nov. 2026: a hallucinated "brief de décision" dated
 * April 2024, no value, no format). This module is the real feature: a
 * fixed prompt that asks for a strict JSON valuation, a fixed list of the
 * 8 products, a 10-minute cache, and an honest result — parsed numbers
 * when Gemini cooperates, the raw answer otherwise, always labelled
 * "estimation OMEGA AI, non vérifiée".
 *
 * The omega client is injected (same shape as OmegaClient.ask). No
 * numbers are ever invented here: when the model does not return a
 * parseable valuation, low/high are null and evaluated is false.
 */

const crypto = require('node:crypto');

const PRODUCTS = [
  { id: 'king-cognac-bear', name: 'King Cognac Bear', kind: 'artist' },
  { id: 'steve-fame', name: 'Steve Fame', kind: 'artist' },
  { id: 'fame-style', name: 'Fame Style', kind: 'artist' },
  { id: 'chikas', name: 'Chikas', kind: 'artist' },
  { id: 'el-padre', name: 'El-Padré de la Cornus', kind: 'artist' },
  { id: 'relay', name: 'Relay', kind: 'app' },
  { id: 'marketpulse', name: 'MarketPulse', kind: 'app' },
  { id: 'business-ultimum', name: 'Business Ultimum', kind: 'app' },
];

const PRODUCT_IDS = new Set(PRODUCTS.map((p) => p.id));
const MAX_CACHE_ENTRIES = 16;
const CACHE_TTL_MS = 10 * 60 * 1000;
const DISCLAIMER =
  'Estimation OMEGA AI — non vérifiée, jamais un chiffre garanti ni un prix de vente.';

function productFor(id) {
  return PRODUCTS.find((p) => p.id === id) || null;
}

function buildPrompt(product, lang) {
  const fr = lang === 'fr';
  return (
    (fr
      ? `Tu es OMEGA AI, évaluateur de produits pour Fame Software. Évalue le produit suivant : "${product.name}" (${product.kind === 'artist' ? 'artiste R3R Production' : 'application Fame Software'}). `
      : `You are OMEGA AI, a product evaluator for Fame Software. Evaluate the following product: "${product.name}" (${product.kind === 'artist' ? 'R3R Production artist' : 'Fame Software app'}). `) +
    (fr
      ? `Réponds UNIQUEMENT avec un objet JSON valide, sans texte autour : {"low": <nombre>, "high": <nombre>, "currency": "USD", "summary": "<une phrase>"}. low et high sont une fourchette de valeur estimée en dollars US. Si tu ne peux pas évaluer, réponds {"low": null, "high": null, "currency": "USD", "summary": "Valeur réelle non disponible"}.`
      : `Reply with ONLY a valid JSON object, no text around it: {"low": <number>, "high": <number>, "currency": "USD", "summary": "<one sentence>"}. low and high are an estimated value range in US dollars. If you cannot evaluate, reply {"low": null, "high": null, "currency": "USD", "summary": "Real value unavailable"}.`)
  );
}

/** Extract the first {...} JSON object from a free-form answer. */
function parseValuation(answer) {
  if (typeof answer !== 'string') return null;
  const start = answer.indexOf('{');
  const end = answer.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    const obj = JSON.parse(answer.slice(start, end + 1));
    if (!obj || typeof obj !== 'object') return null;
    const low = obj.low === null ? null : Number(obj.low);
    const high = obj.high === null ? null : Number(obj.high);
    if (low !== null && !Number.isFinite(low)) return null;
    if (high !== null && !Number.isFinite(high)) return null;
    return {
      low,
      high,
      currency: typeof obj.currency === 'string' ? obj.currency : 'USD',
      summary: typeof obj.summary === 'string' ? obj.summary.slice(0, 280) : '',
    };
  } catch {
    return null;
  }
}

function cacheKey(productId, lang) {
  return crypto.createHash('sha256').update(productId + '|' + lang).digest('hex');
}

class EvaluateError extends Error {
  constructor(code, message, details = {}) {
    super(message || code);
    this.code = code;
    if (details.upstreamStatus !== undefined) this.upstreamStatus = details.upstreamStatus;
    if (details.retryAfter !== undefined) this.retryAfter = details.retryAfter;
  }
}

class ProductEvaluator {
  constructor({ omega, now } = {}) {
    if (!omega || typeof omega.ask !== 'function') {
      throw new EvaluateError('NO_OMEGA', 'an omega client with ask() is required');
    }
    this.omega = omega;
    this.now = now || Date.now;
    this.cache = new Map(); // key -> { expiresAt, result }
  }

  /**
   * Evaluate one product.
   * Returns { product, name, kind, low, high, currency, summary, answer,
   * model, cached, evaluated, disclaimer }.
   * Throws EvaluateError: INVALID_PRODUCT, TIMEOUT, RATE_LIMITED, UPSTREAM.
   */
  async evaluate({ product, lang } = {}) {
    const p = productFor(typeof product === 'string' ? product.trim().toLowerCase() : '');
    if (!p) {
      throw new EvaluateError('INVALID_PRODUCT', 'unknown product');
    }
    const language = lang === 'en' ? 'en' : 'fr';
    const key = cacheKey(p.id, language);

    const hit = this.cache.get(key);
    if (hit && this.now() <= hit.expiresAt) {
      return { ...hit.result, cached: true };
    }
    if (hit) this.cache.delete(key);

    let res;
    try {
      res = await this.omega.ask({
        app: 'business_ultimum',
        task: 'evaluate_product',
        input: buildPrompt(p, language),
      });
    } catch (err) {
      const code = err && typeof err.code === 'string' ? err.code : '';
      if (code === 'TIMEOUT') throw new EvaluateError('TIMEOUT', 'evaluation timed out');
      if (code === 'RATE_LIMITED') {
        throw new EvaluateError('RATE_LIMITED', 'evaluation rate limited', { retryAfter: 60 });
      }
      throw new EvaluateError('UPSTREAM', 'evaluation provider error', {
        upstreamStatus: typeof err.upstreamStatus === 'number' ? err.upstreamStatus : undefined,
      });
    }

    const answer = typeof res.answer === 'string' ? res.answer : '';
    const parsed = parseValuation(answer);
    const result = {
      product: p.id,
      name: p.name,
      kind: p.kind,
      low: parsed ? parsed.low : null,
      high: parsed ? parsed.high : null,
      currency: parsed ? parsed.currency : 'USD',
      summary: parsed ? parsed.summary : '',
      answer,
      model: typeof res.model === 'string' ? res.model : 'unknown',
      cached: false,
      evaluated: parsed !== null && parsed.low !== null && parsed.high !== null,
      disclaimer: DISCLAIMER,
    };
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, { expiresAt: this.now() + CACHE_TTL_MS, result });
    return result;
  }
}

module.exports = {
  ProductEvaluator,
  EvaluateError,
  PRODUCTS,
  PRODUCT_IDS,
  productFor,
  buildPrompt,
  parseValuation,
  DISCLAIMER,
};
