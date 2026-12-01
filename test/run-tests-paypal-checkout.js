'use strict';

/**
 * Tests for src/paypal-products.js (table des prix gelés), src/paypal-checkout.js
 * (boîte PayPal — jeton SDK, commandes, abonnements, webhook) and the
 * /api/paypal/* + /api/webhooks/paypal routes in src/app.js.
 *
 * Spec : paypal-box-6-apps-spec-2026-11-30.md §5.
 *
 * No network: every PayPal call goes through a mock fetchImpl. The only
 * live check is the local server smoke test with fake credentials
 * (fake credentials -> 502 paypal_auth_failed against the real PayPal
 * token endpoint — see the connector doc, done by hand, not in this file).
 *
 * Run: node test/run-tests-paypal-checkout.js
 */

const assert = require('node:assert/strict');
const { loadConfig } = require('../src/config');
const { createHandler } = require('../src/app');
const { PayPalError, createPaypalClient } = require('../src/paypal');
const {
  APP_URLS,
  PRODUCTS,
  getProduct,
  listProducts,
  formatAmount,
} = require('../src/paypal-products');
const {
  CheckoutError,
  WEBHOOK_EVENTS,
  createPaypalCheckoutClient,
} = require('../src/paypal-checkout');

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1;
      console.log('  PASS  ' + name);
    })
    .catch((err) => {
      failed += 1;
      failures.push(name + ': ' + err.message);
      console.log('  FAIL  ' + name + ' — ' + err.message);
    });
}

// --- Mock fetch -----------------------------------------------------------

function mockFetch(routes) {
  const calls = [];
  const fn = async (url, options = {}) => {
    calls.push({ url, options });
    for (const route of routes) {
      if (route.match(url, options)) {
        const status = route.status;
        return {
          ok: status >= 200 && status < 300,
          status,
          json: async () => route.json,
          text: async () => JSON.stringify(route.json),
        };
      }
    }
    throw new Error('unexpected fetch: ' + url);
  };
  fn.calls = calls;
  return fn;
}

function tokenRoute(tokenValue) {
  return {
    match: (url, options) => url.endsWith('/v1/oauth2/token') && options.method === 'POST',
    status: 200,
    json: { access_token: tokenValue, token_type: 'Bearer', expires_in: 32400 },
  };
}

function makeClient(fetchImpl, extra = {}) {
  const paypalClient = createPaypalClient({
    clientId: extra.noCreds ? '' : 'id-1',
    clientSecret: extra.noCreds ? '' : 'secret-1',
    fetchImpl,
  });
  return createPaypalCheckoutClient({
    paypalClient,
    fetchImpl,
    planIds: extra.planIds || {},
    webhookId: extra.webhookId || '',
  });
}

// --- Handler harness (with JSON body + headers) ----------------------------

