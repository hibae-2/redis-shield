# Chapitre 3 — Inventaire complet des fonctions

Format de chaque fiche :
**Objectif** · **Paramètres** · **Retour** · **Appelle** · **Redis** · **Quand** · **Exemple**.
« — » = aucun. Toutes les fonctions listées sont **[IMPLÉMENTÉ]**.

---

## 3.1 `src/server.js`

### Callback `redis.on('ready', async () => …)` — l. 24-33
- **Objectif** : recréer les règles par défaut manquantes à chaque (re)connexion.
- **Paramètres** : — · **Retour** : — (promesse ignorée)
- **Appelle** : `ensureDefaultRules()` ; `console.log` / `console.warn`
- **Redis** : `MULTI` + 3 × `HSETNX rules:routes …` + `EXEC`
- **Quand** : connexion initiale puis chaque reconnexion après une panne.
- **Exemple** : Redis redémarre vide → log `[Règles] Règles par défaut recréées (HSETNX) : /api/products, /api/data, /api/login`.

### `rateLimiter(req, res, next)` — l. 37-44
- **Objectif** : aiguiller vers la fenêtre fixe ou glissante (chapitre 2.2).
- **Retour** : la valeur du limiteur choisi · **Appelle** : `startTracking`, `getAlgorithm`, `slidingWindowLimiter` ou `fixedWindowLimiter`
- **Redis** : celles du limiteur · **Quand** : chaque requête `/api/*`.

### `parseTrustProxy(value)` — l. 59-66
- **Objectif** : convertir `TRUST_PROXY` en valeur acceptée par Express.
- **Paramètres** : chaîne du `.env` · **Retour** : `false`, `'loopback'` ou liste d'IP ; **lève une erreur** si `'true'`.
- **Redis** : — · **Quand** : une fois au démarrage (l. 67).
- **Exemple** : `''` → `false` ; `'loopback'` → `'loopback'` ; `'true'` → `Error('TRUST_PROXY=true est refusé…')` → le serveur ne démarre pas (prouvé par `tests/proxy.py`).

### Middleware 404 anonyme `(req, res) => …` — l. 89-91
- Renvoie `404 { error: 'Route introuvable', path }` si aucune route n'a répondu.

### Gestionnaire d'erreurs anonyme `(err, req, res, next) => …` — l. 96-102
- **4 paramètres** = Express le reconnaît comme gestionnaire d'erreurs.
- `err.type === 'entity.parse.failed'` (JSON invalide) → 400 ; sinon log + 500.

### Callback `app.listen(PORT, (err) => …)` — l. 107-117
- Si `err` (ex. `EADDRINUSE`) → message + `process.exit(1)` ; sinon log « démarré sur … ».

---

## 3.2 `src/redisClient.js`

### `retryStrategy(times)` — l. 54-56
- **Objectif** : délai avant chaque tentative de reconnexion. **Retour** : `min(times × 200, 2000)` ms.
- **Exemple** : tentative 1 → 200 ms, 5 → 1000 ms, 20 → 2000 ms.

### Écouteurs `ready` (l. 66-69), `error` (l. 73-78), `reconnecting` (l. 81-85)
- Affichent l'état de la connexion **une seule fois** par panne (variable `errorAlreadyLogged`).
- L'écouteur `error` est **obligatoire** : sans lui Node afficherait « Unhandled error event ».

### `isRedisReady()` — l. 89-91
- **Retour** : `redis.status === 'ready'` (booléen). **Redis** : aucune commande.
- **Quand** : au début de chaque limiteur, dans la garde admin, dans `writeEntry`.

---

## 3.3 `src/utils/rateLimitResponse.js`

### `setRateLimitHeaders(res, { limit, remaining, resetSeconds })` — l. 13-17
- Ajoute `X-RateLimit-Limit`, `X-RateLimit-Remaining` (≥ 0), `X-RateLimit-Reset` (≥ 0). Retour : —.
- Exemple : limit 30, count 12, ttl 48 → `30 / 18 / 48`.

