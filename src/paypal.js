'use strict';

/**
 * PayPal — lecture SEULE du solde (WB1, seul compte de stockage).
 *
 * Ce module ne fait qu'UNE chose : lire le solde disponible du compte
 * PayPal de Steve (PayPal.me/thastevefame) via l'API PayPal Reporting
 * (GET /v1/reporting/balances, devise CAD), pour que l'app WB1 corrige
 * son solde réel affiché (auto-correction des soldes, spec
 * wb1-auto-correction-soldes-paypal-spec-2026-11-30.md).
 *
 * LECTURE SEULE, par construction :
 *
 *  - Aucun endpoint d'écriture n'existe dans ce module (ni paiement, ni
 *    retrait, ni Payouts). L'API Payouts (retraits automatiques) est
 *    pour PLUS TARD et exige une approbation PayPal : elle n'est pas
 *    implémentée ici, et ne doit pas l'être sans une décision séparée
 *    de Steve.
 *  - Le solde lu est un solde net (après frais PayPal) : la correction
 *    ne fait qu'aligner l'affichage sur la réalité du compte. Elle ne
 *    crée pas d'argent et ne déplace pas un centime.
 *
 * Authentification : OAuth 2.0 client credentials — POST /v1/oauth2/token
 * avec Client ID + Client Secret en HTTP Basic, jeton porteur ~8-9 h,
 * sans refresh token. Scope requis (côté app PayPal Developer) :
 * https://uri.paypal.com/services/reporting/balances/read. Les scopes
 * viennent de l'app Developer, pas de la requête.
 *
 * Secrets : Client ID + Client Secret viennent UNIQUEMENT de
 * l'environnement (PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET — secrets Fly
 * de l'app fame-gateway), jamais du code, jamais d'un fichier, jamais
 * d'un journal. Sans eux, le client répond « identifiants absents,
 * mode manuel » et ne casse rien : l'app reste en mode manuel (le
 * président déclare le solde, Rio l'enregistre).
 *
 * Fraîcheur : PayPal met jusqu'à 3 h à rafraîchir ses soldes dans
 * l'API. La réponse porte toujours `as_of_time` (PayPal) + `fetched_at`
 * (gateway) : un solde n'est jamais présenté comme instantané. Cache
 * serveur 15 min maximum (un cache plus long ne sert à rien vu le
 * délai PayPal, un cache plus court harcèle l'API).
 *
 * Hôtes : live https://api-m.paypal.com, sandbox
 * https://api-m.sandbox.paypal.com (PAYPAL_ENV=sandbox).
 *
 * Références vérifiées le 30 nov. 2026 : PayPal Developer, Transaction
 * Reporting API (GET /v1/reporting/balances, scope
 * reporting/balances/read) ; spécification OpenAPI `reporting`.
 */

const LIVE_BASE_URL = 'https://api-m.paypal.com';
const SANDBOX_BASE_URL = 'https://api-m.sandbox.paypal.com';

const TOKEN_PATH = '/v1/oauth2/token';
const BALANCES_PATH = '/v1/reporting/balances';

const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000;
// Le jeton est rafraîchi 60 s avant son expiration réelle.
const TOKEN_SAFETY_MS = 60 * 1000;

const USER_AGENT = 'fame-gateway/1.0 (+https://fame-gateway.fly.dev)';

// Devise du solde réel WB1 (décision de Steve, 30 nov. 2026 : $ CAN).
const CURRENCY = 'CAD';

class PayPalError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PayPalError';
    this.code = code;
  }
}

async function fetchWithTimeout(fetchImpl, url, options, timeoutMs) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = setTimeout(() => { if (controller) controller.abort(); }, timeoutMs);
  try {
    return await fetchImpl(url, {
      ...options,
      signal: controller ? controller.signal : undefined,
    });
  } finally {
    clearTimeout(timer);
  }
}

// Un montant PayPal est un objet { currency_code, value } où value est
// une chaîne décimale ("2.30"). Retourne null si inutilisable.
function moneyValue(money) {
  if (!money || typeof money !== 'object') return null;
  const value = Number(money.value);
  return Number.isFinite(value) ? value : null;
}

