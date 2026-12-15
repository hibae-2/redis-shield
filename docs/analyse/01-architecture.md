# Chapitre 1 — Architecture de Redis Shield

> Analyse faite sur le code réel au commit `ea8949d` (15/12/2026).
> Les numéros de ligne renvoient à ce commit. Légende utilisée dans tous les chapitres :
> **[IMPLÉMENTÉ]** = présent et utilisé dans le code · **[PRÉVU]** = annoncé (audit, plan) mais absent ·
> **[AMÉLIORATION]** = idée possible, non prévue · **[THÉORIE]** = explication générale.

---

## 1.1 Vue d'ensemble en une phrase

Redis Shield est un **serveur Node.js / Express** qui place un **middleware de limitation de débit**
(rate limiting) devant une petite API REST fictive (`/api/*`). Chaque requête est comptée dans
**Redis (base 1)** par couple *(adresse IP, route)*. Au-delà de la limite de la route, le serveur
répond **HTTP 429**. Un **dashboard web** (HTML/CSS/JS + Chart.js) affiche en direct les statistiques,
les clients suivis, le journal et les alertes, en passant par des routes d'administration (`/admin/*`).
Des **scripts Python** (`tests/*.py`) prouvent que la limitation fonctionne.

---

## 1.2 Arborescence réelle et rôle de chaque fichier

```
redis-shield/
├── package.json                 dépendances (express, ioredis, dotenv) + scripts npm
├── .env.example                 modèle de configuration (copié en .env, jamais commité)
├── .gitignore                   exclut .env, node_modules/, .venv/, dump.rdb…
├── src/                         CODE SERVEUR
│   ├── server.js                point d'entrée : crée l'app Express, branche middlewares et routes
│   ├── redisClient.js           UNE connexion ioredis partagée (base 1, timeouts, reconnexion)
│   ├── middleware/
│   │   ├── rateLimiter.js           fenêtre FIXE (String + INCR/EXPIRE/TTL) + fonctions communes
│   │   └── slidingWindowLimiter.js  fenêtre GLISSANTE (Sorted Set, bonus)
│   ├── routes/
│   │   ├── apiRoutes.js         API protégée : /api/products, /api/products/:id, /api/data, /api/login
│   │   └── adminRoutes.js       API d'administration : /admin/health, stats, clients, reset, rules…
│   ├── services/                logique métier qui parle à Redis
│   │   ├── rulesService.js      règles par route (Hash rules:routes) + algorithme actif (mémoire)
│   │   ├── metricsService.js    statistiques (stats:real/test, stats:sec:*), clients, SCAN, reset
│   │   ├── journalService.js    trace des commandes Redis + journal (Lists log:real/test)
│   │   ├── alertsService.js     Pub/Sub (PUBLISH/SUBSCRIBE alerts) → Server-Sent Events
│   │   └── scenarioService.js   lance les scripts Python + historique (Stream tests:runs)
│   └── utils/
│       └── rateLimitResponse.js headers X-RateLimit-* et réponse 429
├── public/                      DASHBOARD (fichiers statiques servis par Express)
│   ├── index.html               structure de la page (panneaux, tableaux, boutons)
│   ├── style.css                mise en forme (variables CSS, grille, badges…)
│   └── dashboard.js             logique navigateur : fetch, polling, Chart.js, EventSource
├── scripts/
│   ├── init_redis.js            `npm run init-redis` : écrit les règles par défaut
│   └── demo_reset.js            `npm run demo:reset` : remet la base 1 à zéro avant une démo
├── tests/                       TESTS (Python + 1 script bash)
│   ├── common.py                fonctions partagées (send, check, verdict, mode JSON)
│   ├── normal.py, burst.py, reset.py, multi_clients.py, bruteforce.py, frontiere.py
│   ├── proxy.py, donnees_dashboard.py, demo_reset.py
│   ├── panne_demo.sh            test de panne automatique (Redis temporaire port 6390)
│   └── requirements.txt         requests>=2.31
└── docs/                        documentation (README, redis-keys, rapport, audit, limites…)
```

**Remarque [IMPLÉMENTÉ]** : la liste de fichiers de votre consigne ne mentionnait pas
`alertsService.js`, `journalService.js`, `scenarioService.js`, `rateLimitResponse.js`,
`demo_reset.js` ; ils existent pourtant et jouent un rôle important (voir chapitres 3 et 4).

---

## 1.3 Rôle de chaque technologie