### `sendTooManyRequests(res, { limit, retryAfter, route })` — l. 24-33
- Ajoute `Retry-After` (≥ 1) et envoie `429` + JSON. **Retour** : l'objet `res`.

---

## 3.4 `src/middleware/rateLimiter.js`
(détail ligne par ligne au chapitre 2.3)

| Fonction | Lignes | Paramètres → retour | Redis | Exemple |
|---|---|---|---|---|
| `getClientIp(req)` | 33-44 | req → chaîne IP | — | `::ffff:192.168.146.1` → `192.168.146.1` |
| `getRouteKey(req)` | 52-56 | req → `/api/<segment>` | — | `/api/products/2` → `/api/products` |
| `failOpen(req,res,next,route,reason)` | 63-69 | → appelle `next()` | — | header `X-RateLimit-Status: fail-open` |
| `fixedWindowLimiter(req,res,next)` | 73-149 | middleware async | `HGET`, `INCR`, `EXPIRE`, `TTL`, (`EXPIRE`), `MULTI…` de `recordRequest` | 31e requête → 429 |

---

## 3.5 `src/middleware/slidingWindowLimiter.js`

### `slidingWindowLimiter(req, res, next)` — l. 29-113
- **Objectif** : limiter sur les 60 **dernières** secondes glissantes.
- **Appelle** : `getClientIp`, `getRouteKey`, `isRedisReady`, `failOpen`, `getLimitForRoute`, `trace`, `recordRequest`, `setRateLimitHeaders`, `sendTooManyRequests`.
- **Redis** : `HGET` ; `MULTI ZREMRANGEBYSCORE / ZADD / ZCARD / ZRANGE 0 0 WITHSCORES / PEXPIRE EXEC` ; `ZREM` si refus ; `MULTI` des stats.
- **Exemple** : 30 requêtes acceptées entre t=0 et t=10 s ; à t=20 s la 31e → ZCARD 31 → ZREM → 429, `Retry-After = ceil((t0 + 60000 − now)/1000) = 40`.

---

## 3.6 `src/routes/apiRoutes.js`

| Handler | Lignes | Objectif | Codes possibles |
|---|---|---|---|
| `GET /products` `(req,res)=>…` | 29-48 | liste ; filtre `?category=` validé contre `CATEGORIES` | 200, 400 |
| `GET /products/:id` | 53-67 | un produit ; `/^\d+$/` sinon 400 | 200, 400, 404 |
| `GET /data` | 72-80 | mesures aléatoires (température, humidité) | 200 |
| `POST /login` | 89-125 | compare à `DEMO_USERNAME`/`DEMO_PASSWORD` du `.env` | 200, 400, 401, 500 |

- Callback `PRODUCTS.map((p) => p.category)` (l. 23) + `new Set` → `CATEGORIES = ['informatique','audio','maison']`.
- **Aucune commande Redis** dans ce fichier.
- Exemple : `GET /api/products?category=jeux` → 400 `{ error: 'Catégorie invalide', allowed: [...] }`.

---

## 3.7 `src/routes/adminRoutes.js` (toutes des fonctions anonymes de route)

