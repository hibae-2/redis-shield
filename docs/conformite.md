# Checklist de conformité — Redis Shield (P03)

Chaque exigence du sujet et des consignes pédagogiques, avec le fichier ou le test qui la prouve.
Résultats des tests : vérification finale du 7 décembre 2026, faite sur un **clone neuf** du dépôt
(`git clone` → `npm install` → `cp .env.example .env` → `npm run init-redis` → `npm start`).

Légende : ✅ conforme · ⚠️ conforme avec une limite documentée

---

## A. Fiche P03 — Développement d'un système de sécurisation des API et de limitation des requêtes

| # | Exigence | Statut | Preuve |
|---|---|---|---|
| A1 | Limitation des requêtes **par utilisateur / adresse IP / période** | ✅ | Clé `ratelimit:ip:<ip>:<route>` avec fenêtre de 60 s — `src/middleware/rateLimiter.js:74-76` ; test `multi_clients.py` (3 IP, compteurs indépendants) |
| A2 | Basée sur **Redis** | ✅ | `src/redisClient.js` (ioredis) ; toutes les données dans Redis : `docs/redis-keys.md` |
| A3 | Architecture **client Web → middleware → Redis → API REST protégée** | ✅ | `src/server.js:86` `app.use('/api', rateLimiter, apiRoutes)` ; schéma : `README.md` |
| A4 | Limite **configurable : 30 requêtes / minute** | ✅ | `RATE_LIMIT_DEFAULT=30`, `RATE_LIMIT_WINDOW=60` (`.env.example`) ; règles par route dans le Hash `rules:routes` (`/api/products=30`, `/api/data=30`, `/api/login=5`), modifiables à chaud (`PUT /admin/rules`, dashboard) |
| A5 | Réponse **HTTP 429** en cas de dépassement | ✅ | `src/utils/rateLimitResponse.js:28` ; `burst.py` : 70 × 429 |
| A6 | Header **Retry-After** | ✅ | `src/utils/rateLimitResponse.js:27` ; `burst.py` vérifie sa présence (`Retry-After: 60`) ; `bruteforce.py` l'affiche |
| A7 | Headers d'information (`X-RateLimit-Limit / Remaining / Reset`) | ✅ | `src/utils/rateLimitResponse.js:14-16` ; `normal.py` vérifie `Remaining` 29 → 10 |
| A8 | **Réinitialisation automatique** des compteurs (TTL) | ✅ | `EXPIRE key 60` à la 1re requête — `rateLimiter.js:107` ; `reset.py` : bloqué, puis **200 après 61 s** avec `Remaining = 29`, sans reset manuel |
| A9 | **Simulation de 100 requêtes** (test de charge Python) | ✅ | `tests/burst.py` : 100 requêtes en parallèle (10 threads) en 0,22 s → **30 × 200 + 70 × 429**, temps moyen 19,5 ms |
| A10 | Livrable : **API protégée** | ✅ | `src/routes/apiRoutes.js` (`/api/products`, `/api/products/:id`, `/api/data`, `/api/login`) |
| A11 | Livrable : **middleware Redis** | ✅ | `src/middleware/rateLimiter.js` (fenêtre fixe) + `src/middleware/slidingWindowLimiter.js` (glissante) |
| A12 | Livrable : **configuration des limitations** | ✅ | `.env.example` ; Hash `rules:routes` ; `scripts/init_redis.js` ; `PUT /admin/rules` ; `PUT /admin/algorithm` |
| A13 | Livrable : **scripts de tests** | ✅ | `tests/normal.py`, `burst.py`, `reset.py`, `multi_clients.py`, `bruteforce.py`, `panne_demo.sh` — tous **CONFORME** |
| A14 | Livrable : **documentation technique** | ✅ | `README.md`, `docs/redis-keys.md`, `docs/test-panne.md`, `docs/rapport-brouillon.md` |

## B. Consignes pédagogiques

### B1. Au moins 5 opérations Redis significatives (pas seulement du CRUD) — ✅

