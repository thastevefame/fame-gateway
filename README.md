# fame-gateway — Backend central Fame Software

Backend central (Node.js, **zéro dépendance**) pour les 3 apps de Steve Fame :
**Relay®** (boîte de réception unifiée), **MarketPulse®** (trading, signaux OMEGA AI) et
**Business Ultimum®** (système d'exploitation pour président).

Il remplace `localStorage` par une base partagée (Supabase, voir `supabase-schema.sql`),
sert de **proxy papier uniquement** vers le connecteur Alpaca local, reçoit le **webhook
Meta** (Messenger, Page Steve Fame), résout les **rôles** (Owner gratuit à vie) et
centralise le **journal d'erreurs** (Auto-Debug).

> ⚠️ **PAPIER SEULEMENT** — ce gateway ne touche jamais un courtier réel.
> Le proxy Alpaca pointe vers le connecteur local (`ALPACA_LOCAL_URL`, port 3001),
> qui est lui-même codé en dur sur `paper-api.alpaca.markets`. Aucun ordre réel ne
> peut partir d'ici. Le passage au réel exigerait un changement de code explicite
> + un drapeau d'environnement, jamais un simple réglage.

## Démarrage rapide

```bash
cd ~/workspace/relais/fame-gateway
cp .env.example .env   # puis remplir les vraies valeurs (jamais dans git)
npm start              # écoute sur PORT (3000 par défaut)
```

Vérifier :

```bash
curl http://localhost:3000/api/health
```

## Variables d'environnement

| Variable | Obligatoire | Défaut | Rôle |
|---|---|---|---|
| `PORT` | non | `3000` | Port d'écoute |
| `OWNER_EMAILS` | **oui** | — | Emails Owner, séparés par des virgules, ex. `thastevefame@gmail.com,sfame1979@gmail.com`. **Jamais d'email codé en dur dans le code.** |
| `ALPACA_LOCAL_URL` | non | `http://127.0.0.1:3001` | URL du connecteur Alpaca papier local |
| `ALPACA_TIMEOUT_MS` | non | `10000` | Timeout (ms) du fetch amont du proxy Alpaca ; dépassement → `504 alpaca_timeout` (journalisé) |
| `META_VERIFY_TOKEN` | oui (webhook) | — | Jeton de vérification choisi pour le webhook Meta |
| `META_APP_SECRET` | oui (webhook) | — | Secret de l'app Meta Entreprise (signature HMAC SHA-256) |
| `GEMINI_API_KEY` | oui (OMEGA AI) | — | Clé API Gemini (Google AI Studio, gratuite) — **serveur uniquement, jamais dans le frontend, jamais loguée**. Sans elle, `/api/omega/ask` renvoie `503 omega_unavailable` et les apps affichent leur mode simulé. |
| `OMEGA_TIMEOUT_MS` | non | `8000` | Timeout (ms) par appel Gemini ; dépassement → `504 omega_timeout` |
| `SUPABASE_URL` | plus tard | — | URL du projet Supabase (base partagée, Phase B) |
| `SUPABASE_SERVICE_ROLE_KEY` | plus tard | — | Clé service Supabase — **serveur uniquement, jamais dans le frontend** |

`.env` est ignoré par git (voir `.gitignore`). Aucune clé n'est jamais écrite dans
un fichier, un log ou une réponse HTTP. Les emails ne sont journalisés que masqués
(`t***@gmail.com`).

## Endpoints

### `GET /api/health`

```bash
curl http://localhost:3000/api/health
# {"status":"ok","service":"fame-gateway","paperOnly":true,"uptimeSeconds":123,"timestamp":"..."}
```

**Durcissement (27 nov. 2026) :** toutes les réponses JSON portent `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store` ; chaque IP est limitée à 120 requêtes/min (`429 rate_limited` + `Retry-After`) ; le proxy Alpaca met en cache les GET 2xx pendant 5 s (clé méthode + chemin + requête, jamais les erreurs ni POST/DELETE).

### `POST /api/session/role` — résolution du rôle

Owner si `assignedRole` vaut `Owner` **OU** si l'email figure dans `OWNER_EMAILS`.
Sinon : rôle assigné (`Admin`, `President`, `Member`) ou `Member` par défaut.
Owner = `lifetimeFree: true`, `paywall: false`. Tout autre rôle = paywall actif.

```bash
curl -X POST http://localhost:3000/api/session/role \
  -H 'Content-Type: application/json' \
  -d '{"email":"thastevefame@gmail.com","assignedRole":"Member"}'
# {"role":"Owner","lifetimeFree":true,"paywall":false}

curl -X POST http://localhost:3000/api/session/role \
  -H 'Content-Type: application/json' \
  -d '{"email":"fan@example.com"}'
# {"role":"Member","lifetimeFree":false,"paywall":true}
```

### Proxy Alpaca papier — `/api/alpaca/*`

Transfère méthode, corps et requête vers le connecteur local et renvoie le statut
+ JSON amont. `502 {"error":"alpaca_unreachable"}` si le connecteur est arrêté.

```bash
# Santé du connecteur
curl http://localhost:3000/api/alpaca/health
# Compte papier
curl http://localhost:3000/api/alpaca/account
# Positions papier
curl http://localhost:3000/api/alpaca/positions
# Ordres ouverts
curl http://localhost:3000/api/alpaca/orders
# Ordre manuel (marché) — PAPIER SEULEMENT
curl -X POST http://localhost:3000/api/alpaca/orders \
  -H 'Content-Type: application/json' \
  -d '{"symbol":"NVDA","qty":1,"side":"buy","type":"market"}'
# Annuler un ordre
curl -X DELETE http://localhost:3000/api/alpaca/orders/<id>
# Mode Auto OMEGA AI (interrupteur)
curl http://localhost:3000/api/alpaca/auto/status
curl -X POST http://localhost:3000/api/alpaca/auto/enable
curl -X POST http://localhost:3000/api/alpaca/auto/disable
```

### Webhook Meta (Messenger — Relay) — `/api/webhooks/meta`

**Vérification (GET, appelée par Meta à l'abonnement) :**

```bash
curl 'http://localhost:3000/api/webhooks/meta?hub.mode=subscribe&hub.verify_token=<META_VERIFY_TOKEN>&hub.challenge=12345'
# renvoie 12345 en texte brut si le jeton est bon, sinon 403
```

**Réception (POST, signée HMAC SHA-256 avec `META_APP_SECRET`) :**

```bash
BODY='{"object":"page","entry":[{"id":"118880371309629","time":123}]}'
SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$META_APP_SECRET" | cut -d' ' -f2)"
curl -X POST http://localhost:3000/api/webhooks/meta \
  -H "X-Hub-Signature-256: $SIG" -H 'Content-Type: application/json' \
  -d "$BODY"
# {"received":true}  — 401 si la signature est mauvaise, 500 si le secret n'est pas configuré
```

Seuls le type d'événement, l'ID de page et l'horodatage sont journalisés — jamais
le contenu des messages, jamais les jetons.

### OMEGA AI® — `/api/omega/ask` (moteur Gemini)

```bash
curl -X POST http://localhost:3000/api/omega/ask \
  -H 'Content-Type: application/json' \
  -d '{"app":"marketpulse","task":"prediction","input":"NVDA, RSI 62, volume en hausse."}'
# {"answer":"Signal haussier... Pas un conseil financier.","confidence":82,
#  "model":"gemini-2.5-flash","cached":false,"latencyMs":1243}
```

- `app` : `relay` (copilote de triage), `marketpulse` (prédictions) ou
  `business_ultimum` (briefs de décision A/B/C). `task` et `input` non vides,
  sinon `400 invalid_omega_request`.
- **Cascade de modèles** : `gemini-2.5-flash`, puis `gemini-2.5-flash-lite`
  sur 429 (un seul repli) ; si les deux sont en quota → `502 omega_rate_limited`.
- **Cache en mémoire** : 60 s pour les prédictions MarketPulse, 300 s pour les
  autres apps ; les erreurs ne sont jamais mises en cache. **Coalescing** : deux
  appels identiques en vol partagent un seul fetch.
- **MarketPulse** : la réponse est rejetée (`502 omega_invalid_response`) si
  aucune confiance 0–100 n'est extraite ; la mention « Pas un conseil financier »
  est ajoutée d'office si le modèle l'a oubliée.
- **Cibles de latence** (spec `../omega-ai-spec.md`) : réponse complète < 5 s,
  prédiction en cache < 3 s, réponse servie depuis le cache < 100 ms.
- Sans clé configurée : `503 omega_unavailable`. Timeout par appel :
  `504 omega_timeout`. La route passe par le rate limit (120/min) et les
  headers de sécurité existants. La clé n'est envoyée que dans le header
  `x-goog-api-key`, jamais dans l'URL, jamais dans les logs, jamais dans une réponse.

### `GET /api/debug/errors` — journal d'erreurs centralisé (Auto-Debug)

```bash
curl http://localhost:3000/api/debug/errors
# {"errors":[{"method":"GET","path":"/nope","status":404,"message":"not_found","timestamp":"..."}]}
```

Dernières 50 erreurs en mémoire (méthode, chemin, statut, message — aucune valeur
secrète).

## Comment les 3 frontends Figma appellent le gateway

Dans chaque app Figma Make, définir **une seule** variable d'environnement :

```
BASE_API_URL=https://<ton-domaine-render-ou-fly>/api
```

Puis appeler, par exemple (MarketPulse) :

```js
fetch(`${BASE_API_URL}/alpaca/account`)          // compte papier
fetch(`${BASE_API_URL}/alpaca/orders`, { method: 'POST', body: ... })
fetch(`${BASE_API_URL}/alpaca/auto/status`)       // état de l'interrupteur auto
fetch(`${BASE_API_URL}/session/role`, { method: 'POST',
  body: JSON.stringify({ email, assignedRole }) }) // rôle + paywall
fetch(`${BASE_API_URL}/omega/ask`, { method: 'POST',
  body: JSON.stringify({ app: 'relay', task: 'triage', input }) }) // OMEGA AI
```

**Règle d'or : aucune clé API dans le frontend.** Le frontend n'envoie que l'email
+ le rôle assigné ; les secrets (Alpaca, Meta, Supabase service) restent côté serveur.

## Déploiement

### Render (gratuit pour démarrer)

1. Pousser ce dossier dans un dépôt Git (GitHub/GitLab).
2. Render → **New → Web Service** → choisir le dépôt, branche `main`.
3. Runtime **Node**, Build Command `npm install`, Start Command `npm start`.
4. Plan **Free** (le service s'endort après inactivité — la première requête
   prend ~30 s à le réveiller ; passer au Starter ~7 $ US/mois si la veille à froid gêne).
5. **Environment → Environment Variables** : ajouter `OWNER_EMAILS`,
   `ALPACA_LOCAL_URL` (voir note ci-dessous), `META_VERIFY_TOKEN`, `META_APP_SECRET`.
6. Noter l'URL publique, ex. `https://fame-gateway.onrender.com` → c'est le
   `BASE_API_URL` des apps Figma (+ `/api`).
7. Dans Meta for Developers, définir l'URL du webhook :
   `https://fame-gateway.onrender.com/api/webhooks/meta`.

> ⚠️ **Alpaca sur Render :** le connecteur Alpaca papier tourne en **local**
> (port 3001). Sur Render, il faut le déployer **comme second service** (même
> dépôt, dossier `../alpaca-paper-connector`, `npm start`, port 3001) et mettre
> `ALPACA_LOCAL_URL` à son URL interne/publique. Tant que le connecteur n'est
> pas déployé, le proxy renvoie `502 alpaca_unreachable` — c'est normal et sans danger.

### Fly.io (free allowance)

1. Installer `flyctl` et se connecter : `fly auth login`.
2. Dans ce dossier : `fly launch --no-deploy` (choisir une app, région `yul`
   — Montréal — de préférence).
3. Définir les secrets (jamais dans le code) :
   ```bash
   fly secrets set OWNER_EMAILS="thastevefame@gmail.com" \
     META_VERIFY_TOKEN="..." META_APP_SECRET="..." \
     ALPACA_LOCAL_URL="https://<url-connecteur-alpaca>"
   ```
4. `fly deploy` — l'app écoute sur `PORT` (Fly injecte `PORT` automatiquement).
5. URL publique : `https://<nom-app>.fly.dev` → `BASE_API_URL` des apps Figma.

## Tests

```bash
npm test    # tests hors-ligne : fetch simulé, valeurs factices, aucun appel réseau
npm run check  # node --check sur tous les fichiers
```

Couverture : résolution des rôles (Owner via env, via assignedRole, Member par
défaut, insensibilité à la casse), construction du chemin proxy Alpaca + 502 si
injoignable, vérification Meta GET (bon/mauvais jeton), signature POST (bonne /
mauvaise / absente / secret manquant), endpoint health, tampon d'erreurs (plafond 50),
OMEGA AI : cascade 429 Flash → Lite, cache (hit / clé distincte / TTL expiré),
coalescing, timeout 504, 503 sans clé, 400 app/tâche/entrée invalides, contrat
MarketPulse (confiance 0–100 + « Pas un conseil financier », rejet sans confiance),
erreurs jamais mises en cache, headers de sécurité, clé jamais dans une réponse ni un log.

## Base partagée (Supabase) — à venir

Schéma SQL : `supabase-schema.sql` (tables `organizations`, `users`,
`access_grants`, `initiatives`, `decisions`, `messages`, `predictions`,
`audit_logs`, `app_errors`, `app_versions`). À appliquer dans le SQL Editor de
Supabase — **ne pas exécuter ailleurs, ne pas commiter de clés**.
