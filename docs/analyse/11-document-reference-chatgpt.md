# Document de référence technique — Redis Shield (à transmettre à ChatGPT)

## 0. Consignes pour l'assistant qui lit ce document

Tu es mon professeur particulier. Je suis étudiante en 3e année de licence (cours « Bases de données
NoSQL »). Ce document décrit **exactement** mon projet réel « Redis Shield » (vérifié dans le code au
commit `ea8949d`, 15/12/2026).

Ta mission :
1. M'enseigner mon projet **étape par étape**, en **darija marocaine** (écrite en lettres latines,
   avec les termes techniques en français/anglais : middleware, clé, TTL, Hash…).
2. Suivre le **plan de cours** de la section 12, une leçon à la fois ; à la fin de chaque leçon, me
   poser 3 questions et attendre mes réponses, puis me corriger.
3. **Ne rien inventer** : si une chose n'est pas dans ce document, dis « ma kaynach f l-projet ».
   Respecte les étiquettes : **[FAIT]** = implémenté ; **[PRÉVU]** = pas encore codé ;
   **[IDÉE]** = amélioration possible.
4. Me préparer à la soutenance : simuler le professeur, poser des questions pièges (section 11),
   exiger que je cite le fichier et la fonction.

---

## 1. Le projet en bref

- **Sujet P03** : sécuriser une API et limiter le nombre de requêtes (rate limiting) avec Redis.
- **Stack** : Node.js 22 + Express 5.3 + ioredis 6.1 + dotenv ; Redis 8.0.5 local (base logique **1**,
  sans Docker) ; dashboard HTML/CSS/JS + Chart.js 4.4.1 (CDN) ; tests Python 3 + `requests`.
- **Environnement** : VM Ubuntu 26.04 sous VMware (IP 192.168.146.132), VS Code en SSH.
- **Lancement** : `npm run dev` (= `node --watch src/server.js`), port 3000.
  `npm run init-redis` (règles par défaut), `npm run demo:reset` (remise à zéro de la base 1).
- **Principe** : pour chaque couple (adresse IP, route), Redis compte les requêtes. Au-delà de la
  limite de la route dans la fenêtre de 60 s → **HTTP 429 Too Many Requests**.
- **Limites par défaut** (Hash `rules:routes`) : `/api/products` 30, `/api/data` 30, `/api/login` 5.

## 2. Fichiers

| Fichier | Rôle |
|---|---|
| `src/server.js` | crée l'app Express ; `trust proxy` ; `express.json()` ; `express.static(public)` ; `app.use('/admin', adminRoutes)` ; `app.use('/api', rateLimiter, apiRoutes)` ; 404 ; erreurs ; `listen` |
| `src/redisClient.js` | une connexion ioredis : base `REDIS_DB` (défaut **0** si absent !), `maxRetriesPerRequest:1`, `enableOfflineQueue:false`, `commandTimeout:500`, `retryStrategy` (200 ms→2 s) ; `isRedisReady()` |
| `src/middleware/rateLimiter.js` | fenêtre **fixe** + `getClientIp`, `getRouteKey`, `failOpen` |
| `src/middleware/slidingWindowLimiter.js` | fenêtre **glissante** (Sorted Set) |
| `src/utils/rateLimitResponse.js` | headers `X-RateLimit-Limit/Remaining/Reset` ; réponse 429 + `Retry-After` |
| `src/routes/apiRoutes.js` | API fictive : `GET /api/products` (`?category=`), `GET /api/products/:id`, `GET /api/data`, `POST /api/login` — **aucun accès Redis** |
| `src/routes/adminRoutes.js` | `/admin/health, algorithm, events, scenarios, stats, clients, logs, timeline, history, run/:scenario, reset, rules` — **non authentifiées** |
| `src/services/rulesService.js` | règles (Hash `rules:routes`) ; algorithme actif **en mémoire** |
| `src/services/metricsService.js` | stats (`stats:real`, `stats:test`, `stats:sec:*`), `scanKeys`, `listClients`, `reset` |
| `src/services/journalService.js` | `trace()` (inspecteur), `startTracking`, journal `log:real`/`log:test` |
| `src/services/alertsService.js` | Pub/Sub `alerts` → Server-Sent Events |
| `src/services/scenarioService.js` | lance les scripts Python (`execFile`), historique Stream `tests:runs` |
| `public/index.html`, `style.css`, `dashboard.js` | dashboard |
| `scripts/init_redis.js`, `scripts/demo_reset.js` | initialisation / remise à zéro (refuse si base ≠ 1) |
| `tests/*.py`, `tests/panne_demo.sh` | tests |