Numéros de ligne vérifiés le 15 décembre 2026 (après le commit `f4cd126`).

| Opération | Fichier | Usage |
|---|---|---|
| `INCR` | `src/middleware/rateLimiter.js:100` | compteur atomique |
| `EXPIRE` | `src/middleware/rateLimiter.js:107,119` | début de fenêtre + filet de sécurité |
| `TTL` | `src/middleware/rateLimiter.js:112` | `Retry-After`, `X-RateLimit-Reset` |
| `HGET` | `src/services/rulesService.js:54` | limite de la route, à chaque requête |
| `HGETALL` | `src/services/rulesService.js:65`, `src/services/metricsService.js:142` | règles, statistiques |
| `HSET` | `src/services/rulesService.js:79`, `src/services/metricsService.js:288`, `scripts/init_redis.js:34` | modification / initialisation des règles, début de session (`since`) |
| `HSETNX` | `src/services/rulesService.js:95`, `src/services/metricsService.js:69` | règles manquantes sans écrasement ; `since` écrit une seule fois |
| `HINCRBY` | `src/services/metricsService.js:61,62,64` | statistiques atomiques (par source + par seconde) |
| `HMGET` | `src/services/metricsService.js:101` | graphique : acceptées / bloquées par seconde |
| `HDEL` | `src/services/metricsService.js:285` | reset d'une seule source dans `stats:sec:*` |
| `MULTI` / `EXEC` | `src/services/metricsService.js:59`, `src/middleware/slidingWindowLimiter.js:56`, `src/services/journalService.js:123`, `src/services/rulesService.js:93` | transactions |
| Pipeline | `src/services/metricsService.js:99` (graphique), `:141` (stats), `:208` (clients), `:283` (reset) | lectures groupées en un aller-retour |
| `SCAN … MATCH … COUNT` | `src/services/metricsService.js:174` | parcours non bloquant (jamais `KEYS`) |
| `DEL` | `src/services/metricsService.js:269,281,314` | reset ciblé |
| `GET` | `src/services/metricsService.js:210` | lecture des compteurs (dashboard) |
| `ZADD` | `src/middleware/slidingWindowLimiter.js:60` | enregistrement d'une requête horodatée |
| `ZREMRANGEBYSCORE` | `src/middleware/slidingWindowLimiter.js:58` | purge des requêtes de plus de 60 s |
| `ZCARD` | `src/middleware/slidingWindowLimiter.js:62` | comptage dans la fenêtre glissante |
| `ZRANGE … WITHSCORES` | `src/middleware/slidingWindowLimiter.js:65` | plus ancienne requête → `Retry-After` |
| `ZREM` | `src/middleware/slidingWindowLimiter.js:87` | retrait des requêtes refusées |
| `ZCOUNT` | `src/services/metricsService.js:216` | comptage en lecture seule (dashboard) |
| `PEXPIRE` / `PTTL` | `src/middleware/slidingWindowLimiter.js:68`, `src/services/metricsService.js:217` | expiration en millisecondes |
| `PING` | `src/routes/adminRoutes.js:39` | santé de Redis |
| `SELECT` / `AUTH` | `src/redisClient.js:41,37` (envoyés par ioredis) | base dédiée, mot de passe |
| `LPUSH` / `LTRIM` | `src/services/journalService.js:124-125` | journal plafonné aux 50 dernières requêtes |
| `LRANGE` | `src/services/journalService.js:131` | lecture du journal (`GET /admin/logs`) |
| `PUBLISH` | `src/services/alertsService.js:62` | alerte à chaque 429 |
| `SUBSCRIBE` | `src/services/alertsService.js:47` | abonnement au canal `alerts` (2e connexion) → SSE |
| `XADD … MAXLEN ~ 200` | `src/services/scenarioService.js:100` | historique des tests (Stream `tests:runs`) |
| `XREVRANGE` | `src/services/scenarioService.js:120` | lecture de l'historique, plus récent d'abord |
| `EXPIRE` (stats par seconde) | `src/services/metricsService.js:66` | série temporelle effacée seule après **960 s** (16 min) |