| Technologie | Rôle dans CE projet | Où |
|---|---|---|
| **Node.js 22** | moteur JavaScript côté serveur ; une seule boucle d'événements, tout est asynchrone (`async/await`) | `npm run dev` = `node --watch src/server.js` (`package.json:8`) |
| **Express 5.3** | framework HTTP : reçoit les requêtes, les fait passer dans une chaîne de **middlewares** puis vers une **route** | `src/server.js:46` (`const app = express()`) |
| **ioredis 6.1** | client Redis pour Node : envoie les commandes (INCR, HGET…) et renvoie des **promesses** | `src/redisClient.js:8,27` |
| **Redis 8.0.5** | base NoSQL clé-valeur en mémoire : compteurs, règles, stats, journal, Pub/Sub, Stream | base logique **1** (`REDIS_DB=1`) |
| **dotenv** | charge `.env` dans `process.env` | `src/server.js:8` |
| **Chart.js 4.4.1** | graphique en barres du dashboard, chargé depuis un CDN | `public/index.html:9` |
| **Python 3 + requests** | scripts de test qui envoient de vraies requêtes HTTP | `tests/*.py` |

---

## 1.4 Démarrage du serveur (ordre réel d'exécution de `src/server.js`)

1. `server.js:8` — `require('dotenv').config({ quiet: true })` : **doit** être la première ligne,
   car `redisClient.js` lit `process.env` dès qu'il est chargé.
2. `server.js:12-19` — chargement des routes, des deux middlewares, des services et du client Redis.
   Le simple `require('./redisClient')` **ouvre la connexion** Redis (`redisClient.js:27`).
   Le `require` de `journalService` charge `alertsService`, qui ouvre une **2e connexion** et fait
   `SUBSCRIBE alerts` (`alertsService.js:32,46-49`).
3. `server.js:24-33` — à chaque événement `ready` (connexion **et** reconnexion), `ensureDefaultRules()`
   recrée les règles manquantes par `HSETNX`.
4. `server.js:67` — réglage `trust proxy` (voir chapitre 9).
5. `server.js:71` — `express.json()` (lecture du corps JSON).
6. `server.js:76` — `express.static(public/)` (dashboard).
7. `server.js:80` — `app.use('/admin', adminRoutes)`.
8. `server.js:86` — `app.use('/api', rateLimiter, apiRoutes)`.
9. `server.js:89-91` — 404 JSON ; `server.js:96-102` — gestionnaire d'erreurs global.
10. `server.js:107-117` — `app.listen(PORT)` ; si le port est pris (`EADDRINUSE`), message + `exit(1)`.

---

## 1.5 Parcours complet d'une requête `GET /api/products`

```
 Client (navigateur, curl, Python)
   │  GET /api/products   (+ éventuellement X-Traffic-Source: test, X-Forwarded-For)
   ▼
 Node.js / Express (src/server.js)
   │ 1. express.json()                    server.js:71   (pas de corps → rien à faire)
   │ 2. express.static(public/)           server.js:76   (pas de fichier /api/products → next())
   │ 3. app.use('/admin', …)              server.js:80   (chemin ne commence pas par /admin → ignoré)
   │ 4. app.use('/api', rateLimiter, apiRoutes)   server.js:86
   │      │
   │      ├─ rateLimiter(req,res,next)    server.js:37-44   « aiguillage »
   │      │    ├─ startTracking(req,res)  journalService.js:54   prépare res.locals.shield + écoute "finish"
   │      │    └─ getAlgorithm()==='sliding' ? slidingWindowLimiter : fixedWindowLimiter
   │      │
   │      ├─ fixedWindowLimiter           rateLimiter.js:73-149
   │      │    ├─ getClientIp(req)        → "127.0.0.1"
   │      │    ├─ getRouteKey(req)        → "/api/products"
   │      │    ├─ isRedisReady() ?  non → failOpen() → next()  (requête servie SANS limite)
   │      │    ├─ HGET rules:routes /api/products          → 30
   │      │    ├─ INCR ratelimit:ip:127.0.0.1:/api/products → 12
   │      │    ├─ (si 1) EXPIRE … 60 ;  TTL … → 48
   │      │    ├─ MULTI HINCRBY stats:real … EXEC  (statistiques + seconde du graphique)
   │      │    ├─ headers X-RateLimit-Limit/Remaining/Reset/Algorithm
   │      │    └─ count > limit ?  oui → 429 JSON + Retry-After  (FIN, l'API n'est pas appelée)
   │      │                        non → next()
   │      ▼
   │      apiRoutes : router.get('/products')   apiRoutes.js:29-48 → 200 JSON
   ▼
 Réponse envoyée → événement "finish" (journalService.js:70)
   └─ writeEntry() : si 429 → PUBLISH alerts ; puis MULTI LPUSH log:real + LTRIM 0 49
                      └─ abonné SUBSCRIBE alerts → SSE /admin/events → toast dans le dashboard
```

