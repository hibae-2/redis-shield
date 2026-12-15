# Chapitre 2 — Le middleware de rate limiting (analyse ligne par ligne)

Fichiers analysés :
- `src/server.js` (fonction d'aiguillage `rateLimiter`, l. 37-44 ; montage l. 86)
- `src/middleware/rateLimiter.js` (fenêtre fixe, 151 lignes)
- `src/middleware/slidingWindowLimiter.js` (fenêtre glissante, 115 lignes)
- `src/utils/rateLimitResponse.js` (headers et 429, 35 lignes)
- `src/services/journalService.js` → `startTracking`, `trace` (appelés par le middleware)

---

## 2.1 [THÉORIE] Qu'est-ce qu'un middleware Express ?

Un middleware est une **fonction `(req, res, next)`** qu'Express appelle pour chaque requête qui
correspond à son chemin. Elle peut :
1. **lire / modifier** `req` (la requête) et `res` (la réponse) ;
2. **terminer** la requête en envoyant une réponse (`res.json(...)`, `res.status(429)...`) ;
3. ou **passer la main** au middleware suivant en appelant `next()`.

Si la fonction ne fait ni 2 ni 3, la requête reste bloquée (le client attend indéfiniment).

- `req` : méthode, URL, headers (`req.get('X-Traffic-Source')`), IP (`req.ip`), corps (`req.body`)…
- `res` : permet d'envoyer la réponse (`res.status()`, `res.set()`, `res.json()`), et `res.locals`
  est un objet libre pour **partager des données entre middlewares** d'une même requête.
- `next` : fonction fournie par Express ; `next()` = « au suivant » ; `next(err)` = « va au
  gestionnaire d'erreurs ».

### `app.use()`
`app.use([chemin], fn1, fn2, …)` enregistre des middlewares. Express les essaie **dans l'ordre
d'enregistrement**. Avec un chemin (`'/api'`), seuls les URL qui commencent par ce préfixe passent,
et à l'intérieur `req.baseUrl` vaut `'/api'` et `req.path` vaut le reste (`'/products/2'`).

Dans le projet (`src/server.js`) :

| Ligne | Appel | Effet |
|---|---|---|
| 71 | `app.use(express.json())` | middleware intégré : remplit `req.body` si le corps est du JSON |
| 76 | `app.use(express.static(...public))` | sert `index.html`, `style.css`, `dashboard.js` |
| 80 | `app.use('/admin', adminRoutes)` | un `Router` est lui-même un middleware |
| 86 | `app.use('/api', rateLimiter, apiRoutes)` | **2 middlewares en chaîne** : limiteur puis routes |
| 89 | `app.use((req, res) => 404)` | atteint seulement si personne n'a répondu avant |
| 96 | `app.use((err, req, res, next) => …)` | **4 paramètres** = gestionnaire d'erreurs |

---

## 2.2 La fonction d'aiguillage `rateLimiter` — `src/server.js:37-44`

```js
37 function rateLimiter(req, res, next) {
39   startTracking(req, res);
40   if (getAlgorithm() === 'sliding') {
41     return slidingWindowLimiter(req, res, next);
42   }
43   return fixedWindowLimiter(req, res, next);
44 }
```

- **l.37** : c'est un middleware (signature `req, res, next`). C'est **lui** qui est monté sur `/api`
  (l. 86), pas directement les deux limiteurs.
- **l.39** : `startTracking` (`journalService.js:54-76`) crée `res.locals.shield` (début, source
  real/test, trace vide…) et inscrit un écouteur `res.on('finish')` qui écrira le journal après
  la réponse.
- **l.40** : `getAlgorithm()` (`rulesService.js:113`) lit une **variable en mémoire**
  `currentAlgorithm`. Pas de commande Redis : le choix est instantané et fonctionne même pendant une
  panne.
- **l.41/43** : on **délègue** au bon limiteur en lui passant les mêmes `req, res, next`.
  Le `return` évite d'exécuter la suite.

Conséquence : on peut changer d'algorithme **à chaud** via `PUT /admin/algorithm`
(`adminRoutes.js:79-87`) ; la requête suivante utilise le nouvel algorithme.

---

## 2.3 Fenêtre fixe — `src/middleware/rateLimiter.js`

### En-tête et imports (l. 1-25)

| Ligne | Code | Explication |
|---|---|---|
| 16 | `const net = require('net')` | module Node intégré ; on n'utilise que `net.isIP()` |
| 17 | `{ redis, isRedisReady }` | la connexion partagée + test « Redis prêt ? » |
| 18 | `{ setRateLimitHeaders, sendTooManyRequests }` | format commun des réponses (utils) |
| 19 | `{ getLimitForRoute }` | lit la limite dans le Hash `rules:routes` |
| 20 | `{ recordRequest }` | statistiques (MULTI HINCRBY…) |
| 22 | `{ trace }` | note les commandes pour l'inspecteur du dashboard |
| 25 | `WINDOW_SECONDS = Number(process.env.RATE_LIMIT_WINDOW) \|\| 60` | durée de fenêtre, lue **une fois** au chargement |

### `getClientIp(req)` — l. 33-44 : comment l'IP est récupérée

```js
34   let ip = req.ip || 'unknown';
38   if (net.isIP(ip) === 0) {
39     ip = req.socket.remoteAddress || 'unknown';
40   }
41   if (ip.startsWith('::ffff:')) ip = ip.slice(7);
42   if (ip === '::1') ip = '127.0.0.1';
43   return ip;
```

- **l.34** : `req.ip` est calculé par Express. Avec `trust proxy = false` (défaut, `server.js:67`)
  c'est l'adresse **de la connexion TCP**. Avec `loopback`, si la connexion vient de 127.0.0.1,
  Express prend la valeur de `X-Forwarded-For`.
- **l.38** : `net.isIP()` renvoie 4, 6 ou **0 si ce n'est pas une IP**. Un `X-Forwarded-For`
  bidon (`<script>`) est donc rejeté.
- **l.39** : repli sur `req.socket.remoteAddress` = l'adresse réelle du socket, impossible à falsifier
  par un header.
- **l.41** : Node écoute en IPv6 ; une IPv4 arrive sous la forme `::ffff:192.168.146.1`. On retire
  le préfixe (7 caractères).
- **l.42** : `::1` (localhost IPv6) devient `127.0.0.1` → le même client a toujours la même clé.

Exemple : le navigateur Windows qui ouvre `http://192.168.146.132:3000` → socket
`::ffff:192.168.146.1` → IP `192.168.146.1`. Un script Python sur la VM → `::1` ou
`::ffff:127.0.0.1` → `127.0.0.1`.

### `getRouteKey(req)` — l. 52-56 : comment la route est identifiée

```js
54   const firstSegment = req.path.split('/')[1] || '';
55   return `${req.baseUrl}/${firstSegment}`;
```

- `req.baseUrl` = `/api` (préfixe de montage) ; `req.path` = `/products/2`.
- `'/products/2'.split('/')` → `['', 'products', '2']` → index 1 = `'products'`.
- Résultat : `/api/products`. Donc `/api/products`, `/api/products/2`, `/api/products?category=audio`
  partagent **le même compteur** (sinon un attaquant varierait l'id pour contourner la limite).
- La query string n'est jamais dans `req.path` (Express la met dans `req.query`).

### `failOpen(req, res, next, route, reason)` — l. 63-69

```js
65   if (res.locals.shield) res.locals.shield.failOpen = true;
66   console.warn(`[RateLimiter] FAIL-OPEN : …`);
67   res.set('X-RateLimit-Status', 'fail-open');
68   next();
```

- **l.65** : marque la requête ; `writeEntry` ne journalisera pas (`journalService.js:82`).
- **l.66** : avertissement console pour l'administrateur.
- **l.67** : header détectable par les tests (`common.py:193`).
- **l.68** : **laisse passer** vers l'API : c'est le choix **Fail-Open** (disponibilité > sécurité).

### `fixedWindowLimiter(req, res, next)` — l. 73-149 (le cœur)

```js
73 async function fixedWindowLimiter(req, res, next) {
```
`async` : permet `await` sur les commandes Redis (qui renvoient des promesses). En Express 5, une
erreur dans une fonction async est transmise automatiquement au gestionnaire d'erreurs ; ici on la
capture nous-mêmes avec try/catch.

```js
74   const ip = getClientIp(req);
75   const route = getRouteKey(req);
76   const key = `ratelimit:ip:${ip}:${route}`;
```
Construction de la clé Redis : `ratelimit:ip:127.0.0.1:/api/products`. **Une clé par couple
(IP, route)** → chaque client a son compteur par route.

```js
80   if (!isRedisReady()) {
81     return failOpen(req, res, next, route, `statut ${redis.status}`);
82   }
```
Vérification **sans envoyer de commande** : `redis.status` (`redisClient.js:89-91`). Si ioredis sait
déjà que la connexion est coupée (`reconnecting`, `connecting`…), on passe directement en Fail-Open :
pas d'attente.

```js
84   let limit; let count; let ttl;
90   try {
93     limit = await getLimitForRoute(route);
94     trace(res, `HGET rules:routes ${route}`, limit);
```
**Étape 0 — limite de la route** : `HGET rules:routes /api/products` → `"30"` → `parseLimit` →
30 (`rulesService.js:52-57`). Relue **à chaque requête** : une modification via le dashboard
s'applique immédiatement. Si la route n'a pas de règle → `DEFAULT_LIMIT` (30 du `.env`).
`trace()` ajoute `{cmd, result}` à `res.locals.shield.trace` pour l'inspecteur.

```js
100    count = await redis.incr(key);
101    trace(res, `INCR ${key}`, count);
```
**Étape 1 — INCR** : ajoute 1 et renvoie la nouvelle valeur. Si la clé n'existe pas, Redis la crée
à 0 puis l'incrémente → 1. **Atomique** : Redis exécute les commandes une par une ; 100 requêtes
simultanées donnent 1, 2, …, 100 sans doublon (prouvé par `burst.py`).

```js
106    if (count === 1) {
107      trace(res, `EXPIRE ${key} ${WINDOW_SECONDS}`, await redis.expire(key, WINDOW_SECONDS));
108    }
```
**Étape 2 — EXPIRE seulement à la 1re requête** : la clé vivra 60 s puis Redis la **supprimera
seul**. Si on le refaisait à chaque requête, la fenêtre serait repoussée sans fin (un client actif
ne serait jamais débloqué).

```js
112    ttl = await redis.ttl(key);
113    trace(res, `TTL ${key}`, ttl);
```
**Étape 3 — TTL** : secondes restantes avant suppression. Sert à `X-RateLimit-Reset` et `Retry-After`.
Valeurs spéciales : `-1` = clé sans expiration, `-2` = clé absente.

```js
118    if (ttl === -1) {
119      await redis.expire(key, WINDOW_SECONDS);
120      ttl = WINDOW_SECONDS;
121    }
```
**Filet de sécurité** : INCR et EXPIRE sont 2 commandes séparées (non atomiques ensemble). Si le
serveur plantait entre les deux, la clé resterait **sans TTL** → client bloqué pour toujours. Ici on
répare au passage suivant. (Cette commande n'est pas tracée dans l'inspecteur.)

```js
125    const source = res.locals.shield ? res.locals.shield.source : 'real';
126    for (const c of await recordRequest(count <= limit, source)) trace(res, c.cmd, c.result);
```
**Étape 4 — statistiques** : `recordRequest(allowed, source)` (`metricsService.js:53-79`) exécute un
`MULTI` : `HINCRBY stats:<source> total 1`, `HINCRBY stats:<source> allowed|blocked 1`,
`HINCRBY stats:sec:<seconde> <source>:<champ> 1`, `EXPIRE stats:sec:<seconde> 960`,
`HSETNX stats:<source> since <ISO>`. La source vient du header `X-Traffic-Source`.

```js
127  } catch (err) {
128    return failOpen(req, res, next, route, err.message);
129  }
```
**Gestion des erreurs Redis** : n'importe quelle commande qui échoue (coupure pendant la requête,
timeout de 500 ms `redisClient.js:49`, `maxRetriesPerRequest: 1` l. 39) → Fail-Open, pas d'erreur 500.

```js
132  setRateLimitHeaders(res, { limit, remaining: limit - count, resetSeconds: ttl });
137  res.set('X-RateLimit-Algorithm', 'fixed');
```
Headers envoyés sur **toutes** les réponses (200 et 429). `remaining` est borné à 0 par
`Math.max(0, …)` (`rateLimitResponse.js:15`).

```js
140  Object.assign(res.locals.shield || {}, { ip, route, algorithm: 'fixed', count, limit, resetSeconds: ttl });
```
Copie les infos pour le journal (écrit au `finish`). `|| {}` évite un crash si `startTracking`
n'a pas été appelé.

```js
143  if (count > limit) {
144    return sendTooManyRequests(res, { limit, retryAfter: ttl, route });
145  }
148  next();
```
**Décision** : `count > limit` → **429** et l'API n'est jamais appelée. Sinon `next()` → Express
passe au middleware suivant de la chaîne, c'est-à-dire `apiRoutes`.
Exemple limite 30 : requêtes n°1 à 30 → `count ≤ 30` → 200 ; n°31 → `31 > 30` → 429.

**Remarque [IMPLÉMENTÉ]** : en fenêtre fixe, une requête refusée **incrémente quand même** le
compteur (31, 32, …). Ce n'est pas gênant : la clé expire de toute façon à la fin de la fenêtre,
et le dashboard plafonne l'affichage (`dashboard.js:652` `Math.min(c.count, c.limit)`).

```js
151 module.exports = { fixedWindowLimiter, getClientIp, getRouteKey, failOpen };
```
`getClientIp`, `getRouteKey`, `failOpen` sont **réutilisés** par la fenêtre glissante et par
`/admin/health` (`adminRoutes.js:23,53`).

---

## 2.4 La réponse 429 — `src/utils/rateLimitResponse.js`

```js
13 function setRateLimitHeaders(res, { limit, remaining, resetSeconds }) {
14   res.set('X-RateLimit-Limit', String(limit));
15   res.set('X-RateLimit-Remaining', String(Math.max(0, remaining)));
16   res.set('X-RateLimit-Reset', String(Math.max(0, resetSeconds)));
17 }
24 function sendTooManyRequests(res, { limit, retryAfter, route }) {
26   const wait = Math.max(1, retryAfter);
27   res.set('Retry-After', String(wait));
28   return res.status(429).json({ error: 'Too Many Requests', message: `Limite de ${limit} …`, retryAfter: wait });
33 }
```

- `res.set(nom, valeur)` ajoute un header HTTP.
- `Retry-After` est le header **standard** (RFC 9110) ; au moins 1 s.
- `res.status(429).json({...})` fixe le code et envoie un corps JSON. Le `return` termine le
  middleware (pas de `next()`).
- Exemple de réponse :
  ```
  HTTP/1.1 429 Too Many Requests
  X-RateLimit-Limit: 30   X-RateLimit-Remaining: 0   X-RateLimit-Reset: 41
  X-RateLimit-Algorithm: fixed   Retry-After: 41
  {"error":"Too Many Requests","message":"Limite de 30 requêtes dépassée pour /api/products. Réessayez dans 41 s.","retryAfter":41}
  ```
- **[PRÉVU, absent]** : les headers IETF `RateLimit-Limit` / `RateLimit-Remaining` /
  `RateLimit-Reset` (étape A6) ne sont **pas** encore envoyés ; seuls les `X-RateLimit-*` existent.

---

## 2.5 Fenêtre glissante — `src/middleware/slidingWindowLimiter.js`

| Ligne(s) | Code | Explication |
|---|---|---|
| 24 | `require('./rateLimiter')` | réutilise `getClientIp`, `getRouteKey`, `failOpen` |
| 26-27 | `WINDOW_SECONDS`, `WINDOW_MS = …*1000` | fenêtre en millisecondes (les scores sont en ms) |
| 30-32 | `ip`, `route`, `key = slidingwindow:ip:<ip>:<route>` | une clé **Sorted Set** par (IP, route) |
| 34-36 | `if (!isRedisReady()) return failOpen(...)` | même logique Fail-Open |
| 41 | `const now = Date.now()` | horodatage actuel (ms) |
| 42 | `const windowStart = now - WINDOW_MS` | début de la fenêtre : il y a 60 s |
| 46 | `member = \`${now}-${random}\`` | membre **unique** : un Sorted Set refuse deux fois le même membre ; 2 requêtes dans la même ms auraient le même `now` |
| 50-51 | `limit = await getLimitForRoute(route)` | `HGET rules:routes` |
| 55-69 | `redis.multi()…exec()` | **transaction** de 5 commandes, voir ci-dessous |
| 72 | `count = results[2][1]` | résultat de ZCARD (3e commande) |
| 73-74 | `oldest = results[3][1]` ; `oldestScore = …` | `["membre","score"]` de la plus ancienne requête |
| 77-81 | `trace(...)` × 5 | inspecteur |
| 86-88 | `if (count > limit) … redis.zrem(key, member)` | **retire la requête refusée** du Sorted Set |
| 92-93 | `recordRequest(count <= limit, source)` | statistiques |
| 94-96 | `catch → failOpen` | erreurs Redis |
| 99 | `resetSeconds = max(1, ceil((oldestScore + WINDOW_MS - now)/1000))` | dans combien de secondes la plus ancienne requête sortira de la fenêtre |
| 101-107 | headers + `X-RateLimit-Algorithm: sliding` + `res.locals.shield` | |
| 109-113 | `count > limit` → 429, sinon `next()` | même décision |

Les 5 commandes du `MULTI` (l. 55-69), exécutées **d'un bloc** :
1. `ZREMRANGEBYSCORE key 0 windowStart` — supprime les requêtes plus vieilles que 60 s ;
2. `ZADD key now member` — ajoute la requête actuelle (score = horodatage) ;
3. `ZCARD key` — nombre de membres = requêtes des 60 dernières secondes (**y compris celle-ci**) ;
4. `ZRANGE key 0 0 WITHSCORES` — la plus ancienne (score le plus petit) ;
5. `PEXPIRE key 60000` — la clé disparaît si le client ne revient pas pendant 60 s.

`exec()` renvoie `[[err, résultat], …]` dans l'ordre → `results[2][1]` = ZCARD.

**Pourquoi le ZREM ?** Seules les requêtes **acceptées** restent dans le Sorted Set. Un client bloqué
retrouve une place dès que sa plus ancienne requête acceptée a 60 s. Sans ZREM, un client qui
continue d'envoyer des requêtes resterait bloqué indéfiniment.

---

## 2.6 Comment des limites différentes s'appliquent aux différentes routes

1. Le middleware calcule la route (`getRouteKey` → `/api/login`).
2. Il lit **sa** limite : `HGET rules:routes /api/login` → `"5"` (`rulesService.js:54`).
3. La clé du compteur contient la route : `ratelimit:ip:127.0.0.1:/api/login` est **différente** de
   `ratelimit:ip:127.0.0.1:/api/products`.

Règles par défaut (`rulesService.js:25-29`) : `/api/products` 30, `/api/data` 30, `/api/login` 5.
Une route sans règle (ex. `/api/inconnu`) prend `RATE_LIMIT_DEFAULT` (30). Elle passe quand même
par le limiteur **puis** reçoit 404 du gestionnaire final (`server.js:89`).

**La durée de fenêtre, elle, est la même pour toutes les routes** (`RATE_LIMIT_WINDOW`).
La « fenêtre par route » est **[PRÉVUE]** (audit point 5), pas implémentée.

---

## 2.7 Gestion des erreurs Redis — tableau récapitulatif

| Situation | Où c'est géré | Résultat pour le client |
|---|---|---|
| Redis arrêté avant la requête | `rateLimiter.js:80` / `slidingWindowLimiter.js:34` (`isRedisReady`) | 200 + `X-RateLimit-Status: fail-open` |
| Redis coupe pendant la requête | `catch` `rateLimiter.js:127`, `sliding…:94` | idem |
| Redis lent (> 500 ms) | `commandTimeout: 500` (`redisClient.js:49`) → erreur → catch | idem, délai max ≈ 0,5 s |
| Erreur pendant l'écriture du journal | `.catch(() => {})` `journalService.js:71-74` | aucun effet (réponse déjà envoyée) |
| Route admin, Redis absent | garde `adminRoutes.js:104-109` | 503 `Redis indisponible` |
| Route admin, erreur Redis en cours | `adminRoutes.js:242-245` | 503 |
| Exception inattendue ailleurs | `server.js:96-102` | 500 (400 si JSON mal formé) |

**[PRÉVU]** Fail-Closed sur `/api/login` (audit point 7) : aujourd'hui, pendant une panne Redis,
`/api/login` n'est plus protégé contre la force brute.

---

## 2.8 Le suivi de requête (utilisé par le middleware) — `journalService.js`

- `startTracking(req, res)` l. 54-76 : crée
  `res.locals.shield = { start, source: sourceOf(req), trace: [], ip, route, algorithm, count, limit, resetSeconds, failOpen:false }`
  puis `res.on('finish', () => writeEntry(req, res).catch(() => {}))`.
- `trace(res, cmd, result)` l. 36-40 : `shield.trace.push({ cmd, result: formatResult(result) })`.
- `formatResult` l. 43-48 : `null` → `(nil)`, tableau → `[a, b]`, texte tronqué à 60 caractères.

C'est grâce à cette trace que l'**Inspecteur Redis** du dashboard montre les vraies commandes
exécutées pour chaque requête (chapitre 6).
