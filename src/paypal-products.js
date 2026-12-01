'use strict';

/**
 * Boîte PayPal — table des prix gelés, côté serveur (spec
 * paypal-box-6-apps-spec-2026-11-30.md §3 + §5.2).
 *
 * C'est la SEULE source de vérité des montants et des devises pour le
 * gateway : le client (navigateur) n'envoie jamais un montant, il
 * n'envoie que { app, product } ou { app, plan }. Un montant venu du
 * navigateur est rejeté (400 amount_not_accepted).
 *
 * Prix gelés (décidés par Steve, jamais modifiés sans lui). Sources :
 * apps-vivantes-6-omega-ai-spec-2026-11-30.md (Relay §88, MarketPulse
 * §119, WB1 §189), business-ultimum-spec-gemini.md:153-154 + bu-omega-
 * chat-spec-2026-11-30.md:37 (BU), bunkers-os-spec-2026-11-29.md:41,79
 * (Bunkers OS), MEMORY.md:37 (OMEGA AI), wb1-prix-marches-mondiaux-
 * 2026-11-29.md (WB1).
 *
 * Devise — point ouvert n° 1 de la spec : BU et Bunkers OS sont
 * confirmés en USD ; MarketPulse confirmé USD par Steve le 1er déc.
 * 02h58 (« USD », « Afficher en usd seulement ») ; Relay confirmé USD
 * par Steve le 1er déc. 03h37 (« USD »). OMEGA AI et WB1 sont marqués
 * currency: null (À CONFIRMER par Steve) : le
 * gateway REFUSE de créer une commande ou un abonnement pour un
 * produit sans devise confirmée (400 product_currency_unconfirmed).
 * Ne jamais inventer une devise.
 *
 * Exclus de la table (documenté, pas oublié) :
 *  - Carte WB1 Unified Digital (0 $/an) : gratuite, aucun paiement
 *    possible ni nécessaire — elle n'a rien à faire dans un checkout.
 *  - Facturation à l'usage OMEGA AI (0,09 $/min chansons, 0,99 $/min
 *    vidéo) : hors boîte v1 (point ouvert n° 4 de la spec).
 *  - Plans gratuits (Relay Free, MarketPulse Free, bêta 100 places,
 *    Owner gratuit à vie) : rien à vendre, rien à facturer.
 *
 * Abonnements : le montant n'est jamais envoyé à PayPal par le
 * gateway — c'est le plan de facturation PayPal (paypal_plan_id) qui
 * définit le prélèvement. `price` est le tarif affiché (mensuel, ou
 * annuel pour les plans annuels) ; `plan_env_var` est le nom de la
 * variable d'environnement qui porte l'identifiant du plan PayPal
 * (PAYPAL_PLAN_<APP>_<PLAN>, secret Fly, jamais codé en dur).
 * Cartes WB1 annuelles : achat unique par défaut (spec §3.6 — Steve
 * tranche entre achat unique et abonnement annuel, point ouvert n° 2).
 */

// URL de retour / d'annulation des abonnements : la page de l'app
// figma.site concernée (spec §1.1). PayPal ajoute ses propres
// paramètres (subscription_id, ba_token) à l'URL de retour.
const APP_URLS = {
  wb1: 'https://manga-audio-93118863.figma.site/',
  relay: 'https://front-sew-53158063.figma.site/',
  marketpulse: 'https://media-cable-98495173.figma.site/',
  business_ultimum: 'https://lint-people-27599348.figma.site/',
  omega_ai: 'https://cot-tacky-45821241.figma.site/',
  bunkers_os: 'https://icing-spice-70773848.figma.site/',
};

