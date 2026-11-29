'use strict';

/**
 * OMEGA AI capability matrix — honest status of every feature, as data.
 *
 * The app reads this (GET /api/omega/capabilities) and shows each feature
 * with its REAL state instead of a fake "coming soon" or a simulated
 * result. Statuses: 'live' (works now), 'deploying' (code ready, deploy
 * in progress), 'demo' (real but limited, labelled as such), 'local'
 * (lives in the app's localStorage, not on the server), 'unavailable'
 * (impossible for free — with the reason and the closest alternative),
 * 'manual' (handled outside the server, e.g. PayPal.me).
 *
 * Nothing here is a promise: when a provider changes, this file is the
 * single place to update, and the app follows automatically.
 */

const CAPABILITIES = {
  ask: {
    status: 'live',
    label: 'Ask OMEGA — questions et réponses',
    detail: 'Gemini (flash → flash-lite) via /api/omega/ask. Réponses réelles, sources citées en mode recherche.',
    endpoint: 'POST /api/omega/ask',
  },
  image: {
    status: 'live',
    label: 'Images JPG',
    detail: 'Pollinations (gratuit, sans clé). Déployé et vérifié en direct sur Fly (v10, 2026-11-29). Les images gratuites portent un petit filigrane « pollinations.ai ».',
    endpoint: 'POST /api/omega/image/generate',
  },
  voice: {
    status: 'live',
    label: 'Voix — synthèse vocale (MP3)',
    detail: 'Google Translate TTS (gratuit, sans clé). Textes de 200 caractères max, une voix par langue. Les 6 voix de la bibliothèque sont des voix simulées mappées sur 4 langues.',
    endpoint: 'POST /api/omega/voice/synthesize',
  },
  songs: {
    status: 'demo',
    label: 'Chansons — instrumental démo (WAV)',
    detail: 'Instrumental composé localement, sans voix. Les paroles viennent d\'Ask OMEGA. Le chant IA réel (Suno/Udio) est payant et n\'est pas branché.',
    endpoint: 'POST /api/omega/song/compose',
  },
  video: {
    status: 'unavailable',
    label: 'Vidéos MP4',
    detail: 'Aucun fournisseur gratuit ne génère de vidéo MP4 côté serveur (Runway, Veo, Kling, Pika sont tous payants).',
    alternative: 'Dans l\'app : animation canvas + enregistrement MediaRecorder (WebM) côté client, ou diaporama à partir des images générées.',
    endpoint: null,
  },
  credits: {
    status: 'local',
    label: 'Crédits et paliers gratuits',
    detail: 'Compteurs dans le localStorage de l\'app (le serveur redémarre toutes les ~5 min, sa mémoire est volatile). Le serveur calcule les prix ; l\'app garde les compteurs.',
    endpoint: 'POST /api/omega/credits/quote',
  },
  accounts: {
    status: 'local',
    label: 'Comptes clients',
    detail: 'Compte local dans l\'app (email + mot de passe, localStorage). Rôle vérifié par /api/session/role (Owner = gratuit à vie). Pas de Supabase, pas de base de données.',
    endpoint: 'POST /api/session/role',
  },
  evaluations: {
    status: 'live',
    label: 'Évaluations de produits',
    detail: 'Estimations OMEGA AI (Gemini) pour les 8 produits, format JSON strict, cache 10 min. Toujours « non vérifiée », jamais un prix de vente.',
    endpoint: 'POST /api/omega/evaluate',
  },
  payments: {
    status: 'manual',
    label: 'Paiements',
    detail: 'PayPal.me/thastevefame uniquement. Aucun traitement de carte côté serveur, aucune facturation automatique.',
    endpoint: null,
  },
};

const STATUSES = ['live', 'deploying', 'demo', 'local', 'unavailable', 'manual'];

function getCapabilities() {
  const out = {};
  for (const [key, value] of Object.entries(CAPABILITIES)) {
    out[key] = { ...value };
  }
  return out;
}

function statusOf(name) {
  if (typeof name !== 'string') return null;
  const entry = CAPABILITIES[name];
  return entry ? { ...entry } : null;
}

module.exports = { CAPABILITIES, STATUSES, getCapabilities, statusOf };
