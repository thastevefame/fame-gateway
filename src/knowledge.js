'use strict';

/**
 * OMEGA AI knowledge base — frozen integration facts (28 nov. 2026).
 *
 * Source of truth: ~/workspace/relais/omega-knowledge-source-2026-11-28.md
 * (Grok + Gemini + Rio, compiled 28 nov. 2026 at Steve's order).
 *
 * Rules (pattern-de-travail.md):
 *  - Every fact is tagged with its source AND its verification status.
 *  - Unverified figures (e.g. Grok's X prices) stay labelled as
 *    indicative — OMEGA must present them as "à confirmer", never as
 *    established facts. Never invent a figure.
 *  - No secrets, no prices of the apps here (SUPPORT_FACTS in
 *    src/support.js stays the single source for prices/links) — this
 *    module only carries integration + gateway-state facts.
 *  - Nothing here is fetched live: the base is frozen code. Update it
 *    deliberately, with a new source + date, when a fact is verified.
 */

const KNOWLEDGE_VERSION = '2026-11-28';

// Human-readable source labels (used in the [tag] rendered for the model).
const SOURCE_LABELS = {
  'grok-2026-11-28': 'Grok, 28 nov. 2026',
  'gemini-2026-11-28': 'Gemini, 28 nov. 2026',
  'rio-verified': 'Vérifié par Rio, 28 nov. 2026',
};

const SOURCES = Object.keys(SOURCE_LABELS);
const STATUSES = ['verified', 'unverified'];