function callHandler(handler, method, path, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const rawBody = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
    const req = {
      method,
      url: path,
      headers,
      socket: { remoteAddress: '127.0.0.1' },
      [Symbol.asyncIterator]() {
        let sent = false;
        return {
          next: async () => {
            if (sent || rawBody.length === 0) return { done: true };
            sent = true;
            return { done: false, value: rawBody };
          },
        };
      },
    };
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(name, value) { this.headers[name] = value; },
      end(data) {
        resolve({ status: this.statusCode, headers: this.headers, body: String(data || '') });
      },
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

const WEBHOOK_HEADERS = {
  'paypal-transmission-id': 'trans-1',
  'paypal-transmission-time': '2026-12-01T06:00:00Z',
  'paypal-cert-url': 'https://api.paypal.com/v1/notifications/certs/CERT-1',
  'paypal-auth-algo': 'SHA256withRSA',
  'paypal-transmission-sig': 'sig-valid',
};

const CAPTURE_EVENT = {
  id: 'WH-EVENT-1',
  event_type: 'PAYMENT.CAPTURE.COMPLETED',
  resource: { id: 'CAP-1', status: 'COMPLETED' },
};

async function main() {
  // --- products: table des prix gelés --------------------------------------
  await test('products: Bunkers lifetime 500 USD, one_time', async () => {
    const p = getProduct('bunkers_os', 'lifetime');
    assert.equal(p.price, 500);
    assert.equal(p.currency, 'USD');
    assert.equal(p.type, 'one_time');
    assert.equal(p.name, 'Bunkers OS — Licence à vie');
  });

  await test('products: BU Executive 149 / 1490 USD, Enterprise 499 / 4990 USD', async () => {
    assert.equal(getProduct('business_ultimum', 'executive_monthly').price, 149);
    assert.equal(getProduct('business_ultimum', 'executive_monthly').currency, 'USD');
    assert.equal(getProduct('business_ultimum', 'executive_annual').price, 1490);
    assert.equal(getProduct('business_ultimum', 'enterprise_monthly').price, 499);
    assert.equal(getProduct('business_ultimum', 'enterprise_annual').price, 4990);
    assert.equal(getProduct('business_ultimum', 'enterprise_annual').billing_period, 'annual');
  });

  await test('products: OMEGA AI = devise non confirmée (null) ; Relay + MarketPulse + WB1 = USD confirmé (Steve 1er déc.)', async () => {
    assert.equal(getProduct('relay', 'solo_monthly').price, 4.99);
    assert.equal(getProduct('relay', 'solo_monthly').currency, 'USD');
    assert.equal(getProduct('relay', 'solo_annual').price, 3.99);
    assert.equal(getProduct('relay', 'team_monthly').price, 19.50);
    assert.equal(getProduct('relay', 'founder_solo').price, 74.50);
    assert.equal(getProduct('relay', 'founder_pro').price, 124.50);
    assert.equal(getProduct('relay', 'founder_pro').type, 'one_time');
    assert.equal(getProduct('marketpulse', 'premium_monthly').price, 14.50);
    assert.equal(getProduct('marketpulse', 'premium_monthly').currency, 'USD');
    assert.equal(getProduct('marketpulse', 'business_annual').price, 29.50);
    assert.equal(getProduct('marketpulse', 'founder_premium').price, 299.50);
    assert.equal(getProduct('marketpulse', 'founder_business').price, 999.50);
    assert.equal(getProduct('marketpulse', 'founder_business').currency, 'USD');
    assert.equal(getProduct('omega_ai', 'pro_monthly').price, 1.99);
    assert.equal(getProduct('omega_ai', 'pro_monthly').currency, null);
    assert.equal(getProduct('wb1', 'personnel_monthly').price, 4.99);
    assert.equal(getProduct('wb1', 'personnel_monthly').currency, 'USD');
    assert.equal(getProduct('wb1', 'entreprise_monthly').price, 19.99);
    assert.equal(getProduct('wb1', 'entreprise_monthly').currency, 'USD');
    assert.equal(getProduct('wb1', 'premium_monthly').price, 24.99);
    assert.equal(getProduct('wb1', 'premium_monthly').currency, 'USD');
  });

  await test('products: cartes WB1 annuelles 9.99 / 49.99 / 99.99 / 199.99, achat unique, USD', async () => {
    assert.equal(getProduct('wb1', 'card_virtual_passport').price, 9.99);
    assert.equal(getProduct('wb1', 'card_virtual_passport').currency, 'USD');
    assert.equal(getProduct('wb1', 'card_blue_proconnect').price, 49.99);
    assert.equal(getProduct('wb1', 'card_blue_proconnect').currency, 'USD');
    assert.equal(getProduct('wb1', 'card_quantum_green').price, 99.99);
    assert.equal(getProduct('wb1', 'card_quantum_green').currency, 'USD');
    assert.equal(getProduct('wb1', 'card_digital_black').price, 199.99);
    assert.equal(getProduct('wb1', 'card_digital_black').currency, 'USD');
    assert.equal(getProduct('wb1', 'card_digital_black').type, 'one_time');
    // Carte Unified Digital (0 $/an) : gratuite, pas dans la table.
    assert.equal(getProduct('wb1', 'card_unified_digital'), null);
  });

  await test('products: produit / app inconnus -> null ; compteurs par app', async () => {
    assert.equal(getProduct('relay', 'nope'), null);
    assert.equal(getProduct('nope', 'solo_monthly'), null);
    assert.equal(getProduct(null, 'solo_monthly'), null);
    assert.equal(listProducts('relay').length, 8);
    assert.equal(listProducts('marketpulse').length, 6);
    assert.equal(listProducts('business_ultimum').length, 4);
    assert.equal(listProducts('omega_ai').length, 1);
    assert.equal(listProducts('bunkers_os').length, 1);
    assert.equal(listProducts('wb1').length, 7);
    assert.equal(PRODUCTS.length, 27);
    assert.equal(listProducts('nope').length, 0);
  });

  await test('products: formatAmount + APP_URLS des 6 apps', async () => {
    assert.equal(formatAmount(500), '500.00');
    assert.equal(formatAmount(4.99), '4.99');
    assert.equal(formatAmount(19.5), '19.50');
    assert.equal(formatAmount(1490), '1490.00');
    for (const app of ['wb1', 'relay', 'marketpulse', 'business_ultimum', 'omega_ai', 'bunkers_os']) {
      assert.ok(typeof APP_URLS[app] === 'string' && APP_URLS[app].includes('figma.site'));
    }
    assert.equal(APP_URLS.business_ultimum, 'https://lint-people-27599348.figma.site/');
  });

  // --- config ----------------------------------------------------------------
  await test('config: PAYPAL_WEBHOOK_ID + PAYPAL_PLAN_* collectés', async () => {
    const def = loadConfig({});
    assert.equal(def.paypalWebhookId, '');
    assert.deepEqual(def.paypalPlanIds, {});
    const cfg = loadConfig({
      PAYPAL_WEBHOOK_ID: 'WH-123',
      PAYPAL_PLAN_RELAY_PRO_MONTHLY: 'P-RELAY-PRO-M',
      PAYPAL_PLAN_BUSINESS_ULTIMUM_EXECUTIVE_MONTHLY: 'P-BU-EXEC-M',
      PAYPAL_CLIENT_ID: 'id-1',
    });
    assert.equal(cfg.paypalWebhookId, 'WH-123');
    assert.equal(cfg.paypalPlanIds.PAYPAL_PLAN_RELAY_PRO_MONTHLY, 'P-RELAY-PRO-M');
    assert.equal(cfg.paypalPlanIds.PAYPAL_PLAN_BUSINESS_ULTIMUM_EXECUTIVE_MONTHLY, 'P-BU-EXEC-M');
    assert.equal(Object.keys(cfg.paypalPlanIds).length, 2);
  });

  // --- client: identifiants absents -------------------------------------------
  await test('client: sans identifiants -> CREDENTIALS_MISSING (getClientToken, createOrder)', async () => {
    const client = makeClient(mockFetch([]), { noCreds: true });
    assert.equal(client.configured(), false);
    await assert.rejects(
      client.getClientToken(),
      (err) => err instanceof PayPalError && err.code === 'CREDENTIALS_MISSING'
    );
    await assert.rejects(
      client.createOrder({ app: 'bunkers_os', product: 'lifetime' }),
      (err) => err instanceof PayPalError && err.code === 'CREDENTIALS_MISSING'
    );
  });

  await test('client: stub PayPal sans getAccessToken -> CREDENTIALS_MISSING', async () => {
    const client = createPaypalCheckoutClient({
      paypalClient: { configured: () => true },
      fetchImpl: mockFetch([]),
    });
    assert.equal(client.configured(), true);
    await assert.rejects(
      client.getClientToken(),
      (err) => err instanceof PayPalError && err.code === 'CREDENTIALS_MISSING'
    );
  });

  // --- client: jeton navigateur -------------------------------------------------
  await test('client: getClientToken -> client_token 900 s, Bearer réutilisé', async () => {
    const fetchImpl = mockFetch([
      tokenRoute('tok-1'),
      {
        match: (url, options) => url.endsWith('/v1/identity/generate-token') && options.method === 'POST',
        status: 200,
        json: { client_token: 'ct-1', expires_in: 900 },
      },
    ]);
    const client = makeClient(fetchImpl);
    const result = await client.getClientToken();
    assert.equal(result.client_token, 'ct-1');
    assert.equal(result.expires_in, 900);
    const genCall = fetchImpl.calls[1];
    assert.ok(genCall.url.endsWith('/v1/identity/generate-token'));
    assert.equal(genCall.options.headers.authorization, 'Bearer tok-1');
    assert.equal(fetchImpl.calls.length, 2);
  });

  await test('client: generate-token 401 deux fois -> AUTH_FAILED (une seule nouvelle tentative)', async () => {
    const fetchImpl = mockFetch([
      tokenRoute('tok-1'),
      {
        match: (url) => url.endsWith('/v1/identity/generate-token'),
        status: 401,
        json: { error: 'invalid_token' },
      },
    ]);
    const client = makeClient(fetchImpl);
    await assert.rejects(
      client.getClientToken(),
      (err) => err instanceof PayPalError && err.code === 'AUTH_FAILED'
    );
    // token x2 (initial + frais), generate-token x2 (initial + nouvelle tentative).
    assert.equal(fetchImpl.calls.filter((c) => c.url.endsWith('/v1/oauth2/token')).length, 2);
    assert.equal(fetchImpl.calls.filter((c) => c.url.endsWith('/v1/identity/generate-token')).length, 2);
  });

  // --- client: commandes ----------------------------------------------------------
  await test('client: createOrder Bunkers lifetime -> 500.00 USD, custom_id, intent CAPTURE', async () => {
    const fetchImpl = mockFetch([
      tokenRoute('tok-1'),
      {
        match: (url, options) => url.endsWith('/v2/checkout/orders') && options.method === 'POST',
        status: 201,
        json: {
          id: 'ORDER-1', status: 'CREATED',
          links: [{ rel: 'approve', href: 'https://www.paypal.com/checkoutnow?token=ORDER-1' }],
        },
      },
    ]);
    const client = makeClient(fetchImpl);
    const result = await client.createOrder({ app: 'bunkers_os', product: 'lifetime' });
    assert.equal(result.order_id, 'ORDER-1');
    assert.equal(result.status, 'CREATED');
    assert.equal(result.amount.currency_code, 'USD');
    assert.equal(result.amount.value, '500.00');
    assert.equal(result.app, 'bunkers_os');
    assert.equal(result.product, 'lifetime');
    assert.equal(result.approve_url, 'https://www.paypal.com/checkoutnow?token=ORDER-1');
    const orderCall = fetchImpl.calls[1];
    const sent = JSON.parse(orderCall.options.body);
    assert.equal(sent.intent, 'CAPTURE');
    assert.equal(sent.purchase_units[0].amount.currency_code, 'USD');
    assert.equal(sent.purchase_units[0].amount.value, '500.00');
    assert.equal(sent.purchase_units[0].description, 'Bunkers OS — Licence à vie');
    assert.equal(sent.purchase_units[0].custom_id, 'bunkers_os:lifetime');
  });

  // Garde devise des commandes : plus aucun produit one_time à devise non confirmée
  // depuis que WB1 est passé en USD (1er déc.) — le garde reste couvert par le test
  // route abonnements avec OMEGA AI (devise non confirmée).
  await test('client: createOrder refuse produit inconnu / abonnement', async () => {
    const client = makeClient(mockFetch([tokenRoute('tok-1')]));
    await assert.rejects(
      client.createOrder({ app: 'bunkers_os', product: 'nope' }),
      (err) => err instanceof CheckoutError && err.code === 'INVALID_PRODUCT'
    );
    await assert.rejects(
      client.createOrder({ app: 'business_ultimum', product: 'executive_monthly' }),
      (err) => err instanceof CheckoutError && err.code === 'PRODUCT_IS_SUBSCRIPTION'
    );
  });

  await test('client: createOrder Relay founder_pro -> 124.50 USD (devise USD confirmée 03h37)', async () => {
    const fetchImpl = mockFetch([
      tokenRoute('tok-1'),
      {
        match: (url, options) => url.endsWith('/v2/checkout/orders') && options.method === 'POST',
        status: 201,
        json: {
          id: 'ORDER-2', status: 'CREATED',
          links: [{ rel: 'approve', href: 'https://www.paypal.com/checkoutnow?token=ORDER-2' }],
        },
      },
    ]);
    const client = makeClient(fetchImpl);
    const result = await client.createOrder({ app: 'relay', product: 'founder_pro' });
    assert.equal(result.order_id, 'ORDER-2');
    assert.equal(result.status, 'CREATED');
    assert.equal(result.amount.currency_code, 'USD');
    assert.equal(result.amount.value, '124.50');
    assert.equal(result.app, 'relay');
    assert.equal(result.product, 'founder_pro');
    assert.equal(result.approve_url, 'https://www.paypal.com/checkoutnow?token=ORDER-2');
    const orderCall = fetchImpl.calls[1];
    const sent = JSON.parse(orderCall.options.body);
    assert.equal(sent.purchase_units[0].amount.currency_code, 'USD');
    assert.equal(sent.purchase_units[0].amount.value, '124.50');
    assert.equal(sent.purchase_units[0].description, 'Relay Fondatrice Pro (à vie)');
    assert.equal(sent.purchase_units[0].custom_id, 'relay:founder_pro');
  });

  await test('client: captureOrder -> capture_id, COMPLETED, montant, courriel du payeur', async () => {
    const fetchImpl = mockFetch([
      tokenRoute('tok-1'),
      {
        match: (url, options) => url.endsWith('/v2/checkout/orders/ORDER-1/capture') && options.method === 'POST',
        status: 201,
        json: {
          id: 'ORDER-1', status: 'COMPLETED',
          payer: { email_address: 'acheteur@example.com' },
          purchase_units: [{
            payments: { captures: [{ id: 'CAP-1', status: 'COMPLETED', amount: { currency_code: 'USD', value: '500.00' } }] },
          }],
        },
      },
    ]);
    const client = makeClient(fetchImpl);
    const result = await client.captureOrder('ORDER-1');
    assert.equal(result.order_id, 'ORDER-1');
    assert.equal(result.capture_id, 'CAP-1');
    assert.equal(result.status, 'COMPLETED');
    assert.equal(result.amount.currency_code, 'USD');
    assert.equal(result.amount.value, '500.00');
    assert.equal(result.payer_email, 'acheteur@example.com');
  });

  await test('client: capture 404 -> ORDER_NOT_FOUND ; id vide -> INVALID_REQUEST', async () => {
    const fetchImpl = mockFetch([
      tokenRoute('tok-1'),
      {
        match: (url) => url.includes('/v2/checkout/orders/ORDER-404/capture'),
        status: 404,
        json: { name: 'RESOURCE_NOT_FOUND' },
      },
    ]);
    const client = makeClient(fetchImpl);
    await assert.rejects(
      client.captureOrder('ORDER-404'),
      (err) => err instanceof CheckoutError && err.code === 'ORDER_NOT_FOUND'
    );
    await assert.rejects(
      client.captureOrder('  '),
      (err) => err instanceof CheckoutError && err.code === 'INVALID_REQUEST'
    );
  });

  await test('client: double capture 422 ORDER_ALREADY_CAPTURED -> ALREADY_CAPTURED + id d\'origine', async () => {
    const fetchImpl = mockFetch([
      tokenRoute('tok-1'),
      {
        match: (url) => url.includes('/v2/checkout/orders/ORDER-1/capture'),
        status: 422,
        json: {
          name: 'UNPROCESSABLE_ENTITY',
          details: [{ issue: 'ORDER_ALREADY_CAPTURED', description: 'Order already captured.' }],
          purchase_units: [{ payments: { captures: [{ id: 'CAP-ORIGINAL' }] } }],
        },
      },
    ]);
    const client = makeClient(fetchImpl);
    await assert.rejects(
      client.captureOrder('ORDER-1'),
      (err) => err instanceof CheckoutError
        && err.code === 'ALREADY_CAPTURED'
        && err.capture_id === 'CAP-ORIGINAL'
    );
  });

  await test('client: capture 422 ORDER_NOT_APPROVED -> ORDER_NOT_APPROVED', async () => {
    const fetchImpl = mockFetch([
      tokenRoute('tok-1'),
      {
        match: (url) => url.includes('/v2/checkout/orders/ORDER-2/capture'),
        status: 422,
        json: {
          name: 'UNPROCESSABLE_ENTITY',
          details: [{ issue: 'ORDER_NOT_APPROVED', description: 'Order not approved.' }],
        },
      },
    ]);
    const client = makeClient(fetchImpl);
    await assert.rejects(
      client.captureOrder('ORDER-2'),
      (err) => err instanceof CheckoutError && err.code === 'ORDER_NOT_APPROVED'
    );
  });

  // --- client: abonnements ----------------------------------------------------------
  await test('client: createSubscription BU Executive -> plan_id env, brand, URLs de retour', async () => {
    const fetchImpl = mockFetch([
      tokenRoute('tok-1'),
      {
        match: (url, options) => url.endsWith('/v1/billing/subscriptions') && options.method === 'POST',
        status: 201,
        json: {
          id: 'I-SUB-1', status: 'APPROVAL_PENDING',
          links: [{ rel: 'approve', href: 'https://www.paypal.com/webapps/billing/subscriptions?ba_token=BA-1' }],
        },
      },
    ]);
    const client = makeClient(fetchImpl, {
      planIds: { PAYPAL_PLAN_BUSINESS_ULTIMUM_EXECUTIVE_MONTHLY: 'P-BU-EXEC-M' },
    });
    const result = await client.createSubscription({ app: 'business_ultimum', plan: 'executive_monthly' });
    assert.equal(result.subscription_id, 'I-SUB-1');
    assert.equal(result.status, 'APPROVAL_PENDING');
    assert.equal(result.approve_url, 'https://www.paypal.com/webapps/billing/subscriptions?ba_token=BA-1');
    const subCall = fetchImpl.calls[1];
    const sent = JSON.parse(subCall.options.body);
    assert.equal(sent.plan_id, 'P-BU-EXEC-M');
    assert.equal(sent.application_context.brand_name, 'Fame Software');
    assert.equal(sent.application_context.user_action, 'SUBSCRIBE_NOW');
    assert.equal(sent.application_context.return_url, 'https://lint-people-27599348.figma.site/');
    assert.equal(sent.application_context.cancel_url, 'https://lint-people-27599348.figma.site/');
  });

  await test('client: createSubscription refuse achat unique / plan inconnu / devise / plan non configuré', async () => {
    const client = makeClient(mockFetch([tokenRoute('tok-1')]), {
      planIds: { PAYPAL_PLAN_BUSINESS_ULTIMUM_EXECUTIVE_MONTHLY: 'P-BU-EXEC-M' },
    });
    await assert.rejects(
      client.createSubscription({ app: 'bunkers_os', plan: 'lifetime' }),
      (err) => err instanceof CheckoutError && err.code === 'PRODUCT_IS_ONE_TIME'
    );
    await assert.rejects(
      client.createSubscription({ app: 'business_ultimum', plan: 'nope' }),
      (err) => err instanceof CheckoutError && err.code === 'INVALID_PLAN'
    );
    await assert.rejects(
      client.createSubscription({ app: 'omega_ai', plan: 'pro_monthly' }),
      (err) => err instanceof CheckoutError && err.code === 'CURRENCY_UNCONFIRMED'
    );
    await assert.rejects(
      client.createSubscription({ app: 'business_ultimum', plan: 'enterprise_monthly' }),
      (err) => err instanceof CheckoutError && err.code === 'PLAN_NOT_CONFIGURED'
    );
  });

  await test('client: getSubscription -> statut normalisé ; 404 -> SUBSCRIPTION_NOT_FOUND', async () => {
    const fetchImpl = mockFetch([
      tokenRoute('tok-1'),
      {
        match: (url, options) => url.endsWith('/v1/billing/subscriptions/I-SUB-1') && options.method === 'GET',
        status: 200,
        json: {
          id: 'I-SUB-1', status: 'ACTIVE', plan_id: 'P-BU-EXEC-M',
          next_billing_time: '2027-01-01T00:00:00Z',
        },
      },
      {
        match: (url) => url.endsWith('/v1/billing/subscriptions/I-404'),
        status: 404,
        json: { name: 'RESOURCE_NOT_FOUND' },
      },
    ]);
    const client = makeClient(fetchImpl);
    const result = await client.getSubscription('I-SUB-1');
    assert.equal(result.subscription_id, 'I-SUB-1');
    assert.equal(result.status, 'ACTIVE');
    assert.equal(result.next_billing_time, '2027-01-01T00:00:00Z');
    assert.equal(result.plan_id, 'P-BU-EXEC-M');
    await assert.rejects(
      client.getSubscription('I-404'),
      (err) => err instanceof CheckoutError && err.code === 'SUBSCRIPTION_NOT_FOUND'
    );
  });

  await test('client: cancelSubscription 204 -> CANCELLED ; 404 ; 422 -> SUBSCRIPTION_NOT_ACTIVE', async () => {
    const fetchImpl = mockFetch([
      tokenRoute('tok-1'),
      {
        match: (url, options) => url.endsWith('/v1/billing/subscriptions/I-SUB-1/cancel') && options.method === 'POST',
        status: 204,
        json: {},
      },
      {
        match: (url) => url.endsWith('/v1/billing/subscriptions/I-404/cancel'),
        status: 404,
        json: { name: 'RESOURCE_NOT_FOUND' },
      },
      {
        match: (url) => url.endsWith('/v1/billing/subscriptions/I-OLD/cancel'),
        status: 422,
        json: { name: 'UNPROCESSABLE_ENTITY', details: [{ issue: 'SUBSCRIPTION_NOT_ACTIVE' }] },
      },
    ]);
    const client = makeClient(fetchImpl);
    const result = await client.cancelSubscription('I-SUB-1', 'Je n\'en ai plus besoin');
    assert.equal(result.subscription_id, 'I-SUB-1');
    assert.equal(result.status, 'CANCELLED');
    await assert.rejects(
      client.cancelSubscription('I-404'),
      (err) => err instanceof CheckoutError && err.code === 'SUBSCRIPTION_NOT_FOUND'
    );
    await assert.rejects(
      client.cancelSubscription('I-OLD'),
      (err) => err instanceof CheckoutError && err.code === 'SUBSCRIPTION_NOT_ACTIVE'
    );
  });

  await test('client: cancelSubscription tronque la raison à 127 caractères', async () => {
    const fetchImpl = mockFetch([
      tokenRoute('tok-1'),
      {
        match: (url) => url.endsWith('/v1/billing/subscriptions/I-SUB-1/cancel'),
        status: 204,
        json: {},
      },
    ]);
    const client = makeClient(fetchImpl);
    await client.cancelSubscription('I-SUB-1', 'x'.repeat(200));
    const cancelCall = fetchImpl.calls.find((c) => c.url.endsWith('/cancel'));
    const sent = JSON.parse(cancelCall.options.body);
    assert.equal(sent.reason.length, 127);
  });

  // --- client: webhook ----------------------------------------------------------------
  await test('client: verifyWebhookSignature SUCCESS -> true ; FAILURE -> INVALID_WEBHOOK_SIGNATURE', async () => {
    const fetchImpl = mockFetch([
      tokenRoute('tok-1'),
      {
        match: (url, options) => url.endsWith('/v1/notifications/verify-webhook-signature') && options.method === 'POST',
        status: 200,
        json: { verification_status: 'SUCCESS' },
      },
    ]);
    const client = makeClient(fetchImpl, { webhookId: 'WH-1' });
    assert.equal(await client.verifyWebhookSignature({
      transmissionId: 'trans-1',
      transmissionTime: '2026-12-01T06:00:00Z',
      certUrl: 'https://api.paypal.com/v1/notifications/certs/CERT-1',
      authAlgo: 'SHA256withRSA',
      transmissionSig: 'sig-valid',
      webhookEvent: CAPTURE_EVENT,
    }), true);
    const verifyCall = fetchImpl.calls[1];
    const sent = JSON.parse(verifyCall.options.body);
    assert.equal(sent.webhook_id, 'WH-1');
    assert.equal(sent.transmission_id, 'trans-1');
    assert.equal(sent.webhook_event.event_type, 'PAYMENT.CAPTURE.COMPLETED');

    const fetchFail = mockFetch([
      tokenRoute('tok-1'),
      {
        match: (url) => url.endsWith('/v1/notifications/verify-webhook-signature'),
        status: 200,
        json: { verification_status: 'FAILURE' },
      },
    ]);
    const clientFail = makeClient(fetchFail, { webhookId: 'WH-1' });
    await assert.rejects(
      clientFail.verifyWebhookSignature({
        transmissionId: 'trans-1',
        transmissionTime: '2026-12-01T06:00:00Z',
        certUrl: 'https://api.paypal.com/v1/notifications/certs/CERT-1',
        authAlgo: 'SHA256withRSA',
        transmissionSig: 'sig-bad',
        webhookEvent: CAPTURE_EVENT,
      }),
      (err) => err instanceof CheckoutError && err.code === 'INVALID_WEBHOOK_SIGNATURE'
    );
  });

  await test('client: verifyWebhookSignature sans PAYPAL_WEBHOOK_ID -> WEBHOOK_NOT_CONFIGURED', async () => {
    const client = makeClient(mockFetch([tokenRoute('tok-1')]), { webhookId: '' });
    await assert.rejects(
      client.verifyWebhookSignature({
        transmissionId: 'trans-1',
        transmissionTime: '2026-12-01T06:00:00Z',
        certUrl: 'https://api.paypal.com/v1/notifications/certs/CERT-1',
        authAlgo: 'SHA256withRSA',
        transmissionSig: 'sig-valid',
        webhookEvent: CAPTURE_EVENT,
      }),
      (err) => err instanceof CheckoutError && err.code === 'WEBHOOK_NOT_CONFIGURED'
    );
    const client2 = makeClient(mockFetch([tokenRoute('tok-1')]), { webhookId: 'WH-1' });
    await assert.rejects(
      client2.verifyWebhookSignature({
        transmissionId: '',
        transmissionTime: '2026-12-01T06:00:00Z',
        certUrl: 'https://api.paypal.com/v1/notifications/certs/CERT-1',
        authAlgo: 'SHA256withRSA',
        transmissionSig: 'sig-valid',
        webhookEvent: CAPTURE_EVENT,
      }),
      (err) => err instanceof CheckoutError && err.code === 'INVALID_REQUEST'
    );
  });

  await test('client: handleWebhookEvent — 5 types connus traités, inconnu ignoré', async () => {
    const client = makeClient(mockFetch([]));
    for (const [type, action] of Object.entries(WEBHOOK_EVENTS)) {
      const result = client.handleWebhookEvent({ event_type: type });
      assert.equal(result.handled, true);
      assert.equal(result.action, action);
      assert.equal(result.event_type, type);
    }
    assert.deepEqual(
      client.handleWebhookEvent({ event_type: 'PAYMENT.SALE.COMPLETED' }),
      { event_type: 'PAYMENT.SALE.COMPLETED', handled: false }
    );
    assert.deepEqual(
      client.handleWebhookEvent({}),
      { event_type: null, handled: false }
    );
  });

  // --- routes: POST /api/paypal/client-token --------------------------------------------
  await test('route: client-token sans identifiants -> 503 paypal_credentials_missing, mode manual', async () => {
    const handler = createHandler({
      config: loadConfig({}),
      checkout: makeClient(mockFetch([]), { noCreds: true }),
    });
    const res = await callHandler(handler, 'POST', '/api/paypal/client-token');
    assert.equal(res.status, 503);
    const body = JSON.parse(res.body);
    assert.equal(body.error, 'paypal_credentials_missing');
    assert.equal(body.mode, 'manual');
  });

  await test('route: client-token OK -> 200 client_token + CORS', async () => {
    const fetchImpl = mockFetch([
      tokenRoute('tok-1'),
      {
        match: (url) => url.endsWith('/v1/identity/generate-token'),
        status: 200,
        json: { client_token: 'ct-1', expires_in: 900 },
      },
    ]);
    const handler = createHandler({
      config: loadConfig({}),
      checkout: makeClient(fetchImpl),
    });
    const res = await callHandler(handler, 'POST', '/api/paypal/client-token');
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.client_token, 'ct-1');
    assert.equal(body.expires_in, 900);
    assert.equal(res.headers['access-control-allow-origin'], '*');
  });

  // --- routes: POST /api/paypal/orders -----------------------------------------------------
  await test('route: orders refuse un montant venu du navigateur -> 400 amount_not_accepted', async () => {
    const handler = createHandler({
      config: loadConfig({}),
      checkout: makeClient(mockFetch([tokenRoute('tok-1')])),
    });
    for (const bad of [
      { app: 'bunkers_os', product: 'lifetime', amount: { currency_code: 'USD', value: '1.00' } },
      { app: 'bunkers_os', product: 'lifetime', price: 1 },
      { app: 'bunkers_os', product: 'lifetime', value: '1.00' },
    ]) {
      const res = await callHandler(handler, 'POST', '/api/paypal/orders', { body: bad });
      assert.equal(res.status, 400);
      assert.equal(JSON.parse(res.body).error, 'amount_not_accepted');
    }
  });

  await test('route: orders produit inconnu -> 400 invalid_product ; abonnement -> 400', async () => {
    const handler = createHandler({
      config: loadConfig({}),
      checkout: makeClient(mockFetch([tokenRoute('tok-1')])),
    });
    const resUnknown = await callHandler(handler, 'POST', '/api/paypal/orders', {
      body: { app: 'bunkers_os', product: 'nope' },
    });
    assert.equal(resUnknown.status, 400);
    assert.equal(JSON.parse(resUnknown.body).error, 'invalid_product');
    const resSub = await callHandler(handler, 'POST', '/api/paypal/orders', {
      body: { app: 'business_ultimum', product: 'executive_monthly' },
    });
    assert.equal(resSub.status, 400);
    assert.equal(JSON.parse(resSub.body).error, 'product_is_subscription');
  });

  await test('route: orders Bunkers lifetime (mock) -> 200 commande créée', async () => {
    const fetchImpl = mockFetch([
      tokenRoute('tok-1'),
      {
        match: (url, options) => url.endsWith('/v2/checkout/orders') && options.method === 'POST',
        status: 201,
        json: { id: 'ORDER-1', status: 'CREATED', links: [] },
      },
    ]);
    const handler = createHandler({
      config: loadConfig({}),
      checkout: makeClient(fetchImpl),
    });
    const res = await callHandler(handler, 'POST', '/api/paypal/orders', {
      body: { app: 'bunkers_os', product: 'lifetime' },
    });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.order_id, 'ORDER-1');
    assert.equal(body.amount.value, '500.00');
  });

  // --- routes: POST /api/paypal/orders/{id}/capture -----------------------------------------
  await test('route: capture double -> 409 paypal_already_captured', async () => {
    const fetchImpl = mockFetch([
      tokenRoute('tok-1'),
      {
        match: (url) => url.includes('/v2/checkout/orders/ORDER-1/capture'),
        status: 422,
        json: {
          name: 'UNPROCESSABLE_ENTITY',
          details: [{ issue: 'ORDER_ALREADY_CAPTURED' }],
          purchase_units: [{ payments: { captures: [{ id: 'CAP-ORIGINAL' }] } }],
        },
      },
    ]);
    const handler = createHandler({
      config: loadConfig({}),
      checkout: makeClient(fetchImpl),
    });
    const res = await callHandler(handler, 'POST', '/api/paypal/orders/ORDER-1/capture');
    assert.equal(res.status, 409);
    const body = JSON.parse(res.body);
    assert.equal(body.error, 'paypal_already_captured');
    assert.equal(body.capture_id, 'CAP-ORIGINAL');
  });

  await test('route: capture OK -> 200 ; commande inconnue -> 404 paypal_order_not_found', async () => {
    const fetchImpl = mockFetch([
      tokenRoute('tok-1'),
      {
        match: (url, options) => url.endsWith('/v2/checkout/orders/ORDER-1/capture') && options.method === 'POST',
        status: 201,
        json: {
          id: 'ORDER-1', status: 'COMPLETED',
          payer: { email_address: 'acheteur@example.com' },
          purchase_units: [{
            payments: { captures: [{ id: 'CAP-1', status: 'COMPLETED', amount: { currency_code: 'USD', value: '500.00' } }] },
          }],
        },
      },
      {
        match: (url) => url.includes('/v2/checkout/orders/ORDER-404/capture'),
        status: 404,
        json: { name: 'RESOURCE_NOT_FOUND' },
      },
    ]);
    const handler = createHandler({
      config: loadConfig({}),
      checkout: makeClient(fetchImpl),
    });
    const resOk = await callHandler(handler, 'POST', '/api/paypal/orders/ORDER-1/capture');
    assert.equal(resOk.status, 200);
    assert.equal(JSON.parse(resOk.body).capture_id, 'CAP-1');
    const res404 = await callHandler(handler, 'POST', '/api/paypal/orders/ORDER-404/capture');
    assert.equal(res404.status, 404);
    assert.equal(JSON.parse(res404.body).error, 'paypal_order_not_found');
  });

  // --- routes: POST /api/paypal/subscriptions ---------------------------------------------------
  await test('route: subscriptions devise non confirmée -> 400 ; plan non configuré -> 400', async () => {
    const handler = createHandler({
      config: loadConfig({}),
      checkout: makeClient(mockFetch([tokenRoute('tok-1')]), { planIds: {} }),
    });
    const resCurrency = await callHandler(handler, 'POST', '/api/paypal/subscriptions', {
      body: { app: 'omega_ai', plan: 'pro_monthly' },
    });
    assert.equal(resCurrency.status, 400);
    assert.equal(JSON.parse(resCurrency.body).error, 'product_currency_unconfirmed');
    const resPlan = await callHandler(handler, 'POST', '/api/paypal/subscriptions', {
      body: { app: 'business_ultimum', plan: 'executive_monthly' },
    });
    assert.equal(resPlan.status, 400);
    assert.equal(JSON.parse(resPlan.body).error, 'plan_not_configured');
    const resOneTime = await callHandler(handler, 'POST', '/api/paypal/subscriptions', {
      body: { app: 'bunkers_os', plan: 'lifetime' },
    });
    assert.equal(resOneTime.status, 400);
    assert.equal(JSON.parse(resOneTime.body).error, 'product_is_one_time');
  });

  await test('route: subscriptions BU Executive (mock) -> 200 APPROVAL_PENDING + approve_url', async () => {
    const fetchImpl = mockFetch([
      tokenRoute('tok-1'),
      {
        match: (url, options) => url.endsWith('/v1/billing/subscriptions') && options.method === 'POST',
        status: 201,
        json: {
          id: 'I-SUB-1', status: 'APPROVAL_PENDING',
          links: [{ rel: 'approve', href: 'https://www.paypal.com/webapps/billing/subscriptions?ba_token=BA-1' }],
        },
      },
    ]);
    const handler = createHandler({
      config: loadConfig({}),
      checkout: makeClient(fetchImpl, {
        planIds: { PAYPAL_PLAN_BUSINESS_ULTIMUM_EXECUTIVE_MONTHLY: 'P-BU-EXEC-M' },
      }),
    });
    const res = await callHandler(handler, 'POST', '/api/paypal/subscriptions', {
      body: { app: 'business_ultimum', plan: 'executive_monthly' },
    });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.subscription_id, 'I-SUB-1');
    assert.equal(body.status, 'APPROVAL_PENDING');
    assert.ok(body.approve_url.includes('paypal.com'));
  });

  // --- routes: GET / POST cancel /api/paypal/subscriptions/{id} ------------------------------------
  await test('route: get subscription 404 -> 404 paypal_subscription_not_found ; cancel 422 -> 409', async () => {
    const fetchImpl = mockFetch([
      tokenRoute('tok-1'),
      {
        match: (url, options) => url.endsWith('/v1/billing/subscriptions/I-404') && options.method === 'GET',
        status: 404,
        json: { name: 'RESOURCE_NOT_FOUND' },
      },
      {
        match: (url, options) => url.endsWith('/v1/billing/subscriptions/I-OLD/cancel') && options.method === 'POST',
        status: 422,
        json: { name: 'UNPROCESSABLE_ENTITY', details: [{ issue: 'SUBSCRIPTION_NOT_ACTIVE' }] },
      },
      {
        match: (url, options) => url.endsWith('/v1/billing/subscriptions/I-SUB-1/cancel') && options.method === 'POST',
        status: 204,
        json: {},
      },
    ]);
    const handler = createHandler({
      config: loadConfig({}),
      checkout: makeClient(fetchImpl),
    });
    const res404 = await callHandler(handler, 'GET', '/api/paypal/subscriptions/I-404');
    assert.equal(res404.status, 404);
    assert.equal(JSON.parse(res404.body).error, 'paypal_subscription_not_found');
    const res422 = await callHandler(handler, 'POST', '/api/paypal/subscriptions/I-OLD/cancel', {
      body: { reason: 'Trop cher' },
    });
    assert.equal(res422.status, 409);
    assert.equal(JSON.parse(res422.body).error, 'paypal_subscription_not_active');
    const resOk = await callHandler(handler, 'POST', '/api/paypal/subscriptions/I-SUB-1/cancel', {
      body: {},
    });
    assert.equal(resOk.status, 200);
    assert.equal(JSON.parse(resOk.body).status, 'CANCELLED');
  });

  // --- routes: POST /api/webhooks/paypal --------------------------------------------------------------
  await test('route: webhook sans PAYPAL_WEBHOOK_ID -> 503 webhook_not_configured', async () => {
    const handler = createHandler({
      config: loadConfig({}),
      checkout: makeClient(mockFetch([tokenRoute('tok-1')]), { webhookId: '' }),
    });
    const res = await callHandler(handler, 'POST', '/api/webhooks/paypal', {
      body: CAPTURE_EVENT,
      headers: WEBHOOK_HEADERS,
    });
    assert.equal(res.status, 503);
    assert.equal(JSON.parse(res.body).error, 'webhook_not_configured');
  });

  await test('route: webhook signature invalide -> 400 invalid_webhook_signature ; valide -> 200 received', async () => {
    const fetchFail = mockFetch([
      tokenRoute('tok-1'),
      {
        match: (url) => url.endsWith('/v1/notifications/verify-webhook-signature'),
        status: 200,
        json: { verification_status: 'FAILURE' },
      },
    ]);
    const handlerFail = createHandler({
      config: loadConfig({}),
      checkout: makeClient(fetchFail, { webhookId: 'WH-1' }),
    });
    const resFail = await callHandler(handlerFail, 'POST', '/api/webhooks/paypal', {
      body: CAPTURE_EVENT,
      headers: WEBHOOK_HEADERS,
    });
    assert.equal(resFail.status, 400);
    assert.equal(JSON.parse(resFail.body).error, 'invalid_webhook_signature');

    const fetchOk = mockFetch([
      tokenRoute('tok-1'),
      {
        match: (url) => url.endsWith('/v1/notifications/verify-webhook-signature'),
        status: 200,
        json: { verification_status: 'SUCCESS' },
      },
    ]);
    const handlerOk = createHandler({
      config: loadConfig({}),
      checkout: makeClient(fetchOk, { webhookId: 'WH-1' }),
    });
    const resOk = await callHandler(handlerOk, 'POST', '/api/webhooks/paypal', {
      body: CAPTURE_EVENT,
      headers: WEBHOOK_HEADERS,
    });
    assert.equal(resOk.status, 200);
    assert.equal(JSON.parse(resOk.body).received, true);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log('Failures:\n' + failures.map((f) => ' - ' + f).join('\n'));
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