### B2. Au moins 2 fonctionnalités propres à Redis — ✅ 6

| Fonctionnalité | Preuve |
|---|---|
| **Expiration automatique (TTL)** | `EXPIRE` / `PEXPIRE` ; `reset.py` (retour à 200 après 61 s) |
| **Opérations atomiques** `INCR` / `HINCRBY` | `burst.py` : 100 requêtes simultanées, toujours exactement 30 / 70 |
| **Sorted Sets** | fenêtre glissante — `slidingWindowLimiter.js` ; démonstration t = 0 / 6 / 11 s (`docs/redis-keys.md` § 2) |
| **Transactions** `MULTI/EXEC` et **pipelining** | `metricsService.js`, `slidingWindowLimiter.js` |
| **Parcours incrémental** `SCAN` | `metricsService.js:174` |
| **Bases logiques** (`SELECT`) | `REDIS_DB=1` — `src/redisClient.js:41` |

### B3. Application fonctionnelle

| Exigence | Statut | Preuve |
|---|---|---|
| Interface simple | ✅ | `public/index.html`, `public/style.css`, `public/dashboard.js` (HTML/CSS/JS vanilla, servis par `express.static`) |
| Backend connecté à Redis | ✅ | `src/redisClient.js` ; `GET /admin/health` → `PONG` |
| Cartes Total / Acceptées / Bloquées | ✅ | `index.html` (cartes) ← `GET /admin/stats` |
| Tableau des clients (compteur, restant, TTL) | ✅ | `GET /admin/clients` (SCAN + pipeline) |
| Édition des règles | ✅ | `PUT /admin/rules` depuis le dashboard |
| Bouton Reset | ✅ | `POST /admin/reset?scope=counters` (compteurs) et `?scope=real\|test\|stats` (statistiques) |
| Bannière rouge si Redis hors ligne | ✅ | `renderHealth()` dans `public/dashboard.js` ; procédure : `docs/test-panne.md` |
| Rafraîchissement toutes les 2 s | ✅ | `POLL_MS` / `schedulePoll()` dans `public/dashboard.js` (1 s pendant un test) |
| Scénarios de test lancés depuis l'interface | ✅ | `POST /admin/run/:scenario` — `src/services/scenarioService.js` ; grille + verdict |
| Journal des requêtes dans Redis (List) | ✅ | `LPUSH` + `LTRIM` — `src/services/journalService.js` ; `GET /admin/logs` |
| Alertes temps réel (Pub/Sub) | ✅ | `PUBLISH` / `SUBSCRIBE alerts` → SSE — `src/services/alertsService.js` ; `GET /admin/events` |
| Graphique temps réel | ✅ | Chart.js ← `GET /admin/timeline` (Hash `stats:sec:*`, TTL 960 s) |

### B4. Validation des entrées

| Entrée | Statut | Preuve |
|---|---|---|
| `/api/login` : champs manquants, vides, mauvais type, trop longs → 400 | ✅ | `src/routes/apiRoutes.js:100,105` |
| `/api/login` : identifiants incorrects → 401 | ✅ | `apiRoutes.js:121` ; `bruteforce.py` (5 × 401) |
| `?category` inconnue → 400 | ✅ | `apiRoutes.js:40` |
| `/api/products/:id` non entier → 400, inexistant → 404 | ✅ | `apiRoutes.js:56,64` |
| `PUT /admin/rules` : route `/api/<nom>`, limite entière 1–10000 → sinon 400 | ✅ | `adminRoutes.js:215-229` ; `rulesService.js:36` (`parseLimit`) |
| `POST /admin/reset` : `scope` ∈ {all, counters, stats, real, test} → sinon 400 | ✅ | `adminRoutes.js:185-192` |
| `PUT /admin/algorithm` : `fixed` ou `sliding` → sinon 400 | ✅ | `adminRoutes.js:83` |
| JSON mal formé → 400 | ✅ | `server.js:97` |
| Adresse IP (`X-Forwarded-For`) validée (`net.isIP`) — anti-XSS | ✅ | `rateLimiter.js:38` ; affichage par `textContent` (fonction `el()` de `dashboard.js`) |
| Règle corrompue dans Redis → limite par défaut | ✅ | `rulesService.js:36` (`parseLimit`) |
| `REDIS_DB` non entier → refus de démarrer | ✅ | `redisClient.js:29-31` |
| `REDIS_DB` absent ou vide → base 1 par défaut + avertissement (jamais la base 0) | ✅ | `redisClient.js:21-28` |

