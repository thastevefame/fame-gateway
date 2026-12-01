'use strict';

/**
 * Boîte PayPal — encaissement des achats dans les 6 apps Fame Software
 * (spec paypal-box-6-apps-spec-2026-11-30.md §5).
 *
 * Endpoints servis : jeton navigateur SDK v6, création + capture de
 * commandes (achats uniques), création + statut + annulation
 * d'abonnements, réception du webhook PayPal (signature vérifiée).
 *
 * Règles non négociables (spec §5.7) :
 *
 *  - AUCUN Payout, AUCUN retrait automatique, AUCUN remboursement
 *    automatique, AUCUN vaulting : ce module n'encaisse qu'un achat
 *    approuvé par le client, rien d'autre.
 *  - Le montant ne vient JAMAIS du navigateur : il vient de la table
 *    serveur src/paypal-products.js (prix gelés). Un montant envoyé
 *    par le client est rejeté par la route (400 amount_not_accepted).
 *  - Devises non confirmées (Relay, MarketPulse, OMEGA AI, WB1) :
 *    refus de commande/abonnement (400 product_currency_unconfirmed)
 *    tant que Steve n'a pas confirmé la devise (point ouvert n° 1).
 *  - Abonnement = compte PayPal obligatoire (règle PayPal, spec
 *    §2.2) : le paiement invité n'existe pas pour les abonnements ;
 *    la boîte doit le dire AVANT le clic (côté app, §4.3).
 *  - Pay in 4 / Pay Monthly : achats uniques seulement, en pratique
 *    (PayPal décide si l'option apparaît — jamais promise).
 *  - Jamais de solde inventé, jamais de montant inventé, jamais de
 *    prix inventé : le seul montant qui sort d'ici est celui de la
 *    table, ou celui que PayPal renvoie.
 *
 * Patron suivi : src/paypal.js (zéro dépendance, fetch injectable,
 * OAuth 2.0 client credentials réutilisé — getAccessToken() du client
 * existant, une seule implémentation du token, une seule tentative
 * avec un jeton frais après 401). Le Secret PayPal ne quitte jamais
 * le serveur (il ne part que dans l'en-tête Basic de l'appel token).
 *
 * Secrets : PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET (secrets Fly),
 * PAYPAL_PLAN_<APP>_<PLAN> (un par abonnement, secrets Fly),
 * PAYPAL_WEBHOOK_ID (webhook PayPal, secret Fly). Aucune valeur dans
 * le code, jamais dans un journal.
 */

const {
  LIVE_BASE_URL,
  SANDBOX_BASE_URL,
  DEFAULT_TIMEOUT_MS,
  USER_AGENT,
  PayPalError,
  fetchWithTimeout,
} = require('./paypal');
const { APP_URLS, getProduct, formatAmount } = require('./paypal-products');

const GENERATE_TOKEN_PATH = '/v1/identity/generate-token';
const ORDERS_PATH = '/v2/checkout/orders';
const SUBSCRIPTIONS_PATH = '/v1/billing/subscriptions';
const VERIFY_WEBHOOK_PATH = '/v1/notifications/verify-webhook-signature';

const BRAND_NAME = 'Fame Software';
const DEFAULT_CANCEL_REASON = 'Cancelled from the app';
const MAX_CANCEL_REASON_CHARS = 127;

// Événements webhook traités (spec §5.6). Tout autre événement est
// accusé réception mais ignoré (handled: false) — jamais rejeté.
const WEBHOOK_EVENTS = {
  'CHECKOUT.ORDER.APPROVED': 'order_approved',
  'PAYMENT.CAPTURE.COMPLETED': 'capture_completed',
  'BILLING.SUBSCRIPTION.ACTIVATED': 'subscription_activated',
  'BILLING.SUBSCRIPTION.CANCELLED': 'subscription_cancelled',
  'BILLING.SUBSCRIPTION.PAYMENT.FAILED': 'subscription_payment_failed',
};

