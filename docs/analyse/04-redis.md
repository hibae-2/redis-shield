# Chapitre 4 — Redis : structures de données et opérations réellement utilisées

Toutes les clés sont dans la **base logique 1** (`REDIS_DB=1`, `redisClient.js:21-34` ; ioredis envoie
`SELECT 1` à chaque connexion). Le canal Pub/Sub `alerts` n'appartient à aucune base.

Vérification faite par recherche dans le code (`grep` des appels `redis.xxx(`, `pipeline.xxx(`,
`.xxx(` dans les `multi()`).

---

## 4.1 Carte des clés

| Clé | Type | Écrite par | Lue par | Durée de vie |
|---|---|---|---|---|
| `ratelimit:ip:<ip>:<route>` | **String** (entier) | `fixedWindowLimiter` | `listClients` | TTL 60 s (EXPIRE) |
| `slidingwindow:ip:<ip>:<route>` | **Sorted Set** | `slidingWindowLimiter` | `listClients` | PEXPIRE 60 000 ms, renouvelé |
| `rules:routes` | **Hash** | `init_redis.js`, `ensureDefaultRules`, `setRule`, `demo_reset.js` | `getLimitForRoute`, `getAllRules` | permanente |
| `stats:real`, `stats:test` | **Hash** (`total`, `allowed`, `blocked`, `since`) | `recordRequest`, `resetSource` | `getStats` | permanente (jusqu'au reset) |
| `stats:sec:<epochSeconde>` | **Hash** (`real:allowed`, `real:blocked`, `test:allowed`, `test:blocked`) | `recordRequest` | `getTimeline` | TTL 960 s |
| `log:real`, `log:test` | **List** de JSON (max 50) | `writeEntry` | `readList` / `getJournal` | permanente, plafonnée |
| `tests:runs` | **Stream** | `saveRun` | `getHistory` | ≈ 200 entrées (MAXLEN ~) |
| `alerts` | **canal Pub/Sub** | `publishAlert` | abonné `subscriber` | non stocké |
| `stats:global`, `log:requests` | anciennes clés | — | — | supprimées par reset / demo:reset |

---

## 4.2 String : INCR, GET, SET, EXPIRE, TTL

| Commande | Fichier : fonction : ligne | Clé | Utilité |
|---|---|---|---|
| `INCR` | `rateLimiter.js` : `fixedWindowLimiter` : 100 | `ratelimit:ip:<ip>:<route>` | compteur atomique de la fenêtre |
| `EXPIRE` | `rateLimiter.js` : 107 (si count=1) et 119 (filet si TTL -1) | idem | fixe la fin de la fenêtre (60 s) |
| `TTL` | `rateLimiter.js` : 112 | idem | `X-RateLimit-Reset`, `Retry-After` |
| `GET` | `metricsService.js` : `listClients` : 210 (pipeline) | idem | valeur du compteur pour le dashboard |
| `TTL` | `metricsService.js` : `listClients` : 211 (pipeline) | idem | compte à rebours du dashboard |
| `SET` | **non utilisé dans le projet** | — | INCR crée la clé tout seul : SET serait inutile |

`EXPIRE` sert aussi sur des Hash : `stats:sec:<t>` (`metricsService.js:66`, 960 s).

**Pourquoi un String ?** Un compteur est un simple entier ; `INCR` est atomique, O(1), et la clé porte
son propre TTL. **Alternative moins adaptée** : un Hash `ratelimit:<ip>` avec un champ par route —
mais avant Redis 7.4 un TTL ne s'applique qu'à la clé entière, pas à un champ (Redis 8 a `HEXPIRE`,
non utilisé ici) ; les routes partageraient la même expiration.

---

## 4.3 Hash : HSET, HGET, HGETALL, HINCRBY (+ HSETNX, HMGET, HDEL)

| Commande | Fichier : fonction : ligne | Clé | Données / utilité |
|---|---|---|---|
| `HGET` | `rulesService.js` : `getLimitForRoute` : 54 | `rules:routes` | limite d'une route, **à chaque requête** |
| `HGETALL` | `rulesService.js` : `getAllRules` : 65 | `rules:routes` | toutes les règles (dashboard, listClients) |
| `HGETALL` | `metricsService.js` : `getStats` : 142 (pipeline) | `stats:real`, `stats:test` | cartes du dashboard |
| `HGETALL` | `init_redis.js:38`, `demo_reset.js:91,96` | `rules:routes` | vérification après écriture |
| `HSET` | `rulesService.js` : `setRule` : 79 | `rules:routes` | modifier une règle (`PUT /admin/rules`) |
| `HSET` (multi-champs) | `init_redis.js:34`, `demo_reset.js:94` | `rules:routes` | écrire les 3 règles en 1 commande |
| `HSET` | `metricsService.js` : `resetSource` : 288 | `stats:<source>` | `since` = début de la nouvelle session |
| `HSETNX` | `rulesService.js` : `ensureDefaultRules` : 95 | `rules:routes` | recréer une règle **seulement si absente** |
| `HSETNX` | `metricsService.js` : `recordRequest` : 69 | `stats:<source>` | `since` écrit une seule fois par session |
| `HINCRBY` | `metricsService.js` : `recordRequest` : 61, 62 | `stats:<source>` | `total` +1, `allowed` ou `blocked` +1 |
| `HINCRBY` | `metricsService.js` : `recordRequest` : 64 | `stats:sec:<t>` | `<source>:allowed|blocked` +1 (graphique) |
| `HMGET` | `metricsService.js` : `getTimeline` : 101 (pipeline) | `stats:sec:<t>` | 4 champs d'une seconde |
| `HDEL` | `metricsService.js` : `resetSource` : 285 (pipeline) | `stats:sec:*` | efface les champs d'**une** source seulement |

Exemple réel de `stats:real` : `{ total: "347", allowed: "228", blocked: "119", since: "2026-12-14T15:04:23.512Z" }`.

**Pourquoi un Hash ?** Plusieurs champs liés sous une seule clé ; lecture en 1 commande (`HGETALL`) ;
`HINCRBY` atomique par champ. **Alternatives** : 3 Strings séparés (`stats:real:total`…) → plus de
clés, lecture en plusieurs commandes ; un String JSON → il faudrait lire-modifier-réécrire
(non atomique, conflits entre requêtes simultanées).

---

## 4.4 Sorted Set : ZADD, ZCARD, ZRANGE, ZREM, ZREMRANGEBYSCORE (+ ZCOUNT, PEXPIRE, PTTL)

| Commande | Fichier : fonction : ligne | Clé | Utilité |
|---|---|---|---|
| `ZREMRANGEBYSCORE key 0 windowStart` | `slidingWindowLimiter.js:58` (MULTI) | `slidingwindow:ip:<ip>:<route>` | purge les requêtes > 60 s |
| `ZADD key now member` | `slidingWindowLimiter.js:60` (MULTI) | idem | enregistre la requête (score = ms) |
| `ZCARD key` | `slidingWindowLimiter.js:62` (MULTI) | idem | nombre de requêtes dans la fenêtre |
| `ZRANGE key 0 0 WITHSCORES` | `slidingWindowLimiter.js:65` (MULTI) | idem | plus ancienne requête → `Retry-After` |
| `PEXPIRE key 60000` | `slidingWindowLimiter.js:68` (MULTI) | idem | nettoyage des clients inactifs |
| `ZREM key member` | `slidingWindowLimiter.js:87` | idem | retire une requête **refusée** |
| `ZCOUNT key windowStart +inf` | `metricsService.js` : `listClients` : 216 | idem | compte **sans supprimer** (lecture seule) |
| `PTTL key` | `metricsService.js` : `listClients` : 217 | idem | TTL en ms pour le dashboard |

Contenu exemple : `ZRANGE slidingwindow:ip:10.0.9.2:/api/data 0 -1 WITHSCORES` →
`1797329000123-k3f9xa  1797329000123`, `1797329000456-a81bz0  1797329000456`, …

**Pourquoi un Sorted Set ?** Les membres sont **triés par score (horodatage)** : supprimer « tout ce qui
est avant t » est une seule commande (`ZREMRANGEBYSCORE`), compter est O(1) (`ZCARD`), la plus
ancienne est `ZRANGE 0 0`. **Alternatives** : une List (pas de tri par score, suppression par date
coûteuse), un Set (pas d'ordre), un compteur String (perd les horodatages → impossible de savoir
quelles requêtes sortent de la fenêtre).

---

## 4.5 List : LPUSH, LRANGE, LTRIM (+ LLEN)

| Commande | Fichier : fonction : ligne | Clé | Utilité |
|---|---|---|---|
| `LPUSH key <json>` | `journalService.js` : `writeEntry` : 124 (MULTI) | `log:real` / `log:test` | ajoute l'entrée **en tête** |
| `LTRIM key 0 49` | `journalService.js` : `writeEntry` : 125 (MULTI) | idem | garde seulement les 50 plus récentes |
| `LRANGE key 0 49` | `journalService.js` : `readList` : 131 | idem | lecture pour `GET /admin/logs` |
| `LLEN key` | `demo_reset.js:78` | idem | afficher combien d'entrées seront effacées |

**Pourquoi une List ?** Ordre d'insertion naturel ; `LPUSH + LTRIM` = **liste plafonnée** (capped list),
mémoire bornée. **Alternatives** : Stream (possible, mais plus lourd pour un simple « 50 derniers ») ;
Sorted Set (inutile, l'ordre d'arrivée suffit).

---

## 4.6 Pub/Sub : PUBLISH et SUBSCRIBE

| Commande | Fichier : ligne | Canal | Utilité |
|---|---|---|---|
| `SUBSCRIBE alerts` | `alertsService.js:46-49` (connexion `subscriber`) | `alerts` | recevoir les alertes |
| `PUBLISH alerts <json>` | `alertsService.js` : `publishAlert` : 62, appelé par `writeEntry` (`journalService.js:116`) **à chaque 429** | `alerts` | diffuser l'alerte |

Message publié (`journalService.js:106-115`) :
`{"at":"…Z","ip":"10.0.0.1","route":"/api/products","count":31,"limit":30,"retryAfter":41,"algorithm":"fixed","source":"test"}`.

Chaîne complète : `PUBLISH` → Redis → `subscriber.on('message')` (l. 52) → `broadcast('alert', msg)` →
chaque `res` SSE ouvert → `EventSource` du navigateur → toast.

**Pourquoi une 2e connexion ?** Une connexion en `SUBSCRIBE` ne peut plus envoyer `INCR`, `HGET`… :
`redis.duplicate()` (l. 32) crée une connexion dédiée.
**Limite** : Pub/Sub ne stocke rien ; si aucun abonné, le message est perdu (« fire and forget »).

---

## 4.7 Streams : XADD et XREVRANGE (+ XLEN)

| Commande | Fichier : fonction : ligne | Clé | Utilité |
|---|---|---|---|
| `XADD tests:runs MAXLEN ~ 200 * champ valeur …` | `scenarioService.js` : `saveRun` : 100 | `tests:runs` | historiser un résultat de scénario |
| `XREVRANGE tests:runs + - COUNT n` | `scenarioService.js` : `getHistory` : 120 | `tests:runs` | n derniers résultats, plus récent d'abord |
| `XLEN tests:runs` | `demo_reset.js:80` | `tests:runs` | taille avant suppression |

- `*` : Redis génère l'ID `<millisecondes>-<séquence>` → la **date** de l'entrée (`parseRun`, l. 108).
- `MAXLEN ~ 200` : coupe approximative (par blocs, plus rapide) → mémoire bornée.
- Un Stream ne stocke que des chaînes : `extra` est sérialisé en JSON (l. 98).

**Pourquoi un Stream ?** Journal d'événements **persistant**, ordonné par temps, avec ID horodaté,
lecture par plage. **Différence avec Pub/Sub** : voir chapitre 9.9.
**[AMÉLIORATION]** les groupes de consommateurs (`XREADGROUP`) ne sont pas utilisés.

---

## 4.8 SCAN, PING et commandes transversales

| Commande | Fichier : ligne | Utilité |
|---|---|---|
| `SCAN cursor MATCH pattern COUNT 100` | `metricsService.js` : `scanKeys` : 174 | parcourir `ratelimit:ip:*`, `slidingwindow:ip:*`, `stats:sec:*` sans bloquer Redis |
| `PING` | `adminRoutes.js:39` | santé + latence (`latencyMs = Date.now() - start`) |
| `DEL` | `metricsService.js:269,281,314`, `demo_reset.js:56,84,93` | suppressions ciblées (jamais `FLUSHDB`) |
| `MULTI` / `EXEC` | `slidingWindowLimiter.js:56`, `metricsService.js:59`, `journalService.js:123`, `rulesService.js:93`, `demo_reset.js:92` | transactions |
| pipeline | `metricsService.js:99,141,208,283` | lectures groupées, 1 aller-retour |
| `SELECT 1` / `AUTH` | envoyés par ioredis (`redisClient.js:30,34`) | base dédiée / mot de passe |
| `DBSIZE` | `demo_reset.js:106` | nombre de clés restantes |
| `QUIT` | `init_redis.js:45`, `demo_reset.js:110` | fermeture propre |

**MULTI vs pipeline** :
- **MULTI/EXEC** : les commandes sont exécutées **d'un bloc**, aucune autre commande ne s'intercale
  (isolation). Pas de rollback si une commande échoue.
- **Pipeline** : seulement un regroupement réseau (1 aller-retour), **pas** d'isolation. Utilisé pour
  les lectures du dashboard où l'atomicité n'est pas nécessaire.

**Commandes absentes du code** (ne pas les citer comme utilisées) : `SET`, `KEYS`, `FLUSHDB`,
`EVAL` (Lua), `WATCH`, `XREADGROUP`, `HEXPIRE`, `INCRBY`, `SETEX`.

---

## 4.9 Ce que contient la documentation et qui est périmé

`docs/conformite.md` (§ B1, l. 32-63) liste les commandes avec des **numéros de ligne anciens**
(ex. `HINCRBY metricsService.js:39-41`, `LPUSH journalService.js:114-115`) et indique pour `stats:sec`
une expiration « après 120 s » alors que le code utilise **960 s** (`metricsService.js:35`).
À corriger avant de rendre le rapport.