### B5. Gestion des erreurs et exceptions

| Situation | Statut | Preuve |
|---|---|---|
| Redis indisponible sur `/api` → **Fail-Open** (200 + header `X-RateLimit-Status: fail-open` + log) | ✅ | `rateLimiter.js:80-82,127-129` ; `panne_demo.sh` : 39 requêtes en Fail-Open, **0 erreur** |
| Redis indisponible sur `/admin` → 503 explicite | ✅ | `adminRoutes.js:104-109` (garde) et `:242-245` (gestionnaire d'erreurs) |
| Commande Redis sans réponse → échec en 500 ms | ✅ | `redisClient.js:56` (`commandTimeout`) |
| Pas d'attente pendant une coupure | ✅ | `redisClient.js:51` (`enableOfflineQueue: false`), `:46` (`maxRetriesPerRequest: 1`) |
| Reconnexion automatique | ✅ | `redisClient.js:61` (`retryStrategy`) ; logs de `panne_demo.sh` |
| Événement `error` d'ioredis écouté (pas de crash) | ✅ | `redisClient.js:80` (`redis.on('error')`) |
| Règles perdues → recréées (`HSETNX`) à la reconnexion | ✅ | `server.js:24-33` ; `rulesService.js:95` |
| Route inconnue → 404 JSON ; exception → 500 JSON | ✅ | `server.js:89,96` |
| Port déjà utilisé → message clair et arrêt | ✅ | `server.js:110-113` |
| Mot de passe Redis manquant → `NOAUTH` loggé + Fail-Open | ✅ | testé avec un Redis `requirepass` temporaire (README § 4) |
| `.env` incomplet pour le login → 500 explicite | ✅ | `apiRoutes.js:115` |

### B6. Aucun mot de passe ni secret dans le code

| Vérification | Statut | Preuve |
|---|---|---|
| Configuration dans `.env`, modèle `.env.example` sans secret | ✅ | `.env.example` (`REDIS_PASSWORD=` vide, `DEMO_PASSWORD=changez-moi`) |
| `.env` ignoré par Git | ✅ | `.gitignore:5` ; `git check-ignore -v .env` |
| `.env` jamais commité | ✅ | `git log --all -- .env` → vide |
| Mot de passe de démo réel absent de tout l'historique | ✅ | `git log --all -p \| grep <valeur>` → 0 occurrence |
| Aucun motif `password/secret/token = "..."` dans l'historique | ✅ | audit `git log --all -p` |
| Mot de passe Redis lu depuis `REDIS_PASSWORD` | ✅ | `redisClient.js:15` |
| Le script de test lit le mot de passe de démo dans `.env` | ✅ | `tests/common.py` (`env()`), `tests/bruteforce.py` |

### B7. Code clair, organisé, suivi avec Git

| Exigence | Statut | Preuve |
|---|---|---|
| Structure en couches (routes / middleware / services / utils) | ✅ | arborescence `src/` (`README.md` § 13) |
| Code commenté en français, surtout les commandes Redis | ✅ | tous les fichiers de `src/` |
| Historique Git : un commit par étape, messages conventionnels | ✅ | `git log --oneline` (`chore:`, `feat:`, `test:`, `docs:`) |
| `node_modules/`, `.venv/` non versionnés | ✅ | `.gitignore` ; `git ls-files` |
| Pas de dépendance inutile | ✅ | 3 dépendances : `express`, `ioredis`, `dotenv` ; tests : `requests` |

### B8. README d'installation et d'exécution

| Exigence | Statut | Preuve |
|---|---|---|
| Installation dans une VM Ubuntu 26.04 (VMware Workstation) **sans Docker ni WSL** | ✅ | `README.md` § 1–2 |
| Configuration, mot de passe Redis, base Redis 1 | ✅ | `README.md` § 3–4 |
| Lancement, routes, dashboard, `redis-cli -n 1` | ✅ | `README.md` § 6–9 |
| Chaque test et son résultat attendu, test de panne | ✅ | `README.md` § 10–11 |
| **Suffisant pour lancer le projet depuis zéro** | ✅ | vérifié : clone neuf → `npm install` → `.env` → `init-redis` → `npm start` → 6 tests CONFORME |

### B9. Scripts d'initialisation de la base, données fictives

| Exigence | Statut | Preuve |
|---|---|---|
| Script d'initialisation | ✅ | `scripts/init_redis.js` (`npm run init-redis`) ; + `HSETNX` automatique au démarrage |
| Données fictives uniquement | ✅ | produits et mesures inventés (`apiRoutes.js`), compte `demo`, IP privées `10.0.0.x` dans les tests |

### B10. Priorité à la modélisation Redis

| Exigence | Statut | Preuve |
|---|---|---|
| Modèle documenté : clé, type, commandes, TTL, justification | ✅ | `docs/redis-keys.md` |
| Modèle imposé respecté (`ratelimit:ip:<ip>:<route>`, `slidingwindow:…`, `rules:routes`, `stats:real` / `stats:test`) | ✅ | `docs/redis-keys.md` |

## C. Contraintes d'environnement

| Contrainte | Statut | Preuve |
|---|---|---|
| **Pas de Docker** (ni Dockerfile, ni docker-compose) | ✅ | `git ls-files \| grep -i docker` → aucun fichier |
| Redis natif dans la VM (apt, `systemctl enable --now redis-server`) | ✅ | `README.md` § 1 |
| Python via environnement virtuel (PEP 668) | ✅ | `README.md` § 1 ; `tests/requirements.txt` |
| Isolation des données des autres projets | ✅ | `REDIS_DB=1` ; reset par `SCAN MATCH` (jamais `FLUSHDB` / `FLUSHALL`) |

## D. Bonus et compléments

| Élément | Statut | Preuve |
|---|---|---|
| Fenêtre glissante (Sorted Set) | ✅ | `slidingWindowLimiter.js` ; `burst.py`, `multi_clients.py`, `bruteforce.py` CONFORMES aussi en mode `sliding` |
| Choix de l'algorithme par variable d'environnement **et** route admin | ✅ | `RATE_LIMIT_ALGORITHM` ; `PUT /admin/algorithm` ; dashboard |
| Test de panne documenté (Fail-Open prouvé) | ✅ | `docs/test-panne.md` ; `tests/panne_demo.sh` |
| Protection force brute sur `/api/login` | ✅ | `bruteforce.py` : bloqué à la 6e tentative |
| `trust proxy` désactivé par défaut, `true` refusé | ✅ | `server.js:59-67` (`parseTrustProxy`) ; `tests/proxy.py` |

## E. Limites connues (documentées dans le rapport)

| Limite | Statut | Où |
|---|---|---|
| Pendant une panne de Redis, les requêtes ne sont ni limitées ni comptées (Fail-Open) | ⚠️ choix assumé | `docs/test-panne.md` § 6 |
| `INCR` + `EXPIRE` non atomiques ensemble (filet de sécurité `TTL == -1`) ; `MULTI` + `ZREM` en deux temps | ⚠️ | `docs/redis-keys.md` ; perspective : script Lua |
| Routes `/admin` non authentifiées | ⚠️ prototype | `README.md` § 7 ; rapport § 10 |
| Algorithme actif conservé en mémoire (propre à une instance) | ⚠️ | `rulesService.js` |
| Une seule instance Redis (pas de réplication / Sentinel) | ⚠️ | rapport § 10 |