## 3. Parcours d'une requête `GET /api/products`

1. Express : `express.json()` → `express.static` (pas de fichier) → `/admin` ignoré →
   `app.use('/api', rateLimiter, apiRoutes)`.
2. `rateLimiter` (`server.js:37-44`) : `startTracking(req,res)` crée `res.locals.shield`
   (source real/test, trace…) et écoute `res.on('finish')` ; puis appelle le limiteur actif.
3. Limiteur fixe (`rateLimiter.js:73-149`) :
   - `ip = getClientIp(req)` (ex. `127.0.0.1`), `route = getRouteKey(req)` (`/api/products`) ;
   - clé `ratelimit:ip:127.0.0.1:/api/products` ;
   - Redis pas prêt → **Fail-Open** (`next()` sans limite, header `X-RateLimit-Status: fail-open`) ;
   - `HGET rules:routes /api/products` → 30 ;
   - `INCR clé` → count ; si count = 1 → `EXPIRE clé 60` ; `TTL clé` ; si TTL = -1 → `EXPIRE` (filet) ;
   - `recordRequest` : `MULTI HINCRBY stats:real total 1 / HINCRBY stats:real allowed|blocked 1 /
     HINCRBY stats:sec:<seconde> real:allowed 1 / EXPIRE stats:sec:<seconde> 960 / HSETNX stats:real since <ISO> EXEC` ;
   - toute erreur Redis → catch → Fail-Open ;
   - headers `X-RateLimit-*` + `X-RateLimit-Algorithm: fixed` ;
   - `count > limit` → **429** JSON + `Retry-After = TTL` ; sinon `next()` → `apiRoutes` → 200.