| Route / fonction | Lignes | Appelle | Redis | Retour JSON (exemple) |
|---|---|---|---|---|
| `GET /health` | 35-69 | `redis.ping`, `getAlgorithm`, `getClientIp`, `os.networkInterfaces` | `PING` | `{status:'ok', redis:{connected:true, reply:'PONG', latencyMs:1}, algorithm, trustProxy, serverTime, utcOffsetMinutes:0, yourIp, serverIps:['192.168.146.132'], port:3000}` ; 503 `{status:'degraded', mode:'fail-open'}` |
| callback `.filter((a) => a && a.family==='IPv4' && !a.internal)` | 57-58 | — | — | garde les IPv4 réseau |
| `GET /algorithm` | 75-77 | `getAlgorithm` | — | `{algorithm:'fixed', available:['fixed','sliding']}` |
| `PUT /algorithm` | 79-87 | `setAlgorithm` | — | 400 si invalide |
| `GET /events` | 93 | `sseHandler` | — | flux SSE |
| `GET /scenarios` | 96-98 | `listScenarios` | `XREVRANGE` | `{running, scenarios:[…]}` |
| **garde** `router.use((req,res,next)=>…)` | 104-109 | `isRedisReady` | — | 503 si Redis absent, sinon `next()` |
| `GET /stats` | 114-116 | `getStats` | pipeline `HGETALL` ×2 | `{real:{…}, test:{…}, all:{…}}` |
| `GET /clients` | 121-124 | `listClients` | `SCAN`, pipeline | `{count, clients}` |
| `GET /logs` | 129-135 | `parseSource`, `getJournal` | `LRANGE` | `{source, max:50, count, entries}` |
| `GET /timeline` | 140-149 | `parseSource`, `getTimeline` | pipeline `HMGET` | `{range, source, bucketSeconds, points}` |
| `GET /history` | 154-157 | `getHistory(50)` | `XREVRANGE` | `{key:'tests:runs', count, runs}` |
| `POST /run/:scenario` | 162-180 | `isKnown`, `runScenario` | `XADD` | résultat du script ; 404/409/412/500/504 |
| `POST /reset` | 187-196 | `metrics.reset(scope)` | `SCAN`, `DEL`, `HDEL`, `HSET` | `{message, scope, countersDeleted, statsReset, since}` |
| `GET /rules` | 201-203 | `getAllRules` | `HGETALL` | `{defaultLimit:30, rules:{…}}` |
| `PUT /rules` | 211-235 | `ROUTE_REGEX.test`, `parseLimit`, `setRule`, `getAllRules` | `HSET`, `HGETALL` | 400 si route/limite invalides |
| gestionnaire d'erreurs `(err,req,res,next)` | 242-245 | — | — | 503 `Redis indisponible ou erreur Redis` |

**Incohérence mineure** : le commentaire `adminRoutes.js:189` dit « une des 3 valeurs » alors que
`RESET_SCOPES` (l. 185) en contient 5.

---

## 3.8 `src/services/rulesService.js`

### `parseLimit(value)` — l. 36-45
- **Retour** : entier 1–10000, ou `null`. Accepte `30` ou `"30"`.
- **Exemple** : `"0"` → null ; `"abc"` → null ; `30.5` → null ; `"5"` → 5.

### `getLimitForRoute(route)` — l. 52-57
- **Redis** : `HGET rules:routes <route>`. **Retour** : limite, ou `DEFAULT_LIMIT` si absente/invalide.
- **Quand** : à **chaque** requête `/api/*`.

### `getAllRules()` — l. 63-71
- **Redis** : `HGETALL rules:routes`. **Retour** : `{ '/api/products': 30, … }` (convertis en nombres).
- **Quand** : `GET/PUT /admin/rules`, `listClients`.

### `setRule(route, limit)` — l. 77-80
- **Redis** : `HSET rules:routes <route> <limit>`. **Quand** : `PUT /admin/rules`.

### `ensureDefaultRules()` — l. 90-99
- **Redis** : `MULTI` + `HSETNX` ×3 + `EXEC`. **Retour** : routes recréées (celles où HSETNX a renvoyé 1).
- Callback `routes.filter((route, i) => results[i][1] === 1)`.

### `getAlgorithm()` l. 113-115 / `setAlgorithm(name)` l. 117-121
- Variable `currentAlgorithm` **en mémoire** (pas Redis). `setAlgorithm` renvoie `false` si nom invalide.
- Conséquence : valeur perdue au redémarrage (revient à `RATE_LIMIT_ALGORITHM`).

---

