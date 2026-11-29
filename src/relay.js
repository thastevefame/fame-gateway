'use strict';

/**
 * OMEGA AI multi-engine relay — the AIs take turns powering OMEGA AI.
 *
 * Decision by Steve (29 nov. 2026, 15h04): "entre les ai pour faire
 * fonctionner omega ai" — the engines relay each other behind ONE single
 * OMEGA AI. Order: Gemini (already wired, the default) → Groq → OpenRouter
 * → error. A provider is skipped when its key is not configured, so with
 * no keys this router behaves EXACTLY like today (Gemini only, zero
 * behaviour change). Nothing is ever displayed or named to the user:
 * the response only carries the model name, never the provider.
 *
 * Providers (free tiers, verified in research, nov. 2026):
 * - Groq — gpt-oss-120b, 30 req/min, 1 000 req/day, key from a free
 *   account (no card). OpenAI-compatible chat completions.
 * - OpenRouter — :free models, 20 req/min, 50 req/day (1 000/day after
 *   an optional one-time $10 credit — never send private data there).
 * Both need an API key in the environment (GROQ_API_KEY,
 * OPENROUTER_API_KEY). Keys are never logged, never returned.
 *
 * The router never invents an answer: when every configured provider
 * fails, it throws RelayError UNAVAILABLE and the app shows "OMEGA AI
 * momentanément indisponible".
 */

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODEL = 'llama-3.3-70b-versatile';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const OPENROUTER_MODEL = 'meta-llama/llama-3.3-70b-instruct:free';
const DEFAULT_TIMEOUT_MS = 15000;

class RelayError extends Error {
  constructor(code, message, details = {}) {
    super(message || code);
    this.code = code;
    if (details.provider !== undefined) this.provider = details.provider;
  }
}

function parseChatContent(body) {
  if (!body || typeof body !== 'object') return '';
  const choice = Array.isArray(body.choices) ? body.choices[0] : null;
  const msg = choice && choice.message ? choice.message : null;
  const content = msg && typeof msg.content === 'string' ? msg.content : '';
  return content.trim();
}

class RelayRouter {
  constructor({ omega, fetchImpl, groqApiKey = '', openRouterApiKey = '', timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    if (!omega || typeof omega.ask !== 'function') {
      throw new RelayError('NO_OMEGA', 'an omega client with ask() is required');
    }
    this.omega = omega;
    this.fetchFn = fetchImpl || globalThis.fetch;
    this.groqApiKey = typeof groqApiKey === 'string' ? groqApiKey.trim() : '';
    this.openRouterApiKey = typeof openRouterApiKey === 'string' ? openRouterApiKey.trim() : '';
    this.timeoutMs =
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  }

  /** Provider names configured right now, in relay order. */
  providers() {
    const list = ['gemini'];
    if (this.groqApiKey) list.push('groq');
    if (this.openRouterApiKey) list.push('openrouter');
    return list;
  }

  async callChatApi({ url, apiKey, model, input, provider }) {
    let timeoutId;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        const err = new Error('relay provider timed out');
        err.name = 'TimeoutError';
        reject(err);
      }, this.timeoutMs);
    });
    let res;
    try {
      res = await Promise.race([
        this.fetchFn(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
            authorization: 'Bearer ' + apiKey,
            ...(provider === 'openrouter'
              ? { 'http-referer': 'https://thastevefame.github.io/famesoftware/', 'x-title': 'OMEGA AI' }
              : {}),
          },
          body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: input }],
            temperature: 0.7,
            max_tokens: 1024,
          }),
          signal: AbortSignal.timeout(this.timeoutMs),
        }),
        timeoutPromise,
      ]);
    } catch (err) {
      clearTimeout(timeoutId);
      throw new RelayError('PROVIDER_FAILED', provider + ' unreachable', { provider });
    }
    clearTimeout(timeoutId);
    const status = typeof res.status === 'number' ? res.status : 0;
    if (status < 200 || status >= 300) {
      throw new RelayError('PROVIDER_FAILED', provider + ' error ' + status, { provider });
    }
    let body = null;
    try {
      body = await res.json();
    } catch {
      throw new RelayError('PROVIDER_FAILED', provider + ' unreadable response', { provider });
    }
    const answer = parseChatContent(body);
    if (!answer) {
      throw new RelayError('PROVIDER_FAILED', provider + ' empty response', { provider });
    }
    return { answer, model, provider };
  }

  /**
   * Ask OMEGA AI, relaying across the configured engines.
   * Returns { answer, model, provider, cached, latencyMs }.
   * Throws RelayError UNAVAILABLE when every provider fails.
   */
  async ask({ app, task, input, research = false } = {}) {
    const started = Date.now();
    const text = typeof input === 'string' ? input : input && input.text;
    if (typeof text !== 'string' || !text.trim()) {
      throw new RelayError('INVALID_INPUT', 'input is required');
    }
    let lastError = null;

    // 1) Gemini — the wired engine (OmegaClient, with its own cache,
    //    guardrails and cascade). Its errors are caught and relayed on.
    try {
      const res = await this.omega.ask({ app, task, input, research });
      return {
        answer: res.answer,
        model: typeof res.model === 'string' ? res.model : 'gemini',
        provider: 'gemini',
        cached: res.cached === true,
        latencyMs: Date.now() - started,
      };
    } catch (err) {
      lastError = err;
    }

    // 2) Groq — free tier, OpenAI-compatible.
    if (this.groqApiKey) {
      try {
        const res = await this.callChatApi({
          url: GROQ_URL,
          apiKey: this.groqApiKey,
          model: GROQ_MODEL,
          input: text,
          provider: 'groq',
        });
        return { ...res, cached: false, latencyMs: Date.now() - started };
      } catch (err) {
        lastError = err;
      }
    }

    // 3) OpenRouter — :free models.
    if (this.openRouterApiKey) {
      try {
        const res = await this.callChatApi({
          url: OPENROUTER_URL,
          apiKey: this.openRouterApiKey,
          model: OPENROUTER_MODEL,
          input: text,
          provider: 'openrouter',
        });
        return { ...res, cached: false, latencyMs: Date.now() - started };
      } catch (err) {
        lastError = err;
      }
    }

    throw new RelayError(
      'UNAVAILABLE',
      'all OMEGA AI engines failed' + (lastError ? ': ' + lastError.message : ''),
      { provider: lastError && lastError.provider ? lastError.provider : undefined }
    );
  }
}

module.exports = {
  RelayRouter,
  RelayError,
  GROQ_URL,
  GROQ_MODEL,
  OPENROUTER_URL,
  OPENROUTER_MODEL,
  DEFAULT_TIMEOUT_MS,
  parseChatContent,
};