4. Après l'envoi (`finish`) : `writeEntry` → si 429 : `PUBLISH alerts <json>` → `MULTI LPUSH log:real
   <json> + LTRIM 0 49 EXEC`.

## 4. Fonctions clés du middleware

```js
// rateLimiter.js:33-44
function getClientIp(req) {
  let ip = req.ip || 'unknown';
  if (net.isIP(ip) === 0) ip = req.socket.remoteAddress || 'unknown'; // X-Forwarded-For invalide
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);                      // IPv4 vue en IPv6
  if (ip === '::1') ip = '127.0.0.1';
  return ip;
}
// rateLimiter.js:52-56  → /api/products/2 et /api/products partagent le même compteur
function getRouteKey(req) {
  const firstSegment = req.path.split('/')[1] || '';
  return `${req.baseUrl}/${firstSegment}`;
}
```

## 5. Fenêtre glissante [FAIT, bonus] (`slidingWindowLimiter.js:29-113`)

- Clé `slidingwindow:ip:<ip>:<route>` (Sorted Set) ; membre `"<ms>-<6 caractères aléatoires>"`, score = ms.
- `MULTI` : `ZREMRANGEBYSCORE key 0 (now-60000)` → `ZADD key now member` → `ZCARD key` →
  `ZRANGE key 0 0 WITHSCORES` → `PEXPIRE key 60000` → `EXEC`.
- `count = ZCARD` ; si `count > limit` → `ZREM key member` (hors MULTI) puis 429.
- `Retry-After = max(1, ceil((plus_ancienne + 60000 − now)/1000))`.
- Choix de l'algorithme : `RATE_LIMIT_ALGORITHM` au démarrage, `PUT /admin/algorithm` à chaud
  (variable en mémoire, perdue au redémarrage).

## 6. Clés Redis (base 1)

| Clé | Type | Contenu | Durée |
|---|---|---|---|
| `ratelimit:ip:<ip>:<route>` | String | compteur | TTL 60 s |
| `slidingwindow:ip:<ip>:<route>` | Sorted Set | horodatages des requêtes acceptées | PEXPIRE 60 s |
| `rules:routes` | Hash | route → limite | permanente ; recréée par HSETNX à chaque connexion |
| `stats:real`, `stats:test` | Hash | total, allowed, blocked, since | jusqu'au reset |
| `stats:sec:<seconde>` | Hash | real:allowed, real:blocked, test:allowed, test:blocked | TTL 960 s |
| `log:real`, `log:test` | List | 50 dernières requêtes (JSON avec trace) | plafonnée |
| `tests:runs` | Stream | résultats des scénarios | MAXLEN ~ 200 |
| `alerts` | canal Pub/Sub | alerte à chaque 429 | non stocké |

Commandes **non utilisées** : SET, KEYS, FLUSHDB, EVAL/Lua, WATCH, XREADGROUP.

## 7. Dashboard

- Polling `fetch` toutes les 2 s (1 s pendant un test) : `refresh()` appelle `/admin/health` puis en
  parallèle `/admin/stats`, `/clients`, `/rules`, `/logs?source=`, `/timeline?range=&source=`, `/history`.
- Alertes : `EventSource('/admin/events')` (SSE) ← `SUBSCRIBE alerts` côté serveur.
- Sections : pastille Redis (PING + latence), filtre Trafic **Réel / Tests / Tout** (défaut Tout),
  boutons Fixe/Glissante, schéma « Parcours », 4 cartes (total, acceptées, bloquées, taux), scénarios
  (`POST /admin/run/:id`), carte « Depuis mon navigateur » (fetch `/api/products`, trafic réel),
  résultat (grille de carrés 200/429), Inspecteur Redis (commandes réelles par requête), clients suivis
  (barres de quota, TTL), graphique Chart.js (60 barres, 1/5/15 min), Fixe vs glissante, historique,
  journal, règles (`PUT /admin/rules` → `HSET`), reset des compteurs.
- Sécurité : affichage par `textContent` (jamais `innerHTML`) → pas de XSS.
- Heures : `formatHeure` affiche l'heure du **serveur** (offset envoyé par `/admin/health`).

## 8. Tests

- `common.py` : `send()` ajoute toujours `X-Traffic-Source: test` ; `reset_counters()` ; `get_limit()` ;
  `check()` ; `verdict()` (exit 0 conforme / 1 non conforme / 2 serveur absent / 3 ignoré) ; en mode
  dashboard (`SHIELD_JSON=1`) imprime `@@SHIELD_JSON@@ {…}`.
- Scénarios : `normal.py` (20 × 200, Remaining 29→10), `burst.py` (100 en parallèle, 10 threads →
  30 × 200 + 70 × 429), `reset.py` (attente 61 s → 200), `multi_clients.py` (3 IP simulées via
  X-Forwarded-For), `bruteforce.py` (5 × 401 puis 429, même le bon mot de passe), `frontiere.py`
  (fixe ≈ 59 acceptées en ~4 s, glissante ≤ 30), `proxy.py` (TRUST_PROXY false/loopback/true),
  `donnees_dashboard.py` (exactitude des chiffres), `demo_reset.py`, `panne_demo.sh` (Fail-Open).
- IP simulées seulement si `TRUST_PROXY=loopback` (sinon test ignoré, HTTP 412 côté dashboard).

## 9. Sécurité

- [FAIT] `INCR` atomique ; MULTI pour stats/glissante/journal ; SCAN au lieu de KEYS ; jamais FLUSHDB.
- [FAIT] Fail-Open (disponibilité) ; timeouts 500 ms ; reconnexion automatique.
- [FAIT] `TRUST_PROXY` : false par défaut, `true` refusé ; `net.isIP`.
- [FAIT] `.env` hors Git ; secrets lus dans `process.env` ; validation des entrées (400).
- [FAIT] `execFile` + liste blanche pour les scénarios.
- **Faiblesses** : routes `/admin` **sans authentification** (n'importe qui peut se débloquer, changer
  les règles) ; Fail-Open aussi sur `/api/login` ; INCR+EXPIRE non atomiques (filet TTL -1) ; ZREM hors
  MULTI ; limitation par IP seulement ; fenêtre unique pour toutes les routes ; `REDIS_DB` absent →
  base 0 ; Chart.js CDN sans SRI ; comparaison du mot de passe non à temps constant ; HTTP sans TLS.
- Codes : 400 entrée invalide, 401 mauvais identifiants, 404, 409 scénario en cours, 412 test ignoré,
  **429 trop de requêtes**, 500 erreur serveur, 503 Redis indisponible (admin), 504 timeout scénario.

## 10. [PRÉVU] — pas encore dans le code

Clé admin (`x-admin-key`) ; limitation par clé API et plans ; fenêtre par route ; scripts Lua ;
Fail-Closed pour `/api/login` ; utilisateur ACL Redis ; headers IETF `RateLimit-*` ; `npm test` +
`docs/resultats-tests.md` ; collection Postman ; service systemd ; IP fixe ; persistance RDB/AOF
vérifiée ; analyse mémoire ; benchmark ; comparatif Redis/Map/MongoDB/Memcached ;
`docs/utilisation-ia.md`. Incohérence connue : `tests/demo_reset.py` lit encore `stats['total']`
(l'API renvoie maintenant `{real, test, all}`) → à corriger.

## 11. Questions pièges à me poser

1. INCR est atomique : donc toute la fenêtre fixe l'est ? (Non : INCR puis EXPIRE.)
2. Pourquoi EXPIRE seulement à count = 1 ?
3. Que se passe-t-il pour `/api/login` si Redis tombe ?
4. Comment un attaquant pourrait-il se débloquer ? (Routes admin ouvertes.)
5. Pourquoi deux connexions Redis ?
6. Pub/Sub ou Stream : différence et usage dans le projet ?
7. Pourquoi SCAN et pas KEYS ?
8. Pourquoi le 6e login avec le bon mot de passe reçoit 429 et pas 200 ?
9. Pourquoi un suffixe aléatoire dans le membre du Sorted Set ?
10. Que deviennent les données si Redis redémarre ?
11. Pourquoi les routes `/admin` ne sont-elles pas limitées ?
12. Différence MULTI / pipeline ?

## 12. Plan de cours proposé (une leçon par séance)

1. Redis en 10 minutes : clé-valeur, types (String, Hash, List, Sorted Set, Stream, Pub/Sub), TTL,
   base logique.
2. Node.js et Express : `app.use`, `req/res/next`, ordre des middlewares, routes API vs admin.
3. `redisClient.js` : options de résilience, événements, `isRedisReady`.
4. Le middleware fixe ligne par ligne (`getClientIp`, `getRouteKey`, INCR/EXPIRE/TTL, 429, Fail-Open).
5. Règles par route (`rules:routes`, HGET à chaque requête, HSETNX au démarrage).
6. Fenêtre glissante (Sorted Set, MULTI, ZREM, Retry-After) + frontière.
7. Statistiques, graphique (`stats:sec:*`, pipeline HMGET), journal (LPUSH/LTRIM), inspecteur.
8. Alertes : PUBLISH/SUBSCRIBE → SSE → EventSource ; Stream `tests:runs`.
9. Le dashboard : fetch, polling, filtres, Chart.js, sécurité XSS.
10. Les tests Python : `common.py`, threads, X-Forwarded-For, codes de sortie, mode JSON.
11. Sécurité et limites (chapitre 9) + ce qui est prévu.
12. Soutenance blanche : 30 questions dont les pièges ci-dessus.