// Parse la réponse GET /v1/reporting/balances :
// { balances: [ { currency, total_balance, available_balance,
//   withheld_balance, primary, ... } ], as_of_time, last_refresh_time }.
// Retourne null si aucun solde CAD utilisable n'est présent (jamais un
// solde inventé, jamais une autre devise présentée comme du CAD).
function parseBalancesResponse(json) {
  if (!json || typeof json !== 'object' || !Array.isArray(json.balances)) return null;
  const entry = json.balances.find((b) => b && typeof b === 'object' && (
    b.currency === CURRENCY ||
    (b.total_balance && b.total_balance.currency_code === CURRENCY) ||
    (b.available_balance && b.available_balance.currency_code === CURRENCY)
  ));
  if (!entry) return null;
  const available = moneyValue(entry.available_balance);
  if (available === null) return null;
  const total = moneyValue(entry.total_balance);
  const withheld = moneyValue(entry.withheld_balance);
  return {
    available,
    total: total === null ? available : total,
    withheld: withheld === null ? 0 : withheld,
    currency: CURRENCY,
    as_of_time: typeof json.as_of_time === 'string' ? json.as_of_time : null,
    last_refresh_time: typeof json.last_refresh_time === 'string' ? json.last_refresh_time : null,
  };
}

function createPaypalClient(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const clientId = typeof options.clientId === 'string' ? options.clientId : '';
  const clientSecret = typeof options.clientSecret === 'string' ? options.clientSecret : '';
  const env = options.env === 'sandbox' ? 'sandbox' : 'live';
  const baseUrl = env === 'sandbox' ? SANDBOX_BASE_URL : LIVE_BASE_URL;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const cacheTtlMs = Number.isFinite(options.cacheTtlMs) && options.cacheTtlMs > 0
    ? options.cacheTtlMs : DEFAULT_CACHE_TTL_MS;
  const tokenSafetyMs = Number.isFinite(options.tokenSafetyMs) && options.tokenSafetyMs >= 0
    ? options.tokenSafetyMs : TOKEN_SAFETY_MS;

  let token = null; // { value, expiresAt }
  let tokenInFlight = null;
  let cached = null; // { at, data }
  let balanceInFlight = null;

  function configured() {
    return Boolean(clientId && clientSecret);
  }

  async function getToken() {
    const now = Date.now();
    if (token && now < token.expiresAt) return token.value;
    if (tokenInFlight) return tokenInFlight;
    tokenInFlight = (async () => {
      // Le secret ne sort jamais de ce processus : il part uniquement
      // dans l'en-tête Authorization de l'appel token, jamais dans une
      // URL, jamais dans un journal.
      const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
      let res;
      try {
        res = await fetchWithTimeout(fetchImpl, baseUrl + TOKEN_PATH, {
          method: 'POST',
          headers: {
            authorization: `Basic ${credentials}`,
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
            'user-agent': USER_AGENT,
          },
          body: 'grant_type=client_credentials',
        }, timeoutMs);
      } catch (err) {
        throw new PayPalError('UNAVAILABLE', 'PayPal token endpoint unreachable');
      }
      if (res.status === 401) {
        throw new PayPalError('AUTH_FAILED', 'PayPal rejected the client credentials (HTTP 401)');
      }
      if (!res.ok) {
        throw new PayPalError('UNAVAILABLE', `PayPal token endpoint returned HTTP ${res.status}`);
      }
      let json;
      try {
        json = await res.json();
      } catch {
        throw new PayPalError('INVALID_RESPONSE', 'PayPal token response is not JSON');
      }
      if (!json || typeof json.access_token !== 'string' || !json.access_token) {
        throw new PayPalError('INVALID_RESPONSE', 'PayPal token response has no access_token');
      }
      const expiresIn = Number(json.expires_in);
      const ttlMs = Number.isFinite(expiresIn) && expiresIn > 0
        ? expiresIn * 1000 : 8 * 3600 * 1000;
      token = { value: json.access_token, expiresAt: Date.now() + Math.max(0, ttlMs - tokenSafetyMs) };
      return token.value;
    })();
    try {
      return await tokenInFlight;
    } finally {
      tokenInFlight = null;
    }
  }

  async function fetchBalance(accessToken) {
    const url = `${baseUrl}${BALANCES_PATH}?currency_code=${CURRENCY}`;
    let res;
    try {
      res = await fetchWithTimeout(fetchImpl, url, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${accessToken}`,
          accept: 'application/json',
          'user-agent': USER_AGENT,
        },
      }, timeoutMs);
    } catch (err) {
      throw new PayPalError('UNAVAILABLE', 'PayPal balances endpoint unreachable');
    }
    if (res.status === 401) {
      throw new PayPalError('AUTH_FAILED', 'PayPal rejected the access token (HTTP 401)');
    }
    if (res.status === 403) {
      throw new PayPalError(
        'FORBIDDEN',
        'PayPal refused the balances read (HTTP 403) — the Developer app lacks the reporting scope'
      );
    }
    if (!res.ok) {
      throw new PayPalError('UNAVAILABLE', `PayPal balances endpoint returned HTTP ${res.status}`);
    }
    let json;
    try {
      json = await res.json();
    } catch {
      throw new PayPalError('INVALID_RESPONSE', 'PayPal balances response is not JSON');
    }
    const parsed = parseBalancesResponse(json);
    if (!parsed) {
      throw new PayPalError('INVALID_RESPONSE', 'PayPal balances response has no usable CAD balance');
    }
    return parsed;
  }

  async function getBalance() {
    if (!configured()) {
      throw new PayPalError(
        'CREDENTIALS_MISSING',
        'PayPal Developer credentials are not configured — manual mode'
      );
    }
    const now = Date.now();
    if (cached && now - cached.at < cacheTtlMs) return { ...cached.data, cached: true };
    if (balanceInFlight) return balanceInFlight;
    balanceInFlight = (async () => {
      const fetchedAt = new Date().toISOString();
      let accessToken = await getToken();
      let parsed;
      try {
        parsed = await fetchBalance(accessToken);
      } catch (err) {
        // Le jeton en cache a pu expirer avant l'heure : une seule
        // tentative avec un jeton frais, puis l'erreur remonte.
        if (err && err instanceof PayPalError && err.code === 'AUTH_FAILED') {
          token = null;
          accessToken = await getToken();
          parsed = await fetchBalance(accessToken);
        } else {
          throw err;
        }
      }
      const data = {
        balance_cad: parsed.available,
        available_cad: parsed.available,
        withheld_cad: parsed.withheld,
        currency: 'CAD',
        as_of_time: parsed.as_of_time,
        last_refresh_time: parsed.last_refresh_time,
        source: 'PayPal Reporting API',
        fetched_at: fetchedAt,
        mode: 'auto',
      };
      cached = { at: Date.now(), data };
      return { ...data, cached: false };
    })();
    try {
      return await balanceInFlight;
    } finally {
      balanceInFlight = null;
    }
  }

  // Jeton porteur réutilisable par les autres modules PayPal (boîte de
  // paiement, src/paypal-checkout.js) : une seule implémentation du
  // token OAuth 2.0 client credentials dans tout le gateway.
  async function getAccessToken() {
    if (!configured()) {
      throw new PayPalError(
        'CREDENTIALS_MISSING',
        'PayPal Developer credentials are not configured — manual mode'
      );
    }
    return getToken();
  }

  // Invalide le jeton en cache (après un 401 : une seule tentative avec
  // un jeton frais, comme dans getBalance()).
  function invalidateToken() {
    token = null;
  }

  return { configured, getBalance, getAccessToken, invalidateToken };
}

module.exports = {
  LIVE_BASE_URL,
  SANDBOX_BASE_URL,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_CACHE_TTL_MS,
  USER_AGENT,
  PayPalError,
  fetchWithTimeout,
  parseBalancesResponse,
  createPaypalClient,
};