## 3.9 `src/services/metricsService.js`

| Fonction | Lignes | Paramètres → retour | Redis | Quand |
|---|---|---|---|---|
| `statsKey(source)` | 19 | `'real'` → `'stats:real'` | — | partout |
| `logKey(source)` | 20 | `'test'` → `'log:test'` | — | journal, reset |
| `nowIso()` | 40 | → `"2026-12-15T10:00:00.000Z"` | — | `since` |
| `sourceOf(req)` | 43-45 | req → `'test'` si `X-Traffic-Source: test`, sinon `'real'` | — | `startTracking` |
| `recordRequest(allowed, source)` | 53-79 | → liste `{cmd,result}` ×5 | `MULTI HINCRBY×3, EXPIRE, HSETNX EXEC` | chaque requête limitée (non Fail-Open) |
| `parseSource(value, fallback='real')` | 82-85 | → `'real'/'test'/'all'` ou `null` | — | `/logs`, `/timeline` |
| `getTimeline(range, source)` | 93-122 | → `{range, source, bucketSeconds, points[60]}` | pipeline `HMGET stats:sec:<t> real:allowed real:blocked test:allowed test:blocked` × `range` | `/admin/timeline` |
| `summarize(total, allowed, blocked, since)` | 125-133 | → objet avec `blockedRate` arrondi à 0,1 % | — | `getStats` |
| `getStats()` | 140-159 | → `{real, test, all}` | pipeline `HGETALL stats:real`, `HGETALL stats:test` | `/admin/stats` |
| `scanKeys(pattern)` | 169-180 | motif → clés uniques | `SCAN cursor MATCH p COUNT 100` en boucle | clients, reset, demo:reset |
| `parseCounterKey(key, prefix)` | 188-193 | → `{ip, route}` ou null (coupe sur `":/"`) | — | `listClients` |
| `listClients()` | 199-258 | → tableau trié par `count` décroissant | 2 × `SCAN`, pipeline `GET`+`TTL` / `ZCOUNT`+`PTTL`, `HGETALL rules:routes` | `/admin/clients` |
| `addClient(...)` (interne) | 225-240 | ajoute un client ; ignore TTL -2 | — | dans `listClients` |
| `deleteByPattern(pattern)` | 264-272 | → nombre supprimé | `SCAN` + `DEL` par 100 | reset counters |
| `resetSource(source)` | 280-290 | → `since` | `DEL stats:<s> log:<s>`, `SCAN stats:sec:*`, pipeline `HDEL`, `HSET since` | reset real/test/stats/all |
| `reset(scope)` | 301-316 | → `{countersDeleted, statsReset, since}` | via les précédentes + `DEL stats:global log:requests` | `POST /admin/reset` |

Exemples :
- `getTimeline(300,'test')` → `bucketSeconds = 5`, 300 `HMGET` envoyés **en un aller-retour**, regroupés en 60 barres de 5 s.
- `parseCounterKey('ratelimit:ip:10.0.0.1:/api/products','ratelimit:ip:')` → `{ip:'10.0.0.1', route:'/api/products'}`.
- `listClients` marque `blocked` : fixe → `count > limit` ; glissante → `count >= limit` (les refusées sont retirées, donc « plein » = bloqué).

---

## 3.10 `src/services/journalService.js`

| Fonction | Lignes | Rôle | Redis |
|---|---|---|---|
| `trace(res, cmd, result)` | 36-40 | ajoute une commande à la trace | — |
| `formatResult(value)` | 43-48 | `(nil)`, `[a, b]`, tronque à 60 caractères | — |
| `startTracking(req, res)` | 54-76 | crée `res.locals.shield`, écoute `finish` | — |
| callback `res.on('finish', …)` | 70-75 | lance `writeEntry`, ignore ses erreurs | — |
| `writeEntry(req, res)` | 79-127 | construit l'entrée ; `PUBLISH` si 429 ; `MULTI LPUSH + LTRIM 0 49` | `PUBLISH alerts`, `LPUSH`, `LTRIM` |
| `readList(key, count)` | 130-141 | `LRANGE key 0 count-1` + `JSON.parse` (ignore les éléments invalides) | `LRANGE` |
| `getJournal(source, count)` | 148-152 | `'all'` : lit les 2 listes (`Promise.all`), trie par `at` décroissant, garde 50 | `LRANGE` ×1 ou ×2 |

