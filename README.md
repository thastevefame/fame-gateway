# fame-gateway — Backend central Fame Software

Backend central (Node.js, **zéro dépendance**) pour les 3 apps de Steve Fame :
**Relay®** (boîte de réception unifiée), **MarketPulse®** (trading, signaux OMEGA AI) et
**Business Ultimum®** (système d'exploitation pour président).

Il remplace `localStorage` par une base partagée (Supabase, voir `supabase-schema.sql`),
sert de **proxy papier uniquement** vers le connecteur Alpaca local (actions US) et
vers le connecteur NDAX (crypto, CAD), reçoit le **webhook
Meta** (Messenger, Page Steve Fame), résout les **rôles** (Owner gratuit à vie) et
centralise le **journal d'erreurs** (Auto-Debug).

> ⚠️ **PAPIER SEULEMENT** — ce gateway ne touche jamais un courtier réel.
> Le proxy Alpaca pointe vers le connecteur local (`ALPACA_LOCAL_URL`, port 3001),
> qui est lui-même codé en dur sur `paper-api.alpaca.markets`. Le proxy NDAX
> pointe vers le connecteur NDAX (`NDAX_LOCAL_URL`, port 3002, ou `NDAX_BASE_URL`
> en production), lui-même en papier par défaut avec un double verrou pour le
> live. Aucun ordre réel ne peut partir d'ici. Le passage au réel exigerait un
> changement de code explicite + un drapeau d'environnement, jamais un simple
> réglage. **Le gateway ne détient aucune clé NDAX** (les secrets vivent dans le
> connecteur, saisis par Steve dans le tableau de bord Fly) et ne transmet aucun
> header d'authentification vers les connecteurs.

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
| `NDAX_LOCAL_URL` | non | `http://127.0.0.1:3002` | URL du connecteur NDAX papier local (écran Acheter/Vendre de MarketPulse) |
| `NDAX_BASE_URL` | non | — (utilise `NDAX_LOCAL_URL`) | URL publique du connecteur NDAX en production, ex. `https://ndax-connector.fly.dev` — **prime sur `NDAX_LOCAL_URL` quand elle est définie** |
| `NDAX_TIMEOUT_MS` | non | `10000` | Timeout (ms) du fetch amont du proxy NDAX ; dépassement → `504 ndax_timeout` (journalisé) |
| `PAYPAL_CLIENT_ID` | oui (WB1) | — | Client ID de l'app PayPal Developer « WB1 » (Live) — **secret Fly, jamais dans le code**. Sans lui, `/api/wb1/paypal-balance` renvoie `503 paypal_credentials_missing` (mode manuel). |
| `PAYPAL_CLIENT_SECRET` | oui (WB1) | — | Secret de l'app PayPal Developer « WB1 » (Live) — **secret Fly, jamais dans le code, jamais logué**. |
| `PAYPAL_ENV` | non | `live` | `live` (api-m.paypal.com) ou `sandbox` (api-m.sandbox.paypal.com). |
| `PAYPAL_TIMEOUT_MS` | non | `10000` | Timeout (ms) des appels PayPal (token + soldes) ; dépassement → `502 paypal_unavailable`. |
| `PAYPAL_BALANCE_CACHE_MS` | non | `900000` (15 min) | Cache serveur du solde lu (PayPal rafraîchit ses soldes jusqu'à 3 h — un cache plus long ne sert à rien). |
| `PAYPAL_PLAN_<APP>_<PLAN>` | oui (1 par abonnement vendu) | — | Identifiant du plan de facturation PayPal de l'abonnement, ex. `PAYPAL_PLAN_BUSINESS_ULTIMUM_EXECUTIVE_MONTHLY` — **secret Fly, jamais dans le code**. Sans lui, la création de l'abonnement renvoie `400 plan_not_configured`. |
| `PAYPAL_WEBHOOK_ID` | oui (webhook) | — | ID du webhook PayPal (URL `https://fame-gateway.fly.dev/api/webhooks/paypal`) — **secret Fly**. Sans lui, `POST /api/webhooks/paypal` renvoie `503 webhook_not_configured` (jamais accepté à l'aveugle). |
| `META_VERIFY_TOKEN` | oui (webhook) | — | Jeton de vérification choisi pour le webhook Meta |
| `META_APP_SECRET` | oui (webhook) | — | Secret de l'app Meta Entreprise (signature HMAC SHA-256) |
| `GEMINI_API_KEY` | oui (OMEGA AI) | — | Clé API Gemini (Google AI Studio, gratuite) — **serveur uniquement, jamais dans le frontend, jamais loguée**. Sans elle, `/api/omega/ask` renvoie `503 omega_unavailable` et les apps affichent leur mode simulé. |
| `OMEGA_TIMEOUT_MS` | non | `15000` | Timeout (ms) par appel Gemini (15 s par modèle, repli sur timeout, pire cas 2 x 15 s) ; dépassement des deux modèles → `504 omega_timeout` |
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

**Durcissement (27 nov. 2026) :** toutes les réponses JSON portent `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store` ; chaque IP est limitée à 120 requêtes/min (`429 rate_limited` + `Retry-After`) ; les proxys Alpaca et NDAX mettent en cache les GET 2xx pendant 5 s (clé méthode + chemin + requête, jamais les erreurs ni POST/DELETE).

### `GET /api/wb1/paypal-balance` — solde PayPal réel de WB1 (lecture seule)

Lit le solde disponible du compte PayPal de Steve (PayPal.me/thastevefame, seul compte de stockage de WB1) via l'API PayPal Reporting (`GET /v1/reporting/balances`, devise CAD). L'app WB1 l'appelle pour corriger son solde réel affiché (auto-correction des soldes) : à l'ouverture, toutes les 60 min, et sur demande dans le chat (« corrige les soldes », « vérifie le solde »).

```bash
curl https://fame-gateway.fly.dev/api/wb1/paypal-balance
# {"balance_cad":2.30,"available_cad":2.30,"withheld_cad":0,"currency":"CAD","as_of_time":"2026-11-30T22:47:00Z","last_refresh_time":"2026-11-30T22:47:00Z","source":"PayPal Reporting API","fetched_at":"...","mode":"auto","cached":false}
```

`balance_cad` = solde disponible (net, après frais PayPal). `as_of_time` est l'horodatage PayPal du solde — jamais présenté comme instantané (PayPal met jusqu'à 3 h à rafraîchir ses soldes). Sans identifiants PayPal Developer configurés : `503 {"error":"paypal_credentials_missing","mode":"manual","message":"..."}` — l'app reste en mode manuel (le président déclare le solde). Identifiants invalides : `502 paypal_auth_failed`. Scope manquant dans l'app Developer : `502 paypal_forbidden`. PayPal injoignable : `502 paypal_unavailable`. Jamais un solde inventé, jamais un solde périmé présenté comme frais.

**Lecture seule, par construction :** aucun mouvement d'argent n'est possible par cet endpoint (ni paiement, ni retrait, ni Payouts — les Payouts exigent une approbation PayPal et ne sont pas branchés). Détail : `src/paypal.js`, `test/run-tests-paypal.js`, doc connecteur `~/workspace/custom-connectors/custom.paypal/CONNECTOR.md`.

### Boîte PayPal (6 apps) — `POST /api/paypal/*` + `POST /api/webhooks/paypal`

La boîte de paiement PayPal des 6 apps Fame Software (spec `~/workspace/relais/paypal-box-6-apps-spec-2026-11-30.md`, §5) : abonnements, licences à vie, accès fondateur, cartes WB1 annuelles — **toutes les méthodes de paiement possibles via PayPal** (solde PayPal, compte bancaire lié, Visa/Mastercard/Amex, carte invitée pour les achats uniques, Pay in 4 / Pay Monthly si PayPal les propose). Le SDK JavaScript v6 côté app n'affiche que ce que PayPal propose — la boîte ne filtre rien, ne promet rien.

| Endpoint | Usage |
|---|---|
| `POST /api/paypal/client-token` | Jeton navigateur SDK v6 (15 min, fait pour le navigateur — ce n'est pas un secret marchand) |
| `POST /api/paypal/orders` | Créer une commande (achat unique) : `{ "app", "product" }` — **jamais un montant du navigateur** |
| `POST /api/paypal/orders/{id}/capture` | Capturer une commande approuvée (une seule fois) |
| `POST /api/paypal/subscriptions` | Créer un abonnement : `{ "app", "plan" }` — **compte PayPal obligatoire** (le paiement invité n'existe pas pour les abonnements, règle PayPal) |
| `GET /api/paypal/subscriptions/{id}` | Statut d'un abonnement (`ACTIVE`, `APPROVAL_PENDING`, `SUSPENDED`, `CANCELLED`, `EXPIRED`) |
| `POST /api/paypal/subscriptions/{id}/cancel` | Annuler un abonnement (`{ "reason" }`, optionnel, max 127 caractères) |
| `POST /api/webhooks/paypal` | Webhook PayPal (signature vérifiée avec `PAYPAL_WEBHOOK_ID`) : `CHECKOUT.ORDER.APPROVED`, `PAYMENT.CAPTURE.COMPLETED`, `BILLING.SUBSCRIPTION.ACTIVATED` / `.CANCELLED` / `.PAYMENT.FAILED` |

```bash
# Achat unique : Bunkers OS, licence à vie, 500 $ US
curl -X POST http://localhost:3000/api/paypal/orders \
  -H 'Content-Type: application/json' \
  -d '{"app":"bunkers_os","product":"lifetime"}'
# {"order_id":"...","status":"CREATED","amount":{"currency_code":"USD","value":"500.00"},"app":"bunkers_os","product":"lifetime","approve_url":"..."}
curl -X POST http://localhost:3000/api/paypal/orders/ORDER-1/capture
# {"order_id":"ORDER-1","capture_id":"...","status":"COMPLETED","amount":{"currency_code":"USD","value":"500.00"},"payer_email":"..."}
```

**Règles :** les prix et devises viennent uniquement de la table serveur `src/paypal-products.js` (prix gelés, spec §3) — un montant envoyé par le navigateur est rejeté (`400 amount_not_accepted`). **Devise non confirmée = refus** : Relay, MarketPulse, OMEGA AI et WB1 renvoient `400 product_currency_unconfirmed` tant que Steve n'a pas confirmé leur devise (BU et Bunkers OS : USD confirmé). Abonnement sans `PAYPAL_PLAN_*` configuré : `400 plan_not_configured`. Double capture : `409 paypal_already_captured` (avec l'id de capture d'origine si PayPal le renvoie). Commande / abonnement introuvable : `404 paypal_order_not_found` / `paypal_subscription_not_found`. Webhook sans `PAYPAL_WEBHOOK_ID` : `503 webhook_not_configured` ; signature invalide : `400 invalid_webhook_signature`. Sans identifiants PayPal Developer : `503 paypal_credentials_missing` (mode manuel — la boîte passe en démo). Identifiants invalides : `502 paypal_auth_failed`. **Aucun Payout, aucun remboursement automatique, aucun vaulting** (spec §5.7). Le webhook journalise et réconcilie en mémoire seulement — pas de base de données des droits (l'activation du plan reste locale dans l'app + vérification manuelle). Détail : `src/paypal-checkout.js`, `src/paypal-products.js`, `test/run-tests-paypal-checkout.js`.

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

### Proxy NDAX papier — `/api/ndax/*` (MarketPulse, écran Acheter/Vendre)

Même style que le proxy Alpaca : transfère méthode, corps et requête vers le
connecteur NDAX et renvoie le statut + JSON amont. `502 {"error":"ndax_unreachable"}`
si le connecteur est arrêté, `504 {"error":"ndax_timeout"}` si le connecteur ne
répond pas dans `NDAX_TIMEOUT_MS`, `404 {"error":"ndax_path_required"}` sans
sous-chemin. Les erreurs du connecteur sont propagées telles quelles (ex. `403
{"error":"live_not_unlocked"}` si un ordre demande le live : le double verrou du
connecteur reste l'autorité, le gateway ne déverrouille rien). Aucun header
d'authentification n'est transmis vers le connecteur ; les valeurs de paramètres
sensibles (`api_key`, `token`, `secret`, …) sont masquées (`***`) dans le journal
d'erreurs.

```bash
# Santé du connecteur
curl http://localhost:3000/api/ndax/health
# Compte papier (CAD)
curl http://localhost:3000/api/ndax/account
# Positions papier
curl http://localhost:3000/api/ndax/positions
# Ordres ouverts
curl http://localhost:3000/api/ndax/orders
# Ordre manuel (marché) — PAPIER SEULEMENT
curl -X POST http://localhost:3000/api/ndax/orders \
  -H 'Content-Type: application/json' \
  -d '{"symbol":"BTC","qty":0.01,"side":"buy","type":"market"}'
# Annuler un ordre
curl -X DELETE http://localhost:3000/api/ndax/orders/<id>
# Évaluer un signal OMEGA (confiance ≥ 75, max 10 % par titre, kill -2 %/jour)
curl -X POST http://localhost:3000/api/ndax/signals/evaluate \
  -H 'Content-Type: application/json' \
  -d '{"symbol":"BTC","side":"buy","confidence":80,"qty":0.01,"priceHint":95000}'
# Mode Auto OMEGA AI (interrupteur, OFF par défaut à chaque démarrage)
curl http://localhost:3000/api/ndax/auto/status
curl -X POST http://localhost:3000/api/ndax/auto/enable
curl -X POST http://localhost:3000/api/ndax/auto/disable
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
#  "model":"gemini-3.8-flash","cached":false,"latencyMs":1243}
```

### Recherche web — tâche `research` (OMEGA AI cherche au lieu de deviner)

Par défaut, OMEGA AI répond avec les connaissances de Gemini. Avec la
recherche, il cherche d'abord sur le web (DuckDuckGo HTML, **sans clé API**,
code `src/websearch.js`), puis envoie les résultats au modèle et renvoie les
sources. Deux façons de déclencher la recherche :

- `task: "research"` (n'importe quelle `app`), ou
- `"research": true` dans le body, avec n'importe quelle `task`.

```bash
curl -X POST http://localhost:3000/api/omega/ask \
  -H 'Content-Type: application/json' \
  -d '{"app":"business_ultimum","task":"research","input":"prix du café en 2026"}'
# {"answer":"...","model":"gemini-3.8-flash","cached":false,"latencyMs":...,
#  "sources":[{"title":"...","url":"https://..."}, ...]}

# Même chose avec le champ research (task libre) :
curl -X POST http://localhost:3000/api/omega/ask \
  -H 'Content-Type: application/json' \
  -d '{"app":"business_ultimum","task":"brief","input":"Décision X.","research":true}'
```

- La recherche utilise la requête `input` telle quelle et retourne les
  **5 premiers résultats** (`{title, url, snippet}`) de
  `https://html.duckduckgo.com/html/?q=...` ; les titres, URLs et extraits
  sont inclus dans le texte envoyé au modèle (qui est invité à s'appuyer
  sur ces sources et à les citer), et les `sources` (`{title, url}`) sont
  renvoyées dans la réponse.
- Sans recherche (tâche autre que `research`, `research` absent ou non
  booléen) : comportement inchangé, aucune recherche, aucun champ `sources`.
- **Dégradation douce** : recherche en échec, vide ou trop lente (timeout
  6 s) → le modèle est appelé avec l'`input` d'origine et `sources: []`.
  La recherche n'empêche jamais une réponse.
- **Cache et coalescing** : la clé de cache inclut le mode recherche, donc
  un appel `research` ne réutilise jamais une réponse sans recherche (et
  inversement) ; deux appels identiques en vol partagent une seule recherche
  et un seul appel modèle ; les sources sont conservées dans le cache.
- Aucun secret : la recherche n'utilise aucune clé, n'envoie rien d'autre
  que la requête, et ne journalise ni requête ni résultat.
- La fonction `fetchPageText(url)` de `src/websearch.js` (texte brut d'une
  page, balises enlevées, max ~8000 caractères) est disponible pour une
  lecture de page ultérieure — elle n'est pas encore appelée par `ask()`.

- `app` : `relay` (copilote de triage), `marketpulse` (prédictions) ou
  `business_ultimum` (briefs de décision A/B/C). `task` et `input` non vides,
  sinon `400 invalid_omega_request`.
- **Cascade de modèles** : `gemini-3.8-flash`, puis `gemini-3.5-flash-lite`
  sur 429, **sur 503** (surcharge Gemini — la panne du 28 nov. 2026 : 503
  « high demand » + timeouts) **et sur timeout** (un premier modèle qui ne
  répond pas bascule sur Lite au lieu d'échouer ; un seul repli) ; si les
  deux sont en quota → `502 omega_rate_limited`, si les deux sont en
  surcharge → `502 omega_overloaded`, si les deux dépassent le délai →
  `504 omega_timeout`.
  Modèles mis à jour le 28 nov. 2026 : Google a retiré `gemini-2.5-flash` aux
  nouveaux utilisateurs (404 « no longer available to new users ») et
  recommande `gemini-3.8-flash` ; `gemini-3.5-flash-lite` est le modèle lite
  recommandé par Google pour les nouveaux projets.
- **Cache en mémoire** : 60 s pour les prédictions MarketPulse, 300 s pour les
  autres apps ; les erreurs ne sont jamais mises en cache. **Coalescing** : deux
  appels identiques en vol partagent un seul fetch.
- **MarketPulse** : la réponse est rejetée (`502 omega_invalid_response`) si
  aucune confiance 0–100 n'est extraite ; la mention « Pas un conseil financier »
  est ajoutée d'office si le modèle l'a oubliée.
- **Cibles de latence** (spec `../omega-ai-spec.md`) : réponse complète < 5 s,
  prédiction en cache < 3 s, réponse servie depuis le cache < 100 ms.
- Sans clé configurée : `503 omega_unavailable` — **sauf les réponses
  déterministes** (escalade vers l'équipe support/technique et réponse
  « aucune information de mise à jour ») : elles ne font jamais appel au
  modèle et n'ont pas besoin de la clé, donc elles fonctionnent même sans
  clé ou pendant une panne Gemini. La vérification de la clé a lieu après
  ces branches, jamais avant. Timeout par appel : 15 s par modèle (repli sur
  timeout inclus, pire cas 2 x 15 s = 30 s) ; si les deux modèles dépassent
  le délai → `504 omega_timeout`. La route passe par le rate limit (120/min) et les
  headers de sécurité existants. La clé n'est envoyée que dans le header
  `x-goog-api-key`, jamais dans l'URL, jamais dans les logs, jamais dans une réponse.
- **Erreur amont** : si Gemini répond autre chose que 200/429, la route
  renvoie `502 omega_upstream_error` avec le statut HTTP de Google
  (`upstreamStatus`) et son message d'erreur (`upstreamMessage`, extrait de
  `error.message` et plafonné à 500 caractères — vide si le corps n'est pas
  du JSON). C'est ce qui dit pourquoi l'appel a été refusé : `404 NOT_FOUND`
  = modèle ou version d'API inconnus, `403` = clé invalide. La clé et le
  corps complet ne sont jamais exposés ; le statut et le message sont aussi
  journalisés côté serveur (`omega_upstream`).

```bash
# Exemple d'erreur amont (modèle inconnu côté Google) :
# {"error":"omega_upstream_error","upstreamStatus":404,
#  "upstreamMessage":"models/gemini-3.8-flash is not found for API version v1beta, or is not supported for generateContent."}
```

### Base de connaissances — intégrations (OMEGA AI sait brancher Messenger et X)

Code `src/knowledge.js` — base figée et structurée (28 nov. 2026), compilée
depuis la source `../omega-knowledge-source-2026-11-28.md` (Grok + Gemini +
Rio, à l'ordre de Steve : « ne ménage rien »). 14 faits, chacun avec
`id`, `topic`, `source` (`grok-2026-11-28` / `gemini-2026-11-28` /
`rio-verified`), `status` (`verified` / `unverified`) et mots-clés :

- **Meta / Messenger (vérifié)** : état du compte Developers (vérifié,
  aucune app, création bloquée au dialogue mot de passe), pourquoi Meta
  refuse le mot de passe (navigateur infonuagique = accès à risque) et les
  4 correctifs, étapes webhook + Page (App Secret → `META_APP_SECRET`,
  URL + `META_VERIFY_TOKEN` → Vérifier et enregistrer, Page Steve Fame
  118880371309629 → `META_PAGE_ACCESS_TOKEN`, abonnements
  messages + messaging_postbacks), comportement vérifié du webhook
  (GET challenge, POST signature HMAC, limitation actuelle : réception
  seulement, pas encore de stockage ni de réponse OMEGA), secrets requis.
- **X (Grok — NON VÉRIFIÉ)** : offre pay-per-use, DM v2, webhook
  X Activity + CRC, étapes OAuth 2.0 PKCE, coûts et limites — **tous
  marqués indicatifs, à confirmer sur docs.x.com**.
- **Relay / gateway (vérifié)** : état fame-gateway, panne Gemini 503,
  liens des 3 apps + portail + support, connecteur X DM déjà écrit/testé.

Fonctionnement : `selectKnowledge(message)` choisit les faits pertinents par
mots-clés (plafond 8, rien pour une question sans rapport) ; le bloc est
ajouté au prompt du modèle pour `customer_service`, `debug`, `updates` et
pour la recherche (`research` : contexte en plus des résultats web), ainsi
qu'aux réponses de l'autoresponder (`support.js`, `buildReplyInput`). Chaque
fait est rendu avec son étiquette `[vérifié — …]` ou
`[NON VÉRIFIÉ — … : indicatif, à confirmer]`, et le modèle reçoit la règle :
présenter les faits non vérifiés comme indicatifs, jamais comme établis,
ne jamais inventer de chiffre. Rien n'est lu en direct : la base est du
code figé, à mettre à jour délibérément (nouvelle source + date) quand un
fait est vérifié.

### Support automatique — `/api/support/*` (OMEGA AI répond aux clients)

OMEGA AI répond **automatiquement** aux questions et demandes envoyées à
`famesoftwaresupport@gmail.com` (décision de Steve, 28 nov. 2026 — réponses
automatiques, pas de brouillons à approuver). Code `src/support.js`.

```bash
# État : boîte connectée ?, kill switch, compteurs, journal récent
curl http://localhost:3000/api/support/status
# {"connected":false,"killSwitch":false,
#  "counters":{"checked":0,"replied":0,"skipped":0,"flagged":0},"log":[]}

# Déclencher une vérification de la boîte (lit les non-lus, répond, journalise)
curl -X POST http://localhost:3000/api/support/check
# {"connected":false,"killSwitch":false,"checked":0,"replied":0,
#  "skipped":0,"flagged":0,"results":[]}

# Kill switch — arrêt immédiat des réponses automatiques
curl -X POST http://localhost:3000/api/support/kill \
  -H 'Content-Type: application/json' -d '{"enabled":true}'
# {"killSwitch":true}
```

- **Flux** : `checkInbox()` liste les non-lus → chaque message est classé →
  réponse générée par OMEGA AI (`app: business_ultimum`, `task: support_reply`,
  faits gelés uniquement : tarifs, liens figma.site, PayPal.me uniquement,
  essai 14 jours — jamais de chiffres inventés, jamais de promesse de profit)
  → **une seule réponse par fil et par jour**, dans le même fil.
- **Jamais de réponse automatique** (marqué « pour Steve » à la place) :
  remboursement, mot de passe, compte/carte bancaire, virement ou envoi
  d'argent, hameçonnage/spam suspect, message vide, ou mail venant de
  l'adresse support elle-même (anti-boucle). Une question simple sur le
  paiement (« Comment payer mon abonnement ? ») **est** répondue.
- **Gardes-fous** : kill switch global ; si OMEGA AI échoue, rien n'est
  envoyé (`omega_error`) ; si la boîte n'est pas branchée, la vérification
  est un no-op (`connected: false`). Journal en mémoire (200 entrées max,
  métadonnées seulement : adresses masquées `c***@example.com`, jamais le
  contenu des messages, jamais un secret).
- **Branchement Gmail (à venir)** : le gateway embarque pour l'instant un
  client **nul** (`connected: false`, ne lit rien, n'envoie jamais rien) —
  le vrai client API Gmail + OAuth sera branché séparément par Rio avec
  Steve. Aucun identifiant Gmail ne vit dans ce dépôt.
- Corps invalide sur `/kill` (pas de `enabled` booléen) → `400 invalid_kill_request`.

### Investissement automatique — `/api/invest/auto/*` (Mode OMEGA AI Auto-Ultimate Best Gestion)

OMEGA AI investit **quand on le lui demande** (Steve, 28 nov. 2026) — le
mode auto est **enclenchable** : OFF par défaut à chaque démarrage, activé
explicitement seulement. C'est le backend du « Mode OMEGA AI Auto-Ultimate
Best Gestion » de MarketPulse et Business Ultimum. Code `src/invest.js`.

```bash
# Activer l'auto (BTC et ETH) — active aussi l'interrupteur auto du connecteur NDAX
curl -X POST http://localhost:3000/api/invest/auto \
  -H 'Content-Type: application/json' -d '{"enabled":true,"assets":["BTC","ETH"]}'
# {"enabled":true,"assets":["BTC","ETH"],"killSwitch":false,
#  "counters":{"runs":0,"orders":0,"blocked":0,"skipped":0},"dayStart":null,"log":[]}

# État : mode auto, actifs, kill switch, compteurs, journal des décisions
curl http://localhost:3000/api/invest/auto/status

# Un cycle : OMEGA évalue chaque actif (prix fourni par l'app) et place les ordres PAPIER
curl -X POST http://localhost:3000/api/invest/auto/run \
  -H 'Content-Type: application/json' -d '{"prices":{"BTC":95000,"ETH":3200}}'
# {"enabled":true,"killSwitch":false,"ran":true,"reason":null,
#  "results":[{"asset":"BTC","action":"buy","confidence":80,"allowed":true,"orderId":"paper-1"},
#             {"asset":"ETH","action":"hold","confidence":85}]}

# Désactiver l'auto
curl -X POST http://localhost:3000/api/invest/auto \
  -H 'Content-Type: application/json' -d '{"enabled":false}'

# Kill switch global — bloque tout ordre, y compris manuel (via le proxy /api/ndax/*)
curl -X POST http://localhost:3000/api/invest/auto/kill \
  -H 'Content-Type: application/json' -d '{"enabled":true}'
# {"killSwitch":true}
```

- **Cycle** : compte + positions lus sur le connecteur NDAX → pour chaque
  actif, OMEGA AI (`marketpulse`, tâche `predict`) reçoit le prix actuel,
  la valeur du portefeuille et la position, et répond ACHETER / VENDRE /
  ATTENDRE avec une confiance 0–100 → signal retenu seulement si
  **confiance ≥ 75** → taille plafonnée à **10 % du portefeuille** par
  actif → ordre **PAPIER** via `POST /signals/evaluate` du connecteur
  (qui revérifie chaque garde-fou avant tout remplissage).
- **Prix jamais deviné** : le prix vient du body `prices` (l'app affiche
  les prix en direct) ou de la position détenue (`market_value / qty`).
  Sans prix : pas de trade, motif `no_price`.
- **Kill journalier -2 %** : si le portefeuille a perdu 2 % ou plus depuis
  la première valeur vue aujourd'hui, plus aucun ordre (`daily_loss_limit`).
- **PAPIER SEULEMENT** : toute tentative d'ordre live est refusée
  (`403 live_not_unlocked`) — aucun déverrouillage live n'existe ici.
  Corps invalide → `400 invalid_invest_request` ; connecteur injoignable
  → `502 ndax_unreachable`.
- **Journal** : chaque décision (actif, action, confiance, motif, orderId)
  est journalisée (200 entrées max, métadonnées seulement — aucun montant,
  aucune adresse). Activer l'auto sans le connecteur joignable échoue et
  le gateway reste désactivé (fail closed) ; désactiver réussit toujours.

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
fetch(`${BASE_API_URL}/ndax/account`)            // compte papier NDAX (CAD)
fetch(`${BASE_API_URL}/ndax/orders`, { method: 'POST', body: ... }) // ordre papier BTC
fetch(`${BASE_API_URL}/ndax/auto/status`)         // état de l'interrupteur auto NDAX
fetch(`${BASE_API_URL}/ndax/signals/evaluate`, { method: 'POST', body: ... }) // signal OMEGA
fetch(`${BASE_API_URL}/invest/auto`, { method: 'POST',
  body: JSON.stringify({ enabled: true, assets: ['BTC'] }) }) // auto-invest ON (explicite)
fetch(`${BASE_API_URL}/invest/auto/run`, { method: 'POST',
  body: JSON.stringify({ prices: { BTC: 95000 } }) }) // un cycle d'évaluation + ordres papier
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
     ALPACA_LOCAL_URL="https://<url-connecteur-alpaca>" \
     NDAX_BASE_URL="https://ndax-connector.fly.dev"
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
injoignable, **proxy NDAX : construction du chemin (local par défaut, `NDAX_BASE_URL`
prioritaire en production), POST/DELETE, 404 sans sous-chemin, 502 si injoignable,
504 timeout, propagation des erreurs amont (403 `live_not_unlocked`), aucun header
d'authentification transmis, aucune fuite de secret dans les réponses d'erreur ni
dans le journal**, vérification Meta GET (bon/mauvais jeton), signature POST (bonne /
mauvaise / absente / secret manquant), endpoint health, tampon d'erreurs (plafond 50),
OMEGA AI : cascade 429 **et 503** Flash → Lite (les deux en quota →
`omega_rate_limited`, les deux en surcharge → `omega_overloaded`), cache (hit / clé distincte / TTL expiré),
coalescing, timeout 504, 503 sans clé (sauf réponses déterministes, qui
fonctionnent sans clé), 400 app/tâche/entrée invalides, erreur
amont 502 avec statut + message Google (404 / 403 / corps non-JSON, 429
inchangé), contrat
MarketPulse (confiance 0–100 + « Pas un conseil financier », rejet sans confiance),
erreurs jamais mises en cache, headers de sécurité, clé jamais dans une réponse ni un log,
**base de connaissances (structure des entrées, sélection par mots-clés,
plafond, étiquetage vérifié / non vérifié avec docs.x.com, injection dans
les prompts `customer_service` / `debug` / `updates` / `research` et dans
l'autoresponder, rien pour une question sans rapport)**,
recherche web : parsing DuckDuckGo HTML (titres/URLs/extraits, liens de redirection
`uddg`, entités HTML, plafond 5 résultats), `fetchPageText` (scripts/styles/
commentaires enlevés, texte borné), recherche OMEGA (tâche `research` et champ
`research`, sources renvoyées et incluses dans le prompt modèle, aucune recherche
sans le drapeau, dégradation douce si la recherche échoue, clé de cache séparée,
sources conservées dans le cache), **support automatique : classification
(réponse / remboursement / mot de passe / banque / virement / hameçonnage /
vide / auto-mail), une seule réponse par fil et par jour (reprise le lendemain),
kill switch, échec OMEGA et client nul (aucun envoi), endpoints status/check/kill
(bon et mauvais corps), aucune adresse complète dans les réponses**, service
à la clientèle OMEGA : tâche `customer_service` (faits gelés dans le prompt,
escalade déterministe remboursement / mot de passe / banque, FR/EN, champ
`product` ciblé, cache séparé de `support_reply`, 3 apps sans confiance
MarketPulse), `debug` (diagnostic cause / dépannage / correctif, champ `log`,
escalade argent / mot de passe, règle du diagnostic incertain), `updates`
(résumé depuis les données de version, pas d'invention sans données —
réponse « aucune information » déterministe), entrée objet
`{ text, product?, log?, version? }`, produit inconnu → 400**.

## Base partagée (Supabase) — à venir

Schéma SQL : `supabase-schema.sql` (tables `organizations`, `users`,
`access_grants`, `initiatives`, `decisions`, `messages`, `predictions`,
`audit_logs`, `app_errors`, `app_versions`). À appliquer dans le SQL Editor de
Supabase — **ne pas exécuter ailleurs, ne pas commiter de clés**.