Points clés à retenir pour l'oral :
- **L'ordre des arguments de `app.use('/api', rateLimiter, apiRoutes)` est essentiel** : le limiteur
  passe d'abord ; s'il répond 429, `apiRoutes` n'est jamais exécuté (commentaire `server.js:84-85`).
- Le **journal est écrit APRÈS l'envoi** de la réponse (`res.on('finish')`), il n'ajoute aucun délai
  au client (`journalService.js:68-75`).
- Le navigateur et les scripts Python **ne parlent jamais à Redis directement** : seul le serveur
  Node le fait (`dashboard.js:4-5`).

---

## 1.6 Schéma des composants et de leurs relations

```
                         ┌──────────────────────────── public/ (navigateur) ───────────────────────┐
                         │ index.html  style.css  dashboard.js  Chart.js(CDN)                       │
                         │   fetch('/admin/…') toutes les 2 s      EventSource('/admin/events')      │
                         │   fetch('/api/products') (carte « Depuis mon navigateur »)               │
                         └──────────────┬───────────────────────────────────┬──────────────────────┘
                                        │ HTTP                               │ SSE
 tests/*.py (requests) ─── HTTP ───┐    │                                   │
   X-Traffic-Source: test          ▼    ▼                                   │
                         ┌──────────────── src/server.js (Express) ─────────┼──────────────┐
                         │  /api  → rateLimiter ─┬─ rateLimiter.js (fixe)   │              │
                         │                       └─ slidingWindowLimiter.js │              │
                         │          └→ apiRoutes.js                         │              │
                         │  /admin → adminRoutes.js ────────────────────────┘              │
                         │                │                                                 │
                         │   services/ : rulesService  metricsService  journalService       │
                         │               alertsService scenarioService ──execFile──► tests/*.py
                         │   utils/rateLimitResponse.js                                     │
                         │   redisClient.js (connexion principale) + subscriber (duplicate) │
                         └───────────────────────────────┬─────────────────────────────────┘
                                                         │ protocole RESP (TCP 6379)
                                          ┌──────────────▼──────────────┐
                                          │ Redis 8 — base 1             │
                                          │ ratelimit:ip:*  (String)     │
                                          │ slidingwindow:ip:* (ZSet)    │
                                          │ rules:routes    (Hash)       │
                                          │ stats:real/test (Hash)       │
                                          │ stats:sec:*     (Hash, TTL)  │
                                          │ log:real/test   (List)       │
                                          │ tests:runs      (Stream)     │
                                          │ canal "alerts"  (Pub/Sub)    │
                                          └──────────────────────────────┘
```

Dépendances entre modules (qui `require` qui) :

| Module | Dépend de |
|---|---|
| `server.js` | apiRoutes, adminRoutes, rateLimiter, slidingWindowLimiter, rulesService, redisClient, journalService |
| `rateLimiter.js` | redisClient, rateLimitResponse, rulesService, metricsService, journalService, module `net` |
| `slidingWindowLimiter.js` | idem + `getClientIp`, `getRouteKey`, `failOpen` de rateLimiter.js |
| `adminRoutes.js` | os, express, redisClient, rateLimiter (`getClientIp`), metrics, rules, journal, alerts (`sseHandler`), scenarios |
| `metricsService.js` | redisClient, rulesService |
| `journalService.js` | redisClient, alertsService, metricsService (`logKey`, `sourceOf`) |
| `alertsService.js` | redisClient |
| `scenarioService.js` | fs, path, child_process, redisClient |
| `rulesService.js` | redisClient |

---

## 1.7 Routes API vs routes Admin

| | Routes **API** (`/api/*`) | Routes **Admin** (`/admin/*`) |
|---|---|---|
| Fichier | `src/routes/apiRoutes.js` | `src/routes/adminRoutes.js` |
| Montage | `server.js:86` **avec** `rateLimiter` | `server.js:80` **sans** limiteur |
| Rôle | l'API « métier » à protéger (données fictives) | supervision et pilotage (dashboard, tests) |
| Parle à Redis ? | **Non** (commentaire `apiRoutes.js:5-6`) | **Oui**, via les services |
| Limitée ? | Oui : 30/min (products, data), 5/min (login) | Non |
| Authentifiée ? | Non (sauf la logique de `/api/login`) | **Non** — limite connue (README:326, audit point 1) |
| Si Redis tombe | Fail-Open : servie sans limite | `/health` répond 503 ; la « garde » `adminRoutes.js:104-109` répond 503 aux routes qui ont besoin de Redis |

Liste exhaustive des routes réellement présentes :