// One entry = one frozen fact. `keywords` are lowercase phrases matched
// (substring) against the lowercased user message to decide relevance.
// Keep them specific: a bare word like "prix" would match every pricing
// question, so X costs use "api x", "pay-per-use", "0,015", …
const KNOWLEDGE = [
  // ---- Meta / Messenger (état + création de l'app) ----
  {
    id: 'meta-state',
    topic: 'meta',
    source: 'rio-verified',
    status: 'verified',
    keywords: ['meta', 'developers', 'app relay', 'création', 'créer une app', 'no apps'],
    text:
      'État Meta (28 nov. 2026) : compte Meta for Developers vérifié ' +
      '(thastevefame@gmail.com, rôle Owner/founder). AUCUNE app n’existe sous ce compte ' +
      '(« No apps yet »). La création de l’app « Relay » (type Business, cas d’usage ' +
      'Messenger, portefeuille The Fame Corporation) est bloquée au dialogue ' +
      '« Please re-enter your password » — le mot de passe Facebook enregistré est refusé.',
  },
  {
    id: 'meta-password-why',
    topic: 'meta',
    source: 'gemini-2026-11-28',
    status: 'unverified',
    keywords: ['mot de passe', 'password', 'refusé', 're-enter', 're-saisir'],
    text:
      'Pourquoi Meta refuse le mot de passe : un navigateur infonuagique (IP de centre ' +
      'de données, session fraîche sans historique ni cookies Facebook) est traité par ' +
      'Meta comme un accès à risque, qui peut rejeter même un mot de passe correct.',
  },
  {
    id: 'meta-password-fixes',
    topic: 'meta',
    source: 'gemini-2026-11-28',
    status: 'unverified',
    keywords: ['mot de passe', 'password', 'débloquer', 'refusé', 'compte meta'],
    text:
      'Correctifs (ordre Gemini) pour passer la confirmation de mot de passe Meta : ' +
      '1) après réinitialisation du mot de passe, attendre 2-3 min, ouvrir facebook.com ' +
      'dans le même navigateur, se déconnecter puis reconnecter manuellement en tapant ' +
      'le nouveau mot de passe (pas d’auto-remplissage) ; 2) approuver l’alerte de ' +
      'connexion dans l’Espace Comptes Meta (« C’était moi ») ou via la boîte ' +
      'thastevefame@gmail.com ; 3) recharger developers.facebook.com/apps (Ctrl+Shift+R) ' +
      'et relancer la création pour un jeton de session frais ; 4) repli : Steve crée ' +
      'l’app depuis son navigateur habituel (ou partage de connexion résidentiel), ' +
      'juste pour cliquer Créer + valider le mot de passe, configuration ensuite depuis ' +
      'le navigateur infonuagique.',
  },
  {
    id: 'meta-webhook-steps',
    topic: 'meta',
    source: 'gemini-2026-11-28',
    status: 'verified',
    keywords: ['webhook', 'messenger', 'app secret', 'verify token', 'jeton de vérification', 'callback', 'hub.challenge'],
    text:
      'Brancher Messenger après création de l’app (étapes conformes au code vérifié) : ' +
      '1) App Secret : Paramètres de l’app → Général → copier dans les secrets Fly.io ' +
      '(META_APP_SECRET) avec META_VERIFY_TOKEN — jamais en dur ; 2) webhook Messenger : ' +
      'URL https://fame-gateway.fly.dev/api/webhooks/meta + valeur exacte de ' +
      'META_VERIFY_TOKEN → Vérifier et enregistrer (la fermeture sans erreur confirme ' +
      'que le GET a renvoyé le hub.challenge) ; 3) Page « Steve Fame » ' +
      '(118880371309629) : Ajouter ou supprimer des Pages → sélectionner la Page → ' +
      'Générer un jeton → secret Fly META_PAGE_ACCESS_TOKEN ; 4) abonnements : cocher ' +
      'messages + messaging_postbacks ; message test depuis le compte de Steve vers la ' +
      'Page, puis vérifier les journaux fame-gateway (POST /api/webhooks/meta reçu, ' +
      'signature valide, HTTP 200).',
  },
  {
    id: 'meta-webhook-code',
    topic: 'meta',
    source: 'rio-verified',
    status: 'verified',
    keywords: ['webhook', 'meta', 'fame-gateway', 'challenge', 'signature', 'hub.'],
    text:
      'Comportement vérifié du webhook fame-gateway (lu dans le code) : GET ' +
      '/api/webhooks/meta renvoie le challenge seul (200) si hub.mode=subscribe + ' +
      'META_VERIFY_TOKEN non vide + jeton identique + challenge présent, sinon 403 ' +
      'meta_verify_failed ; POST exige META_APP_SECRET (sinon 500 webhook_not_configured), ' +
      'vérifie X-Hub-Signature-256 (HMAC SHA-256), journalise uniquement les métadonnées ' +
      '(object, pageId, timestamp — jamais le contenu des messages) et répond 200 ' +
      '{received:true}. LIMITATION ACTUELLE : le webhook ne fait que confirmer la ' +
      'réception — il ne stocke PAS encore les messages dans Relay et ne fait PAS encore ' +
      'répondre OMEGA AI.',
  },
  {
    id: 'meta-secrets',
    topic: 'meta',
    source: 'rio-verified',
    status: 'verified',
    keywords: ['secret', 'fly', 'meta_verify_token', 'meta_app_secret', 'meta_page_access_token', 'variable'],
    text:
      'Secrets requis sur Fly.io pour fame-gateway : META_VERIFY_TOKEN + META_APP_SECRET ' +
      '(+ META_PAGE_ACCESS_TOKEN après génération du jeton de Page). Valeurs jamais ' +
      'codées en dur, jamais exposées.',
  },
  {
    id: 'meta-page',
    topic: 'meta',
    source: 'rio-verified',
    status: 'verified',
    keywords: ['page', 'steve fame', 'instagram', 'autoriser', 'compte professionnel', '118880371309629'],
    text:
      'Page Facebook « Steve Fame » : ID 118880371309629. Page « The Fame Corporation » : ' +
      '1272909275903729. Instagram @thastevefame : compte professionnel. Prérequis ' +
      'Instagram à vérifier par Steve dans l’app : lien IG→Page et « Autoriser l’accès ' +
      'aux messages » (IG → Messages → Outils connectés).',
  },

  // ---- X (Grok — NON VÉRIFIÉ, à confirmer sur docs.x.com) ----
  {
    id: 'x-offer',
    topic: 'x',
    source: 'grok-2026-11-28',
    status: 'unverified',
    keywords: ['api x', 'x.com', 'basic', 'pay-per-use', 'developer', 'x chat', 'dm x', 'x dm'],
    text:
      'Offre API X (selon Grok — NON VÉRIFIÉ, à confirmer sur docs.x.com) : plus de plans ' +
      'Free / Basic (200 $) / Pro (5 000 $) pour les nouveaux développeurs ; X serait ' +
      'passé au pay-per-use (crédits prépayés dans la Developer Console). Compte ' +
      'développeur approuvé + une App dans un Project requis. DM classiques (non ' +
      'chiffrés) : endpoints DM v2 (/2/dm_*). Nouveau X Chat API (/2/chat/*, chiffré de ' +
      'bout en bout, lancé mi-2026, gratuit pour une durée limitée selon Grok).',
  },
  {
    id: 'x-webhook',
    topic: 'x',
    source: 'grok-2026-11-28',
    status: 'unverified',
    keywords: ['webhook', 'activity', 'temps réel', 'crc', 'challenge-response', 'dm_events'],
    text:
      'Webhook X temps réel (selon Grok — NON VÉRIFIÉ) : Account Activity API (AAA) encore ' +
      'supporté mais en dépréciation ; X Activity API (XAA) successeur recommandé. ' +
      'Événements DM (reçus, envoyés, typing, read receipts) livrés en temps réel sur ' +
      'webhook HTTPS. Polling GET /2/dm_events possible en complément (rétention 30 jours). ' +
      'Pay-per-use : 3 abonnements utilisateurs max + 1 webhook — suffisant pour 2 comptes.',
  },
  {
    id: 'x-steps',
    topic: 'x',
    source: 'grok-2026-11-28',
    status: 'unverified',
    keywords: ['oauth', 'pkce', 'console.x.com', 'developer.x.com', 'dm.read', 'dm.write', 'brancher x', 'connecter x'],
    text:
      'Étapes X (selon Grok — NON VÉRIFIÉ, procédure standard plausible) : console.x.com ' +
      '(ou developer.x.com) → accepter le Developer Agreement ; créer un Project puis ' +
      'une App dedans, noter API Key, API Secret, Client ID / Client Secret (OAuth 2.0), ' +
      'Bearer Token ; OAuth 2.0 (recommandé) : scopes dm.read, dm.write, users.read, ' +
      'tweet.read (+ media.write si pièces jointes) ; chaque compte (@ThaSteveFame et ' +
      '@R3RProduction) fait le flux OAuth 2.0 PKCE, stocker User Access Tokens + refresh ' +
      'tokens côté serveur ; webhook : endpoint HTTPS public ' +
      '(ex. https://fame-gateway.fly.dev/webhook/x), enregistrement via POST /2/webhooks, ' +
      'Challenge-Response Check (CRC : X envoie un GET avec crc_token, répondre avec un ' +
      'HMAC-SHA256), vérifier la signature des POST ; abonner chaque user_id au webhook. ' +
      'Endpoints DM v2 : GET /2/dm_events, GET /2/dm_conversations/with/:participant_id/dm_events, ' +
      'GET /2/dm_conversations/:dm_conversation_id/dm_events, POST ' +
      '/2/dm_conversations/with/:participant_id/messages, POST ' +
      '/2/dm_conversations/:dm_conversation_id/messages, POST /2/dm_conversations ' +
      '(groupe), DELETE /2/dm_events/:id. Corps d’envoi : { "text": "..." }.',
  },
  {
    id: 'x-costs',
    topic: 'x',
    source: 'grok-2026-11-28',
    status: 'unverified',
    keywords: ['api x', 'pay-per-use', '0,015', '0,010', 'dm envoy', 'rate limit', 'tarifs x', 'coût des dm'],
    text:
      'Coûts et limites X — TARIFS INDICATIFS (Grok, fin 2026 — NON VÉRIFIÉS, à confirmer ' +
      'sur docs.x.com) : envoyer un DM 0,015 $ par requête ; lire un DM event 0,010 $ par ' +
      'resource (0,001 $ en « owned read ») ; événements webhook dm.received 0,010 $, ' +
      'dm.sent / typing / read gratuits ; rate limits par utilisateur : envoi 15 req / ' +
      '15 min et 1 440 / 24 h, lecture GET /2/dm_events 15 req / 15 min ; limites compte X : ' +
      '500 DM envoyés / jour, message requests 7 (free) → 35 (Premium) → 75 (Premium+) → ' +
      '500 (Business) ; estimation Grok : quelques dizaines de dollars / mois max pour ' +
      '2 comptes, volume modéré.',
  },
  {
    id: 'x-connector',
    topic: 'x',
    source: 'rio-verified',
    status: 'verified',
    keywords: ['connecteur x', 'x dm'],
    text:
      'Connecteur X DM déjà écrit et testé hors ligne (26 nov., 76/76 tests) — restent ' +
      'l’app développeur X + clés + webhook, pas le connecteur à écrire.',
  },

  // ---- Relay / gateway (état vérifié) ----
  {
    id: 'gateway-state',
    topic: 'gateway',
    source: 'rio-verified',
    status: 'verified',
    keywords: ['oméga', 'omega', 'gateway', 'panne', 'surcharge', 'gemini', 'fame-gateway'],
    text:
      'État fame-gateway (https://fame-gateway.fly.dev) : en ligne. OMEGA AI en surcharge ' +
      'Gemini le 28 nov. 2026 (503 « high demand » + timeouts) — la panne est côté Google, ' +
      'pas la clé (clé « OMEGA AI » vérifiée OK dans AI Studio, projet fame-software) ; ' +
      're-test automatique prévu 28 nov. 18h00. Modèles : gemini-3.8-flash → ' +
      'gemini-3.5-flash-lite (repli sur 429 et sur 503).',
  },
  {
    id: 'relay-links',
    topic: 'relay',
    source: 'rio-verified',
    status: 'verified',
    keywords: ['lien', 'figma.site', 'portail', 'adresse'],
    text:
      'Relay® : https://front-sew-53158063.figma.site/ — boîte de réception unifiée ' +
      '(Messenger, X, WhatsApp, Telegram, SMS, Google Chat, courriel, Instagram DM). ' +
      'MarketPulse : https://media-cable-98495173.figma.site/ — Business Ultimum : ' +
      'https://lint-people-27599348.figma.site/ — Portail : ' +
      'https://thastevefame.github.io/famesoftware/ — Contact support : ' +
      'famesoftwaresupport@gmail.com.',
  },
];