Exemple d'entrée stockée dans `log:real` :
```json
{"id":"1797329000123-k3f9x","at":"2026-12-15T10:03:20.123Z","method":"GET","path":"/api/products",
 "ip":"192.168.146.1","source":"real","route":"/api/products","status":429,"algorithm":"fixed",
 "count":31,"limit":30,"resetSeconds":41,"ms":3,"trace":[{"cmd":"HGET rules:routes /api/products","result":"30"}, …]}
```

---

## 3.11 `src/services/alertsService.js`

| Fonction | Lignes | Rôle | Redis |
|---|---|---|---|
| `subscriber = redis.duplicate({enableOfflineQueue:true})` | 32 | 2e connexion dédiée au mode abonné | — |
| écouteurs `error` / `ready` | 35-43 | log unique des erreurs | — |
| `.subscribe(CHANNEL).then/.catch` | 46-49 | s'abonne au canal `alerts` au chargement | `SUBSCRIBE alerts` |
| écouteur `message (channel, message)` | 52-55 | relaie chaque message aux navigateurs | — |
| `publishAlert(alert)` | 61-63 | `PUBLISH alerts <json>` → nb d'abonnés | `PUBLISH` |
| `broadcast(event, data)` | 66-70 | écrit `event: …\ndata: …\n\n` à chaque client SSE | — |
| `sseHandler(req, res)` | 75-94 | ouvre le flux SSE, `retry: 3000`, événement `hello`, ping toutes les 20 s, nettoyage au `close` | — |

---

## 3.12 `src/services/scenarioService.js`

| Fonction | Lignes | Rôle | Redis |
|---|---|---|---|
| `saveRun(result)` | 86-101 | enregistre un résultat | `XADD tests:runs MAXLEN ~ 200 * scenario … total … ok … blocked … verdict … duree_ms … avg_ms … [extra]` |
| `parseRun([id, flat])` | 104-113 | entrée Stream → objet ; `at` tiré de l'ID | — |
| `getHistory(count=50)` | 119-122 | derniers tests | `XREVRANGE tests:runs + - COUNT n` |
| `listScenarios()` | 125-139 | liste blanche + dernier résultat de chacun | via `getHistory(200)` (erreur → `[]`) |
| `isKnown(name)` | 141-143 | `Object.hasOwn(SCENARIOS, name)` (liste blanche) | — |
| `runScenario(name, baseUrl)` | 149-212 | lance le script Python avec `execFile` (sans shell), timeout, un seul à la fois (409) | `XADD` à la fin |
| callback `execFile(…, (error, stdout, stderr) => …)` | 169-209 | timeout → 504 ; pas de ligne `@@SHIELD_JSON@@` → 500 ; `skipped` → 412 ; sinon `verdict` + `saveRun` | — |

Exemple : `parseRun(['1797018732051-0', ['scenario','burst','total','100',…]])` → `{id, scenario:'burst', total:100, at:'2026-12-…Z', …}`.

---

## 3.13 `scripts/init_redis.js` et `scripts/demo_reset.js`