// currency: 'USD' confirmé, null = À CONFIRMER (refus de commande).
const PRODUCTS = [
  // --- Relay (USD confirmé par Steve, 1er déc. 03h37) ---
  { app: 'relay', product: 'solo_monthly', name: 'Relay Solo', type: 'subscription', price: 4.99, currency: 'USD', billing_period: 'monthly', plan_env_var: 'PAYPAL_PLAN_RELAY_SOLO_MONTHLY' },
  { app: 'relay', product: 'solo_annual', name: 'Relay Solo (annuel)', type: 'subscription', price: 3.99, currency: 'USD', billing_period: 'annual', plan_env_var: 'PAYPAL_PLAN_RELAY_SOLO_ANNUAL' },
  { app: 'relay', product: 'pro_monthly', name: 'Relay Pro', type: 'subscription', price: 9.99, currency: 'USD', billing_period: 'monthly', plan_env_var: 'PAYPAL_PLAN_RELAY_PRO_MONTHLY' },
  { app: 'relay', product: 'pro_annual', name: 'Relay Pro (annuel)', type: 'subscription', price: 7.99, currency: 'USD', billing_period: 'annual', plan_env_var: 'PAYPAL_PLAN_RELAY_PRO_ANNUAL' },
  { app: 'relay', product: 'team_monthly', name: 'Relay Team', type: 'subscription', price: 19.50, currency: 'USD', billing_period: 'monthly', plan_env_var: 'PAYPAL_PLAN_RELAY_TEAM_MONTHLY' },
  { app: 'relay', product: 'team_annual', name: 'Relay Team (annuel)', type: 'subscription', price: 15.50, currency: 'USD', billing_period: 'annual', plan_env_var: 'PAYPAL_PLAN_RELAY_TEAM_ANNUAL' },
  { app: 'relay', product: 'founder_solo', name: 'Relay Fondatrice Solo (à vie)', type: 'one_time', price: 74.50, currency: 'USD' },
  { app: 'relay', product: 'founder_pro', name: 'Relay Fondatrice Pro (à vie)', type: 'one_time', price: 124.50, currency: 'USD' },

  // --- MarketPulse (USD confirmé par Steve, 1er déc. 02h58) ---
  { app: 'marketpulse', product: 'premium_monthly', name: 'MarketPulse Premium', type: 'subscription', price: 14.50, currency: 'USD', billing_period: 'monthly', plan_env_var: 'PAYPAL_PLAN_MARKETPULSE_PREMIUM_MONTHLY' },
  { app: 'marketpulse', product: 'premium_annual', name: 'MarketPulse Premium (annuel)', type: 'subscription', price: 9.50, currency: 'USD', billing_period: 'annual', plan_env_var: 'PAYPAL_PLAN_MARKETPULSE_PREMIUM_ANNUAL' },
  { app: 'marketpulse', product: 'business_monthly', name: 'MarketPulse Business', type: 'subscription', price: 39.50, currency: 'USD', billing_period: 'monthly', plan_env_var: 'PAYPAL_PLAN_MARKETPULSE_BUSINESS_MONTHLY' },
  { app: 'marketpulse', product: 'business_annual', name: 'MarketPulse Business (annuel)', type: 'subscription', price: 29.50, currency: 'USD', billing_period: 'annual', plan_env_var: 'PAYPAL_PLAN_MARKETPULSE_BUSINESS_ANNUAL' },
  { app: 'marketpulse', product: 'founder_premium', name: 'MarketPulse Fondateur Premium (à vie)', type: 'one_time', price: 299.50, currency: 'USD' },
  { app: 'marketpulse', product: 'founder_business', name: 'MarketPulse Fondateur Business (à vie)', type: 'one_time', price: 999.50, currency: 'USD' },

  // --- Business Ultimum (USD confirmé) ---
  { app: 'business_ultimum', product: 'executive_monthly', name: 'Business Ultimum Executive', type: 'subscription', price: 149, currency: 'USD', billing_period: 'monthly', plan_env_var: 'PAYPAL_PLAN_BUSINESS_ULTIMUM_EXECUTIVE_MONTHLY' },
  { app: 'business_ultimum', product: 'executive_annual', name: 'Business Ultimum Executive (annuel)', type: 'subscription', price: 1490, currency: 'USD', billing_period: 'annual', plan_env_var: 'PAYPAL_PLAN_BUSINESS_ULTIMUM_EXECUTIVE_ANNUAL' },
  { app: 'business_ultimum', product: 'enterprise_monthly', name: 'Business Ultimum Enterprise', type: 'subscription', price: 499, currency: 'USD', billing_period: 'monthly', plan_env_var: 'PAYPAL_PLAN_BUSINESS_ULTIMUM_ENTERPRISE_MONTHLY' },
  { app: 'business_ultimum', product: 'enterprise_annual', name: 'Business Ultimum Enterprise (annuel)', type: 'subscription', price: 4990, currency: 'USD', billing_period: 'annual', plan_env_var: 'PAYPAL_PLAN_BUSINESS_ULTIMUM_ENTERPRISE_ANNUAL' },

  // --- OMEGA AI (devise À CONFIRMER ; usage hors boîte v1) ---
  { app: 'omega_ai', product: 'pro_monthly', name: 'OMEGA AI Pro', type: 'subscription', price: 1.99, currency: null, billing_period: 'monthly', plan_env_var: 'PAYPAL_PLAN_OMEGA_AI_PRO_MONTHLY' },

  // --- Bunkers OS (USD confirmé) ---
  { app: 'bunkers_os', product: 'lifetime', name: 'Bunkers OS — Licence à vie', type: 'one_time', price: 500, currency: 'USD' },

  // --- WB1 (devise : USD — plans PayPal créés en USD le 1er déc. 2026, grille WB1 en USD) ---
  { app: 'wb1', product: 'personnel_monthly', name: 'WB1 Personnel', type: 'subscription', price: 4.99, currency: 'USD', billing_period: 'monthly', plan_env_var: 'PAYPAL_PLAN_WB1_PERSONNEL_MONTHLY' },
  { app: 'wb1', product: 'entreprise_monthly', name: 'WB1 Entreprise', type: 'subscription', price: 19.99, currency: 'USD', billing_period: 'monthly', plan_env_var: 'PAYPAL_PLAN_WB1_ENTREPRISE_MONTHLY' },
  { app: 'wb1', product: 'premium_monthly', name: 'WB1 Premium', type: 'subscription', price: 24.99, currency: 'USD', billing_period: 'monthly', plan_env_var: 'PAYPAL_PLAN_WB1_PREMIUM_MONTHLY' },
  { app: 'wb1', product: 'card_virtual_passport', name: 'WB1 Carte Virtual Passport (annuelle)', type: 'one_time', price: 9.99, currency: 'USD' },
  { app: 'wb1', product: 'card_blue_proconnect', name: 'WB1 Carte Blue ProConnect (annuelle)', type: 'one_time', price: 49.99, currency: 'USD' },
  { app: 'wb1', product: 'card_quantum_green', name: 'WB1 Carte Quantum Green (annuelle)', type: 'one_time', price: 99.99, currency: 'USD' },
  { app: 'wb1', product: 'card_digital_black', name: 'WB1 Carte Digital Black métal (annuelle)', type: 'one_time', price: 199.99, currency: 'USD' },
];

function getProduct(app, product) {
  if (typeof app !== 'string' || typeof product !== 'string') return null;
  return PRODUCTS.find((p) => p.app === app && p.product === product) || null;
}

function listProducts(app) {
  if (typeof app !== 'string') return [];
  return PRODUCTS.filter((p) => p.app === app);
}

// Montant PayPal : chaîne décimale à 2 décimales ("500.00").
function formatAmount(price) {
  return Number(price).toFixed(2);
}

module.exports = { APP_URLS, PRODUCTS, getProduct, listProducts, formatAmount };