class CheckoutError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'CheckoutError';
    this.code = code;
    Object.assign(this, extra);
  }
}

function createPaypalCheckoutClient(options = {}) {
  const paypalClient = options.paypalClient || null;
  // Un client PayPal injecté sans getAccessToken() (ex. un stub de test
  // pour la lecture du solde) se comporte comme « identifiants
  // absents » : 503 mode manuel, jamais une erreur interne.
  const hasTokenFn = Boolean(paypalClient && typeof paypalClient.getAccessToken === 'function');
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const env = options.env === 'sandbox' ? 'sandbox' : 'live';
  const baseUrl = env === 'sandbox' ? SANDBOX_BASE_URL : LIVE_BASE_URL;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const planIds = options.planIds && typeof options.planIds === 'object' ? options.planIds : {};
  const webhookId = typeof options.webhookId === 'string' ? options.webhookId : '';

  function configured() {
    return Boolean(paypalClient && typeof paypalClient.configured === 'function'
      ? paypalClient.configured() : false);
  }

  async function getAccessToken() {
    if (!hasTokenFn) {
      throw new PayPalError(
        'CREDENTIALS_MISSING',
        'PayPal Developer credentials are not configured — manual mode'
      );
    }
    return paypalClient.getAccessToken();
  }

  function invalidateToken() {
    if (paypalClient && typeof paypalClient.invalidateToken === 'function') {
      paypalClient.invalidateToken();
    }
  }

  // Appel PayPal avec Bearer ; une seule nouvelle tentative avec un
  // jeton frais après 401 (le jeton en cache a pu expirer avant
  // l'heure). 403 remonte tel quel (FORBIDDEN) ; les autres statuts
  // sont laissés à l'appelant (404 / 422 / 204 selon l'endpoint).
  async function callApi(path, { method = 'GET', body } = {}) {
    const attempt = async (accessToken) => {
      try {
        return await fetchWithTimeout(fetchImpl, baseUrl + path, {
          method,
          headers: {
            authorization: `Bearer ${accessToken}`,
            accept: 'application/json',
            'content-type': 'application/json',
            'user-agent': USER_AGENT,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }, timeoutMs);
      } catch (err) {
        throw new PayPalError('UNAVAILABLE', `PayPal ${path} unreachable`);
      }
    };
    let token = await getAccessToken();
    let res = await attempt(token);
    if (res.status === 401) {
      invalidateToken();
      token = await getAccessToken();
      res = await attempt(token);
    }
    if (res.status === 401) {
      throw new PayPalError('AUTH_FAILED', 'PayPal rejected the access token (HTTP 401)');
    }
    if (res.status === 403) {
      throw new PayPalError('FORBIDDEN', `PayPal refused ${path} (HTTP 403)`);
    }
    return res;
  }

  async function readJson(res, what) {
    let json;
    try {
      json = await res.json();
    } catch {
      throw new PayPalError('INVALID_RESPONSE', `PayPal ${what} response is not JSON`);
    }
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      throw new PayPalError('INVALID_RESPONSE', `PayPal ${what} response is not a JSON object`);
    }
    return json;
  }

  function unexpected(res, what) {
    throw new PayPalError(
      'UNAVAILABLE',
      `PayPal ${what} endpoint returned HTTP ${res.status}`
    );
  }

  function findApproveUrl(json) {
    if (!json || !Array.isArray(json.links)) return null;
    const link = json.links.find((l) => l && l.rel === 'approve' && typeof l.href === 'string');
    return link ? link.href : null;
  }

  // Id de capture d'origine dans une réponse 422 ORDER_ALREADY_CAPTURED,
  // si PayPal le renvoie (chemins observés dans les réponses PayPal).
  function findOriginalCaptureId(json) {
    const fromUnits = json
      && Array.isArray(json.purchase_units)
      && json.purchase_units[0]
      && json.purchase_units[0].payments
      && Array.isArray(json.purchase_units[0].payments.captures)
      && json.purchase_units[0].payments.captures[0];
    if (fromUnits && typeof fromUnits.id === 'string') return fromUnits.id;
    if (Array.isArray(json.details)) {
      for (const d of json.details) {
        if (d && typeof d.value === 'string' && d.value) return d.value;
      }
    }
    return null;
  }

  function paypalIssues(json) {
    if (!json || !Array.isArray(json.details)) return [];
    return json.details.map((d) => (d && typeof d.issue === 'string' ? d.issue : null)).filter(Boolean);
  }

  async function getClientToken() {
    const res = await callApi(GENERATE_TOKEN_PATH, { method: 'POST' });
    if (!res.ok) unexpected(res, 'generate-token');
    const json = await readJson(res, 'generate-token');
    if (typeof json.client_token !== 'string' || !json.client_token) {
      throw new PayPalError('INVALID_RESPONSE', 'PayPal generate-token response has no client_token');
    }
    return {
      client_token: json.client_token,
      expires_in: Number.isFinite(json.expires_in) && json.expires_in > 0 ? json.expires_in : 900,
    };
  }

  async function createOrder({ app, product }) {
    const entry = getProduct(app, product);
    if (!entry) {
      throw new CheckoutError('INVALID_PRODUCT', `Unknown product ${app}:${product}`);
    }
    if (entry.type !== 'one_time') {
      throw new CheckoutError(
        'PRODUCT_IS_SUBSCRIPTION',
        `Product ${app}:${product} is a subscription, not a one-time purchase`
      );
    }
    if (!entry.currency) {
      throw new CheckoutError(
        'CURRENCY_UNCONFIRMED',
        `Currency for ${app} is not confirmed — the order cannot be created`
      );
    }
    if (!(entry.price > 0)) {
      throw new CheckoutError(
        'PRODUCT_NOT_PAYABLE',
        `Product ${app}:${product} has no payable amount`
      );
    }
    const res = await callApi(ORDERS_PATH, {
      method: 'POST',
      body: {
        intent: 'CAPTURE',
        purchase_units: [{
          amount: { currency_code: entry.currency, value: formatAmount(entry.price) },
          description: entry.name,
          custom_id: `${entry.app}:${entry.product}`,
        }],
      },
    });
    if (!res.ok) unexpected(res, 'orders');
    const json = await readJson(res, 'orders');
    if (typeof json.id !== 'string' || !json.id) {
      throw new PayPalError('INVALID_RESPONSE', 'PayPal orders response has no id');
    }
    return {
      order_id: json.id,
      status: typeof json.status === 'string' ? json.status : 'CREATED',
      amount: { currency_code: entry.currency, value: formatAmount(entry.price) },
      app: entry.app,
      product: entry.product,
      approve_url: findApproveUrl(json),
    };
  }

  async function captureOrder(orderId) {
    if (typeof orderId !== 'string' || !orderId.trim()) {
      throw new CheckoutError('INVALID_REQUEST', 'order id is required');
    }
    const res = await callApi(
      `${ORDERS_PATH}/${encodeURIComponent(orderId.trim())}/capture`,
      { method: 'POST' }
    );
    if (res.status === 404) {
      throw new CheckoutError('ORDER_NOT_FOUND', `PayPal order ${orderId} not found`);
    }
    if (res.status === 422) {
      const json = await readJson(res, 'capture');
      const issues = paypalIssues(json);
      if (issues.includes('ORDER_ALREADY_CAPTURED')) {
        throw new CheckoutError(
          'ALREADY_CAPTURED',
          `PayPal order ${orderId} was already captured`,
          { capture_id: findOriginalCaptureId(json) }
        );
      }
      throw new CheckoutError(
        'ORDER_NOT_APPROVED',
        `PayPal order ${orderId} is not approved by the buyer`
      );
    }
    if (!res.ok) unexpected(res, 'capture');
    const json = await readJson(res, 'capture');
    const capture = json
      && Array.isArray(json.purchase_units)
      && json.purchase_units[0]
      && json.purchase_units[0].payments
      && Array.isArray(json.purchase_units[0].payments.captures)
      && json.purchase_units[0].payments.captures[0];
    if (!capture || typeof capture.id !== 'string' || !capture.id) {
      throw new PayPalError('INVALID_RESPONSE', 'PayPal capture response has no capture');
    }
    const amount = capture.amount && typeof capture.amount === 'object' ? capture.amount : null;
    const payerEmail = json.payer && typeof json.payer.email_address === 'string'
      ? json.payer.email_address : null;
    return {
      order_id: typeof json.id === 'string' ? json.id : orderId,
      capture_id: capture.id,
      status: typeof capture.status === 'string' ? capture.status : 'COMPLETED',
      amount: amount && typeof amount.value === 'string'
        ? { currency_code: amount.currency_code || null, value: amount.value }
        : null,
      payer_email: payerEmail,
    };
  }

  async function createSubscription({ app, plan }) {
    const entry = getProduct(app, plan);
    if (!entry) {
      throw new CheckoutError('INVALID_PLAN', `Unknown plan ${app}:${plan}`);
    }
    if (entry.type !== 'subscription') {
      throw new CheckoutError(
        'PRODUCT_IS_ONE_TIME',
        `Product ${app}:${plan} is a one-time purchase, not a subscription`
      );
    }
    if (!entry.currency) {
      throw new CheckoutError(
        'CURRENCY_UNCONFIRMED',
        `Currency for ${app} is not confirmed — the subscription cannot be created`
      );
    }
    const planId = entry.plan_env_var && typeof planIds[entry.plan_env_var] === 'string'
      ? planIds[entry.plan_env_var] : '';
    if (!planId) {
      throw new CheckoutError(
        'PLAN_NOT_CONFIGURED',
        `PayPal billing plan is not configured for ${app}:${plan} (${entry.plan_env_var})`
      );
    }
    const appUrl = APP_URLS[entry.app] || '';
    const res = await callApi(SUBSCRIPTIONS_PATH, {
      method: 'POST',
      body: {
        plan_id: planId,
        application_context: {
          brand_name: BRAND_NAME,
          user_action: 'SUBSCRIBE_NOW',
          return_url: appUrl,
          cancel_url: appUrl,
        },
      },
    });
    if (!res.ok) unexpected(res, 'subscriptions');
    const json = await readJson(res, 'subscriptions');
    if (typeof json.id !== 'string' || !json.id) {
      throw new PayPalError('INVALID_RESPONSE', 'PayPal subscriptions response has no id');
    }
    return {
      subscription_id: json.id,
      status: typeof json.status === 'string' ? json.status : 'APPROVAL_PENDING',
      approve_url: findApproveUrl(json),
    };
  }

  async function getSubscription(subscriptionId) {
    if (typeof subscriptionId !== 'string' || !subscriptionId.trim()) {
      throw new CheckoutError('INVALID_REQUEST', 'subscription id is required');
    }
    const id = subscriptionId.trim();
    const res = await callApi(
      `${SUBSCRIPTIONS_PATH}/${encodeURIComponent(id)}`,
      { method: 'GET' }
    );
    if (res.status === 404) {
      throw new CheckoutError('SUBSCRIPTION_NOT_FOUND', `PayPal subscription ${id} not found`);
    }
    if (!res.ok) unexpected(res, 'subscriptions');
    const json = await readJson(res, 'subscriptions');
    if (typeof json.id !== 'string' || !json.id) {
      throw new PayPalError('INVALID_RESPONSE', 'PayPal subscription response has no id');
    }
    return {
      subscription_id: json.id,
      status: typeof json.status === 'string' ? json.status : null,
      next_billing_time: typeof json.next_billing_time === 'string' ? json.next_billing_time : null,
      plan_id: typeof json.plan_id === 'string' ? json.plan_id : null,
    };
  }

  async function cancelSubscription(subscriptionId, reason) {
    if (typeof subscriptionId !== 'string' || !subscriptionId.trim()) {
      throw new CheckoutError('INVALID_REQUEST', 'subscription id is required');
    }
    const id = subscriptionId.trim();
    const cleanReason = typeof reason === 'string' && reason.trim()
      ? reason.trim().slice(0, MAX_CANCEL_REASON_CHARS)
      : DEFAULT_CANCEL_REASON;
    const res = await callApi(
      `${SUBSCRIPTIONS_PATH}/${encodeURIComponent(id)}/cancel`,
      { method: 'POST', body: { reason: cleanReason } }
    );
    if (res.status === 404) {
      throw new CheckoutError('SUBSCRIPTION_NOT_FOUND', `PayPal subscription ${id} not found`);
    }
    if (res.status === 422) {
      throw new CheckoutError(
        'SUBSCRIPTION_NOT_ACTIVE',
        `PayPal subscription ${id} is not active (already cancelled or expired)`
      );
    }
    if (res.status !== 204 && !res.ok) unexpected(res, 'cancel subscription');
    return { subscription_id: id, status: 'CANCELLED' };
  }

  async function verifyWebhookSignature({ transmissionId, transmissionTime, certUrl, authAlgo, transmissionSig, webhookEvent }) {
    if (!webhookId) {
      throw new CheckoutError(
        'WEBHOOK_NOT_CONFIGURED',
        'PAYPAL_WEBHOOK_ID is not configured — the webhook is refused, never accepted blindly'
      );
    }
    if (
      typeof transmissionId !== 'string' || !transmissionId
      || typeof transmissionTime !== 'string' || !transmissionTime
      || typeof certUrl !== 'string' || !certUrl
      || typeof authAlgo !== 'string' || !authAlgo
      || typeof transmissionSig !== 'string' || !transmissionSig
      || !webhookEvent || typeof webhookEvent !== 'object'
    ) {
      throw new CheckoutError('INVALID_REQUEST', 'webhook verification fields are missing');
    }
    const res = await callApi(VERIFY_WEBHOOK_PATH, {
      method: 'POST',
      body: {
        auth_algo: authAlgo,
        cert_url: certUrl,
        transmission_id: transmissionId,
        transmission_sig: transmissionSig,
        transmission_time: transmissionTime,
        webhook_event: webhookEvent,
        webhook_id: webhookId,
      },
    });
    if (!res.ok) unexpected(res, 'verify-webhook-signature');
    const json = await readJson(res, 'verify-webhook-signature');
    if (json.verification_status !== 'SUCCESS') {
      throw new CheckoutError(
        'INVALID_WEBHOOK_SIGNATURE',
        'PayPal webhook signature verification failed'
      );
    }
    return true;
  }

  // Réconciliation minimale, sans base de données (spec §5.6) : le
  // gateway journalise et réconcilie ce qu'il peut en mémoire ; il ne
  // stocke pas les droits (entitlements). L'activation du plan reste
  // locale dans l'app + vérification manuelle.
  function handleWebhookEvent(event) {
    const type = event && typeof event.event_type === 'string' ? event.event_type : '';
    const action = WEBHOOK_EVENTS[type];
    if (!action) return { event_type: type || null, handled: false };
    return { event_type: type, handled: true, action };
  }

  return {
    configured,
    getClientToken,
    createOrder,
    captureOrder,
    createSubscription,
    getSubscription,
    cancelSubscription,
    verifyWebhookSignature,
    handleWebhookEvent,
  };
}

module.exports = {
  CheckoutError,
  WEBHOOK_EVENTS,
  MAX_CANCEL_REASON_CHARS,
  createPaypalCheckoutClient,
};