| Fonction | Fichier:lignes | Rôle | Redis |
|---|---|---|---|
| `waitForRedis(timeoutMs=3000)` | init_redis.js:18-27 / demo_reset.js:40-49 | attend `ready` (sinon erreur après 3 s) | — |
| `main()` | init_redis.js:29-40 | écrit les règles par défaut puis les relit | `HSET rules:routes …` (multi-champs), `HGETALL` |
| `.then(() => redis.quit())` / `.catch` | init_redis.js:42-51 | ferme la connexion (sinon le script ne se termine pas) | `QUIT` |
| contrôle de base | demo_reset.js:32-37 | **refuse si `db !== 1`** (code 2) avant toute commande | — |
| `deletePattern(pattern)` | demo_reset.js:52-59 | SCAN + DEL par 100 | `SCAN`, `DEL` |
| `main()` | demo_reset.js:61-107 | supprime compteurs, `stats:sec:*`, stats, journaux, Stream, anciennes clés ; remet les règles | `LLEN`, `XLEN`, `DEL`, `HGETALL`, `MULTI DEL+HSET EXEC`, `DBSIZE` |

---

## 3.14 `public/dashboard.js` (navigateur)

| Fonction | Lignes | Objectif | Appelle / route HTTP |
|---|---|---|---|
| `$(id)` | 20 | raccourci `document.getElementById` | — |
| `el(tag, props, children)` | 30-41 | crée un élément DOM ; texte via `createTextNode` (**anti-XSS**) | — |
| `icon(name)` | 44-52 | `<svg><use href="#i-name">` (sprite de index.html) | — |
| `statusBadge(status)` | 55-59 | badge 200 vert / 429 rouge / autre orange | `el`, `icon` |
| `formatHeure(ts, avecDate)` | 73-78 | heure du **serveur** (offset + `timeZone:'UTC'`) | — |
| `fmtNumber(n)` | 79 | `1234` → `"1 234"` | — |
| `api(path, options)` | 85-93 | `fetch` → `{ok, status, data}` ; jamais d'exception (status 0 si serveur injoignable) | `fetch` |
| `toast(title, detail, type)` | 96-104 | notification bas-droite, 4 s | `removeLater` |
| `removeLater(node, ms)` | 106-112 | animation de sortie puis suppression | — |
| `renderHealth(health)` | 122-161 | pastille Redis, latence, bannière Fail-Open, offset horaire, IP, URL réelle | `setBanner`, `setAlgorithmButtons`, `renderScenarios` |
| `setBanner(text)` | 163-166 | affiche / cache la bannière rouge | — |
| `setAlgorithmButtons(algorithm)` | 168-176 | bouton actif + commandes du nœud Redis | — |
| `changeAlgorithm(algorithm)` | 179-187 | `PUT /admin/algorithm` | `api` |
| `flash(names, ms)` | 194-202 | allume des nœuds du schéma « Parcours » | — |
| `setFlowRunning(running, caption)` | 204-207 | animation du parcours pendant un test | — |
| `applySourceLabels(source)` | 220-227 | textes dépendant du filtre Trafic | — |
| `setTrafficSource(source)` | 229-235 | change le filtre puis `refresh()` | `refresh` |
| `sourceBadge(source)` | 238-240 | badge « réel » / « test » | — |
| `renderStats(allStats)` | 246-268 | 4 cartes + message « aucune requête réelle » | `formatHeure`, `fmtNumber` |
| `resetStats()` | 271-284 | `confirm` puis `POST /admin/reset?scope=real\|test\|stats` | `api` |
| `loadScenarios()` | 296-305 | `GET /admin/scenarios` | `renderScenarios`, `renderCompare` |
| `renderScenarios()` | 307-343 | cartes de scénarios + bouton Lancer + note IP simulées | `renderBrowserCard` |
| `renderBrowserCard()` | 350-362 | carte « Depuis mon navigateur » (1 / 35 requêtes) | `sendFromBrowser` |
| `sendFromBrowser(n)` | 365-416 | n × `fetch('/api/products')` **séquentiels**, lit les headers X-RateLimit | `renderResult`, `refresh` |
| `runScenario(id)` | 419-450 | bascule le filtre sur Tests, `POST /admin/run/:id`, affiche le résultat | `api`, `renderResult`, `renderCompare`, `loadHistory` |
| `setInterval` minuteur | 453-456 | compteur « 12 s » du scénario en cours | — |
| `statusClass(status)` | 461-466 | classe CSS d'un carré | — |
| `renderResult(r)` | 468-531 | verdict, méta, barre de synthèse, grille de carrés, vérifications | `el`, `flash` |
| `commandKind(name)` | 541-547 | couleur par famille (Z, H, PUBLISH, L, autre) | — |
| `renderJournal(entries)` | 549-585 | tableau du journal + détection des nouvelles lignes | `renderInspector` |
| `selectEntry(id)` | 587-593 | sélection d'une ligne | `renderInspector` |
| `renderInspector()` | 595-635 | liste des 12 dernières + détail des commandes Redis de l'entrée | — |
| `renderClients(clients)` | 642-671 | barres de quota + TTL | — |
| `setInterval` TTL | 674-679 | décompte local du TTL toutes les 250 ms | — |
| `hatchPattern(color)` | 687-702 | motif hachuré (canvas) pour les 429 | — |
| `initChart()` | 704-738 | crée le graphique Chart.js (ou message si CDN absent) | `new Chart` |
| `renderTimeline(data)` | 743-763 | met à jour labels/données, `chart.update('none')` | `formatHeure` |
| `loadTimeline()` | 765-768 | `GET /admin/timeline?range=&source=` | `api` |
| `loadHistory()` | 773-796 | `GET /admin/history` → tableau | `api` |
| `startAlerts()` | 803-835 | `new EventSource('/admin/events')`, regroupe les toasts par IP+route | — |
| `renderCompare(result)` | 840-874 | barres fixe vs glissante (résultat Frontière) | — |
| `renderRules(rules)` | 881-904 | champs de saisie par route (sans écraser une saisie en cours) | `saveRule` |
| `saveRule(route, value)` | 907-923 | validation locale puis `PUT /admin/rules` | `api` |
| `resetCounters()` | 926-935 | `POST /admin/reset?scope=counters` | `api` |
| `refresh()` | 942-960 | health puis 6 requêtes **en parallèle** (`Promise.all`) | toutes les `render*` |
| `schedulePoll(delay)` | 963-971 | boucle `setTimeout` : 1 s pendant un test, 2 s sinon | `refresh` |
| `initSidebar()` | 976-995 | menu mobile + lien actif (IntersectionObserver) | — |
| démarrage | 1000-1024 | branche les clics, `initChart`, `startAlerts`, `loadScenarios`, `schedulePoll(0)` | — |