| Méthode | Chemin | Fichier:ligne | Redis utilisé |
|---|---|---|---|
| GET | `/api/products` (`?category=`) | `apiRoutes.js:29` | aucun (le limiteur, oui) |
| GET | `/api/products/:id` | `apiRoutes.js:53` | aucun |
| GET | `/api/data` | `apiRoutes.js:72` | aucun |
| POST | `/api/login` | `apiRoutes.js:89` | aucun |
| GET | `/admin/health` | `adminRoutes.js:35` | `PING` |
| GET | `/admin/algorithm` | `adminRoutes.js:75` | aucun (mémoire) |
| PUT | `/admin/algorithm` | `adminRoutes.js:79` | aucun (mémoire) |
| GET | `/admin/events` | `adminRoutes.js:93` | (abonnement SUBSCRIBE déjà ouvert) |
| GET | `/admin/scenarios` | `adminRoutes.js:96` | `XREVRANGE tests:runs` |
| GET | `/admin/stats` | `adminRoutes.js:114` | pipeline `HGETALL stats:real`, `stats:test` |
| GET | `/admin/clients` | `adminRoutes.js:121` | `SCAN` + pipeline `GET/TTL`, `ZCOUNT/PTTL` + `HGETALL rules:routes` |
| GET | `/admin/logs?source=` | `adminRoutes.js:129` | `LRANGE log:<source> 0 49` |
| GET | `/admin/timeline?range=&source=` | `adminRoutes.js:140` | pipeline `HMGET stats:sec:<t>` × 60/300/900 |
| GET | `/admin/history` | `adminRoutes.js:154` | `XREVRANGE tests:runs + - COUNT 50` |
| POST | `/admin/run/:scenario` | `adminRoutes.js:162` | `XADD tests:runs` (à la fin) |
| POST | `/admin/reset?scope=` | `adminRoutes.js:187` | `SCAN` + `DEL`, `HDEL`, `HSET` |
| GET | `/admin/rules` | `adminRoutes.js:201` | `HGETALL rules:routes` |
| PUT | `/admin/rules` | `adminRoutes.js:211` | `HSET rules:routes` puis `HGETALL` |

**Ordre important dans `adminRoutes.js`** : `/health`, `/algorithm`, `/events`, `/scenarios` sont
déclarées **avant** la garde (`adminRoutes.js:104`) pour rester disponibles pendant une panne Redis.
Toutes les routes déclarées **après** la garde reçoivent 503 si Redis n'est pas `ready`.

---

## 1.8 Configuration (`.env.example`)

| Variable | Défaut | Lu dans | Effet |
|---|---|---|---|
| `PORT` | 3000 | `server.js:47` | port HTTP |
| `REDIS_HOST` / `REDIS_PORT` | 127.0.0.1 / 6379 | `redisClient.js:12-13` | adresse Redis |
| `REDIS_PASSWORD` | vide | `redisClient.js:15` | `AUTH` envoyé par ioredis si défini |
| `REDIS_DB` | 1 (dans .env.example) | `redisClient.js:21-34` | `SELECT 1` ; si absente ou vide → **base 1 par défaut** + avertissement (jamais la base 0) |
| `RATE_LIMIT_DEFAULT` | 30 | `rulesService.js:18` | limite si la route n'a pas de règle |
| `RATE_LIMIT_WINDOW` | 60 | `rateLimiter.js:25`, `slidingWindowLimiter.js:26`, `metricsService.js:28` | durée de fenêtre (unique pour toutes les routes) |
| `RATE_LIMIT_ALGORITHM` | fixed | `rulesService.js:109-111` | algorithme au démarrage |
| `DEMO_USERNAME` / `DEMO_PASSWORD` | demo / changez-moi | `apiRoutes.js:109-110` | compte fictif de `/api/login` |
| `TRUST_PROXY` | false | `server.js:59-67` | confiance dans X-Forwarded-For |

---

## 1.9 Implémenté / prévu / amélioration

- **[IMPLÉMENTÉ]** tout ce qui est décrit ci-dessus.
- **[PRÉVU, absent du code]** (source : `docs/audit.md`, plan de la phase suivante) :
  clé admin (`x-admin-key`), limitation par clé API et plans (`apikey:*`, `plan:*`), fenêtre par route,
  scripts Lua, Fail-Closed par route, utilisateur ACL Redis, headers IETF `RateLimit-*` (A6),
  `npm test` + `docs/resultats-tests.md` (A2), collection Postman (A3), service systemd (A4),
  IP fixe (A5), benchmark / analyse mémoire / comparatif (B2–B4).
- **[AMÉLIORATION]** servir Chart.js en local (le dashboard dépend d'Internet, `index.html:9`).