function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Select the knowledge entries relevant to a message.
 * Score = number of matched keywords; best matches first, stable order
 * for ties; capped at `limit` (default 8). Returns [] when nothing matches.
 */
function selectKnowledge(text, { limit = 8 } = {}) {
  const hay = normalize(text);
  if (!hay) return [];
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 8;
  const scored = [];
  for (const entry of KNOWLEDGE) {
    let score = 0;
    for (const kw of entry.keywords) {
      if (kw && hay.includes(kw)) score += 1;
    }
    if (score > 0) scored.push({ entry, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, max).map(({ entry }) => entry);
}

/** One entry rendered for the model prompt, with its source + status tag. */
function formatEntry(entry) {
  const tag =
    entry.status === 'verified'
      ? '[vérifié — ' + SOURCE_LABELS[entry.source] + ']'
      : '[NON VÉRIFIÉ — ' + SOURCE_LABELS[entry.source] + ' : indicatif, à confirmer]';
  return '- ' + tag + ' ' + entry.text;
}

function formatKnowledge(entries) {
  return entries.map(formatEntry).join('\n');
}

// Standing instruction for the model, appended with every knowledge block.
const KNOWLEDGE_RULE =
  'RÈGLE CONNAISSANCES : les faits marqués [NON VÉRIFIÉ] doivent être présentés ' +
  'comme indicatifs et à confirmer (par exemple les tarifs X, à confirmer sur ' +
  'docs.x.com) — jamais comme des faits établis. Ne jamais inventer de chiffre.';

/**
 * Full knowledge block for a message ('' when nothing is relevant).
 * Used by omega.js (support tasks + research) and support.js (autoresponder).
 */
function knowledgeBlock(text, opts) {
  const entries = selectKnowledge(text, opts);
  if (entries.length === 0) return '';
  return (
    'BASE DE CONNAISSANCES — INTÉGRATIONS (faits figés, ' +
    KNOWLEDGE_VERSION +
    ') :\n' +
    formatKnowledge(entries) +
    '\n' +
    KNOWLEDGE_RULE
  );
}

module.exports = {
  KNOWLEDGE,
  KNOWLEDGE_VERSION,
  SOURCE_LABELS,
  SOURCES,
  STATUSES,
  KNOWLEDGE_RULE,
  selectKnowledge,
  formatKnowledge,
  formatEntry,
  knowledgeBlock,
};