---

## 3.15 Fonctions Python (`tests/common.py`) — détail au chapitre 7

| Fonction | Lignes | Rôle |
|---|---|---|
| `env(name, default)` | 16-34 | lit une variable (environnement puis `.env`) |
| `title`, `info`, `warn` | 65-74 | affichage coloré |
| `color_status(code)` | 77-85 | code HTTP coloré |
| `check(label, condition)` | 88-93 | ✔/✘ + ajoute à `CHECKS` |
| `check_server()` | 99-111 | `GET /admin/health`, exit 2 si injoignable |
| `skip(reason)` | 114-122 | test ignoré, exit 3 |
| `require_trust_proxy(health)` | 125-133 | skip si `trustProxy` faux |
| `get_limit(route)` | 136-142 | `GET /admin/rules` |
| `reset_counters()` | 145-155 | `POST /admin/reset?scope=counters` |
| `send(method, path, headers, json, tag)` | 161-172 | envoie + mémorise dans `RESULTS` |
| `_send(...)` | 180-198 | `requests.request` avec `X-Traffic-Source: test`, mesure le temps |
| `json_summary(conform)` | 204-222 | résumé JSON pour le dashboard |
| `verdict(conform, note)` | 225-233 | affiche le verdict, ligne `@@SHIELD_JSON@@`, exit 0/1 |
