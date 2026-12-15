# Redis Shield — Développement d'un système de sécurisation des API et de limitation des requêtes

**Rapport technique — Projet P03 — Module « Bases de données NoSQL »**

Auteur : [Prénom Nom] — Année universitaire [2026-2027] — Enseignant : [Nom]

> Brouillon : les passages entre crochets `[...]` sont à compléter, les emplacements
> `📷 CAPTURE n` indiquent où insérer les captures d'écran. Longueur visée une fois mis en page
> (police 11 pt, captures et extraits de code compris) : 10 à 12 pages.

---

## 1. Introduction et contexte

Les applications modernes exposent leurs fonctionnalités sous forme d'**API REST** consommées par
des clients variés : applications web, mobiles, scripts, partenaires. Cette ouverture a un coût :
une API publique peut recevoir, volontairement ou non, bien plus de requêtes qu'elle ne peut en
traiter. Un script mal écrit qui boucle, un client trop insistant, un robot d'aspiration de données
ou une attaque par force brute sur un formulaire de connexion suffisent à dégrader le service pour
tous les autres utilisateurs.

La technique de référence pour se protéger de ces abus est la **limitation de débit**
(*rate limiting*) : chaque client dispose d'un quota de requêtes sur une période donnée, et les
requêtes excédentaires sont refusées avec le code HTTP **429 Too Many Requests**. Les grandes
plateformes (GitHub, Stripe, Twitter/X…) l'appliquent systématiquement et exposent l'état du quota
dans des en-têtes HTTP.

Ce projet, **Redis Shield**, réalise ce mécanisme sous la forme d'un **middleware** placé devant une
API Express, qui s'appuie sur la base de données NoSQL clé-valeur **Redis** pour stocker les
compteurs, leur durée de vie et les règles de limitation. Il a été réalisé seul, dans un
environnement VM Ubuntu 26.04 sous VMware Workstation, avec Redis 8.0.5 installé nativement (sans Docker),
Node.js 22 et Python 3.14 pour les tests.

## 2. Problématique

**Une API exposée à plusieurs clients subit des requêtes excessives qui la surchargent.**
Comment limiter le nombre de requêtes par utilisateur, par adresse IP et par période, de manière
fiable, rapide et sans dégrader l'expérience des clients légitimes ?

Cette question soulève plusieurs difficultés techniques :

- **Concurrence** : des dizaines de requêtes d'un même client peuvent arriver simultanément. Si deux
  requêtes lisent le compteur « 29 » en même temps et écrivent toutes deux « 30 », une requête
  échappe au comptage. Le comptage doit être **atomique**.
- **Performance** : le contrôle s'exécute **à chaque requête**. Il doit coûter une fraction de
  milliseconde, sous peine de devenir lui-même un goulot d'étranglement.
- **Remise à zéro** : les compteurs doivent être réinitialisés à la fin de chaque période, pour des
  milliers de clients, sans tâche de nettoyage coûteuse.
- **Partage de l'état** : si l'API tourne sur plusieurs instances, les compteurs doivent être
  communs ; une simple variable en mémoire ne convient pas.
- **Disponibilité** : la protection ne doit pas devenir un point de panne unique. Que se passe-t-il
  si le stockage des compteurs tombe ?

## 3. Besoins fonctionnels

| # | Besoin | Réalisation |
|---|---|---|
| F1 | Limiter les requêtes par adresse IP et par route | clé `ratelimit:ip:<ip>:<route>` |
| F2 | Limite configurable : 30 requêtes / minute | `RATE_LIMIT_DEFAULT`, Hash `rules:routes` |
| F3 | Limite spécifique par route (5 / minute pour `/api/login`) | Hash `rules:routes` |
| F4 | Réponse 429 + `Retry-After` en cas de dépassement | `utils/rateLimitResponse.js` |
| F5 | Informer le client de son quota | headers `X-RateLimit-Limit / Remaining / Reset` |
| F6 | Réinitialisation automatique des compteurs | TTL Redis (`EXPIRE`) |
| F7 | Modifier les règles sans redémarrer | règles relues dans Redis à chaque requête |
| F8 | Statistiques (total, acceptées, bloquées), séparées trafic réel / tests | Hash `stats:real`, `stats:test` |
| F9 | Administration : clients suivis, reset, règles, santé | routes `/admin/*` |
| F10 | Interface de supervision | dashboard HTML/CSS/JS (style classique, thème clair), polling 2 s + alertes temps réel (SSE) |
| F11 | Continuer à servir l'API si Redis tombe | mode Fail-Open |
| F12 | Valider toutes les entrées, gérer les erreurs | 400 / 401 / 404 / 503, gestionnaires d'erreurs |
| F13 | Bonus : fenêtre glissante, algorithme au choix | Sorted Set, `PUT /admin/algorithm` |

Besoins non fonctionnels : aucun secret dans le code (`.env`), code commenté et versionné avec Git,
installation reproductible sans Docker, données fictives uniquement, tests automatisés.

## 4. Justification du choix de Redis

Redis est une base de données NoSQL **clé-valeur en mémoire**. Ses caractéristiques répondent point
par point à la problématique :

| Besoin | Ce que Redis apporte |
|---|---|
| Rapidité à chaque requête | données en mémoire vive : une commande prend de l'ordre de la microseconde ; latence mesurée de `PING` : 0 à 3 ms en local |
| Comptage exact sous concurrence | `INCR` et `HINCRBY` sont **atomiques** : Redis exécute les commandes une par une (boucle mono-thread), aucune requête ne peut s'intercaler |
| Remise à zéro automatique | **TTL natif** (`EXPIRE`) : Redis supprime la clé à l'échéance, sans code de nettoyage |
| Fenêtre glissante | **Sorted Sets** triés par score (horodatage) : purge par intervalle en une commande |
| État partagé entre instances | serveur central accessible en réseau par toutes les instances de l'API |
| Opérations groupées | transactions `MULTI/EXEC` et **pipelining** |

**Comparaison avec les alternatives**

- **Variable en mémoire (objet JavaScript)** : la plus rapide, mais propre à un processus (aucun
  partage entre instances), perdue au redémarrage, et le nettoyage des clients expirés serait à
  programmer.
- **Base relationnelle (MySQL, PostgreSQL)** : écrire sur disque et verrouiller une ligne à chaque
  requête HTTP est beaucoup plus lent ; il faudrait une tâche planifiée pour purger les compteurs
  expirés. Ces bases ne sont pas conçues pour ce volume d'écritures très courtes.
- **MongoDB** : possède des index TTL, mais la purge est faite par une tâche de fond toutes les
  60 secondes environ, donc imprécise pour des fenêtres d'une minute ; les écritures restent plus
  coûteuses qu'en mémoire.

Redis est d'ailleurs la solution de référence pour le rate limiting dans l'industrie (bibliothèques
`express-rate-limit` avec stockage Redis, passerelles d'API comme Kong). Sa principale contrepartie
— des données en mémoire, donc volatiles — est acceptable ici : un compteur perdu ne fait que
remettre un quota à zéro (voir § 10).

## 5. Architecture

```
┌────────────┐    HTTP    ┌──────────────────────────┐   commandes   ┌──────────────────────────────┐
│ Client Web │ ─────────▶ │ Middleware de sécurité   │ ────────────▶ │ Redis (base 1)               │
│ (curl, py, │            │ (Express : rateLimiter)  │ ◀──────────── │ compteurs + TTL, règles,     │
│ dashboard) │ ◀───────── │   429 si limite dépassée │               │ statistiques                 │
└────────────┘            └────────────┬─────────────┘               └──────────────────────────────┘
                                       │ next() si autorisé
                                       ▼
                          ┌──────────────────────────┐
                          │ API REST protégée        │
                          └──────────────────────────┘
```

📷 **CAPTURE 1** — schéma d'architecture redessiné proprement (draw.io / PowerPoint) à partir de
celui-ci.

**Pile technique** : Node.js 22 + Express 5 (serveur), ioredis 6 (client Redis), dotenv (configuration),
HTML/JavaScript sans framework (dashboard), Python 3 + `requests` + `concurrent.futures` (tests).

**Organisation du code** (architecture en couches) :

| Couche | Fichiers | Rôle |
|---|---|---|
| Point d'entrée | `src/server.js` | assemble les middlewares et les routes, gestion globale des erreurs |
| Accès Redis | `src/redisClient.js` | connexion **unique** partagée, options de résilience |
| Middlewares | `src/middleware/rateLimiter.js`, `slidingWindowLimiter.js` | décision : laisser passer ou répondre 429 |
| Routes | `src/routes/apiRoutes.js`, `adminRoutes.js` | API protégée ; administration |
| Services | `src/services/rulesService.js`, `metricsService.js` | logique Redis réutilisable (règles, stats, clients, reset) |
| Utilitaires | `src/utils/rateLimitResponse.js` | format commun des headers et de la réponse 429 |
| Interface | `public/index.html`, `public/dashboard.js` | dashboard servi par `express.static` |

**Cheminement d'une requête** `GET /api/products` :

1. Express reçoit la requête ; `app.use('/api', rateLimiter, apiRoutes)` exécute d'abord le middleware.
2. Le middleware détermine l'IP (validée par `net.isIP`) et la route (`/api/products`), lit la limite
   dans `rules:routes`, incrémente le compteur, lit son TTL et met à jour les statistiques.
3. Si le compteur dépasse la limite : réponse 429 immédiate, **l'API n'est jamais appelée**.
4. Sinon `next()` transmet la requête à la route, qui renvoie les données fictives avec les headers
   `X-RateLimit-*`.

**Choix de configuration importants**

- **Base Redis dédiée** (`REDIS_DB=1`) : l'instance Redis du poste contenait déjà les données d'un
  autre travail dans la base 0 ; le projet travaille dans la base 1, ce qui garantit que ses
  opérations de maintenance ne peuvent pas y toucher.
- **`trust proxy` désactivé par défaut** : l'en-tête `X-Forwarded-For` (IP d'origine derrière un
  proxy) est écrit librement par le client ; le croire permettrait de changer d'IP à chaque requête et
  de contourner la limite. Il est ignoré par défaut (`TRUST_PROXY=false`), activable en `loopback`
  (connexions locales seulement) pour les tests multi-clients ; `true` est refusé au démarrage.
  Prouvé par `tests/proxy.py` (31 fausses IP → 429 à la 31e requête).
- Les routes `/admin` ne passent pas par le rate limiter (le dashboard interroge le serveur toutes
  les 2 s et consommerait sinon son propre quota).

## 6. Modélisation des données Redis

| Clé | Type | Rôle | TTL |
|---|---|---|---|
| `ratelimit:ip:<ip>:<route>` | String (entier) | compteur de la fenêtre fixe | 60 s, fixé à la 1re requête |
| `slidingwindow:ip:<ip>:<route>` | Sorted Set | horodatages des requêtes (fenêtre glissante) | 60 s, renouvelé à chaque requête |
| `rules:routes` | Hash | limite par route | aucun |
| `stats:real`, `stats:test` | Hash | `total`, `allowed`, `blocked`, `since`, par source de trafic | aucun |
| `stats:sec:<seconde>` | Hash | `allowed`, `blocked` pendant une seconde (graphique) | 960 s |
| `log:real`, `log:test` | List | 50 dernières requêtes de chaque source (JSON + commandes Redis) | aucun, plafonnée par `LTRIM` |
| `alerts` | canal Pub/Sub | alerte à chaque 429 (message non stocké) | — |
| `tests:runs` | Stream | historique des scénarios de test | aucun, plafonné par `MAXLEN ~ 200` |

📷 **CAPTURE 2** — terminal : `redis-cli -n 1 --scan --pattern '*'` puis `HGETALL rules:routes`,
`GET` et `TTL` d'un compteur, `ZRANGE … WITHSCORES` d'une fenêtre glissante.

**Conventions de nommage.** Le préfixe sert d'espace de noms (`ratelimit:`, `slidingwindow:`,
`rules:`, `stats:`) : un seul motif `SCAN MATCH ratelimit:ip:*` retrouve tous les compteurs, et le
reset ne peut supprimer que ceux-ci. La dimension de limitation est explicite (`ip:<ip>`), ce qui
permettrait d'ajouter une limitation par utilisateur (`user:<id>`) sans collision. La route est
normalisée à `/api/<premier segment>` : `/api/products/1` et `/api/products/2` partagent le même
compteur, sinon un attaquant contournerait la limite en faisant varier l'identifiant.

**String + INCR pour la fenêtre fixe.** C'est la structure la plus économe : un entier par client et
par route. `INCR` crée la clé si elle n'existe pas et l'incrémente atomiquement ; le TTL fait
disparaître la clé en fin de fenêtre. Le TTL est posé **une seule fois** (quand `INCR` renvoie 1) :
le rappeler à chaque requête repousserait indéfiniment la fin de la fenêtre d'un client régulier.

**Sorted Set pour la fenêtre glissante.** Chaque requête est un membre dont le **score** est
l'horodatage en millisecondes. Les membres étant triés par score, « supprimer tout ce qui a plus de
60 s » est une seule commande (`ZREMRANGEBYSCORE`) et `ZCARD` donne le nombre exact de requêtes
récentes. Le membre combine horodatage et suffixe aléatoire, car un ensemble n'accepte pas deux fois
le même membre (deux requêtes dans la même milliseconde seraient sinon comptées une fois).
Coût : jusqu'à `limite` éléments par client (30 au lieu d'un entier).

**Hash pour les règles et les statistiques.** Un Hash regroupe des champs sous une seule clé :
`HGET` lit une règle en O(1) pour le middleware, `HGETALL` lit tout pour l'administration.
Stocker les règles dans Redis plutôt que dans le code les rend **modifiables à chaud**.
`HINCRBY` incrémente un champ atomiquement, en le créant à 0 si besoin.

**List pour le journal.** `LPUSH` ajoute l'entrée en tête, `LTRIM 0 49` coupe le reste : c'est une
liste plafonnée (*capped list*), toujours les 50 dernières requêtes, en mémoire constante. La List
conserve l'ordre d'insertion, donc `LRANGE 0 49` renvoie le journal déjà trié du plus récent au plus
ancien.

**Pub/Sub pour les alertes.** À chaque 429, `PUBLISH alerts` pousse un message ; le serveur, abonné par
`SUBSCRIBE` sur une seconde connexion (une connexion abonnée ne peut plus rien faire d'autre), le relaie
au navigateur en Server-Sent Events. Redis ne stocke pas ces messages (*fire and forget*) :
l'historique durable est dans `log:real` / `log:test`.

**Une clé par seconde pour le graphique.** `HINCRBY stats:sec:<seconde>` + `EXPIRE 960`, dans le même
`MULTI` que `stats:<source>` (un champ par source : `real:allowed`, `test:blocked`…) : une petite série temporelle que Redis efface seule après 16 min, ce qui
permet d'afficher 1, 5 ou 15 min.

**Stream pour l'historique des tests.** À la fin de chaque scénario, `XADD tests:runs MAXLEN ~ 200 *`
enregistre le scénario, le nombre de 200 et de 429, la durée et le verdict. L'identifiant de chaque
entrée (`<millisecondes>-<n°>`) est attribué par Redis : c'est la date exacte du test, et les entrées
sont triées par construction. `XREVRANGE` relit les plus récentes. Contrairement à la List du journal,
les entrées ont des champs nommés et peuvent être lues par période ; `MAXLEN ~` borne la taille.

**Trafic réel et trafic de test séparés.** Les scripts de test envoient le header
`X-Traffic-Source: test` ; toute autre requête est du trafic réel. Chaque requête est comptée dans
`stats:real` ou `stats:test` et journalisée dans `log:real` ou `log:test`. Le total « Tout » n'est pas
stocké : il est calculé à la lecture (une seule source de vérité, pas de double écriture). Le
dashboard affiche le trafic réel par défaut, et l'on peut effacer les statistiques de test sans
toucher aux vraies tentatives. Le header ne modifie que le classement, jamais la limitation
(un client qui se déclarerait « test » reste limité pareil).

**Statistiques de session.** Le champ `since` de `stats:<source>` est écrit par `HSETNX` (seulement s'il
n'existe pas) dans le même `MULTI` que les compteurs : il marque la première requête de la session. Le
bouton « Réinitialiser les statistiques » supprime les statistiques, le graphique et le journal, puis
réécrit `since` : les chiffres affichés correspondent ainsi exactement aux tentatives de la session.

Le détail complet (chaque commande, chaque fichier) est dans `docs/redis-keys.md`.

## 7. Requêtes et opérations Redis principales

**Configuration de la connexion** (`src/redisClient.js`) — une connexion unique, réglée pour
échouer vite en cas de panne :

```js
const redis = new Redis({
  host, port, password,          // mot de passe lu dans .env (REDIS_PASSWORD)
  db,                            // SELECT 1 envoyé à chaque (re)connexion
  maxRetriesPerRequest: 1,       // pas 20 tentatives : la requête HTTP ne reste pas bloquée
  enableOfflineQueue: false,     // Redis coupé => la commande échoue immédiatement
  commandTimeout: 500,           // Redis muet => échec au bout de 500 ms
  retryStrategy(times) { return Math.min(times * 200, 2000); }, // reconnexion automatique
});
```

**Fenêtre fixe** (`src/middleware/rateLimiter.js`) — `HGET`, `INCR`, `EXPIRE`, `TTL` :

```js
limit = await getLimitForRoute(route);          // HGET rules:routes /api/products
count = await redis.incr(key);                  // INCR ratelimit:ip:127.0.0.1:/api/products
if (count === 1) {
  await redis.expire(key, WINDOW_SECONDS);      // EXPIRE ... 60 (début de fenêtre)
}
ttl = await redis.ttl(key);                     // TTL ... → Retry-After
if (ttl === -1) {                               // filet de sécurité : clé sans expiration
  await redis.expire(key, WINDOW_SECONDS);
  ttl = WINDOW_SECONDS;
}
await recordRequest(count <= limit, source);    // MULTI + HINCRBY stats:real ou stats:test
...
if (count > limit) return sendTooManyRequests(res, { limit, retryAfter: ttl, route });
next();
```

**Fenêtre glissante** (`src/middleware/slidingWindowLimiter.js`) — transaction de 5 commandes :

```js
const results = await redis.multi()
  .zremrangebyscore(key, 0, windowStart)  // purge des requêtes de plus de 60 s
  .zadd(key, now, member)                 // ajout de la requête courante
  .zcard(key)                             // nombre de requêtes dans la fenêtre
  .zrange(key, 0, 0, 'WITHSCORES')        // plus ancienne → Retry-After
  .pexpire(key, WINDOW_MS)                // nettoyage des clients inactifs
  .exec();
count = results[2][1];
if (count > limit) await redis.zrem(key, member); // seules les requêtes acceptées comptent
```

**Statistiques atomiques** (`src/services/metricsService.js`) — `MULTI` garantit
`total = allowed + blocked` :

```js
const key = `stats:${source}`;                   // stats:real ou stats:test
await redis.multi()
  .hincrby(key, 'total', 1)
  .hincrby(key, allowed ? 'allowed' : 'blocked', 1)
  .exec();
```

**Parcours non bloquant avec SCAN** (même fichier) — utilisé par `/admin/clients` et `/admin/reset` :

```js
let cursor = '0';
do {
  const [nextCursor, batch] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
  keys.push(...batch);
  cursor = nextCursor;
} while (cursor !== '0');            // le parcours est terminé quand le curseur revient à 0
return [...new Set(keys)];           // SCAN peut renvoyer une clé deux fois
```

`KEYS` est proscrit : il parcourt toute la base en une seule opération bloquante, et Redis étant
mono-thread, plus aucune commande — y compris le rate limiting — ne serait servie pendant ce temps.

**Pipeline** pour le dashboard : les `GET` / `TTL` (ou `ZCOUNT` / `PTTL`) de tous les clients sont
envoyés en **un seul aller-retour réseau**. Contrairement à `MULTI`, le pipeline n'est pas atomique :
c'est une optimisation de performance, suffisante pour une lecture.

**Recréation des règles sans écrasement** (`src/services/rulesService.js`), exécutée à chaque
connexion à Redis :

```js
const tx = redis.multi();
for (const route of routes) tx.hsetnx('rules:routes', route, DEFAULT_RULES[route]);
const results = await tx.exec();   // 1 = règle recréée, 0 = déjà présente (conservée)
```

**Bilan** : 23 commandes ou mécanismes Redis différents sont utilisés (`INCR`, `EXPIRE`, `TTL`, `GET`,
`DEL`, `SCAN`, `HGET`, `HGETALL`, `HSET`, `HSETNX`, `HINCRBY`, `MULTI/EXEC`, pipeline, `ZADD`,
`ZREMRANGEBYSCORE`, `ZCARD`, `ZRANGE`, `ZREM`, `ZCOUNT`, `PEXPIRE`, `PTTL`, `PING`, `SELECT`/`AUTH`),
dont 6 fonctionnalités propres à Redis : TTL, atomicité, Sorted Sets, transactions et pipeline,
`SCAN`, bases logiques.

## 8. Fonctionnalités

### 8.1 API protégée et validation des entrées

Quatre routes à données fictives : `GET /api/products` (filtre `?category=`), `GET /api/products/:id`,
`GET /api/data`, `POST /api/login`. Chaque entrée est validée : catégorie inconnue → 400, identifiant
non entier → 400, produit inexistant → 404, login avec champ manquant, vide, de mauvais type ou trop
long → 400, identifiants faux → 401 (message volontairement vague). Les identifiants du compte de
démonstration sont lus dans `.env`.

📷 **CAPTURE 3** — terminal : `curl -i` d'un login à 400, d'un login à 401 et d'un login réussi.

### 8.2 Limitation et réponse 429

Chaque réponse porte `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` et
`X-RateLimit-Algorithm` ; au-delà de la limite, la réponse est un 429 avec `Retry-After` et un message
JSON explicite.

📷 **CAPTURE 4** — terminal : `curl -i localhost:3000/api/products` bloqué (429, headers visibles).

### 8.3 Règles par route, modifiables à chaud

Les limites (`/api/products` = 30, `/api/data` = 30, `/api/login` = 5) sont lues à chaque requête dans
`rules:routes`. Une modification par `redis-cli -n 1 HSET rules:routes /api/login 3`, par
`PUT /admin/rules` ou depuis le dashboard s'applique à la requête suivante, sans redémarrage.
`npm run init-redis` rétablit les valeurs par défaut (`npm run demo:reset` remet en plus toute la base 1
à zéro avant une démonstration, avec `SCAN` + `DEL` et jamais `FLUSHDB`, et refuse de tourner sur une
autre base que la 1) ; au démarrage, le serveur recrée les règles
manquantes avec `HSETNX`.

📷 **CAPTURE 5** — terminal : `HSET rules:routes /api/data 3` puis 5 requêtes → `200 200 200 429 429`.

### 8.4 Statistiques et administration

`/admin/health` (PING, 503 si Redis est indisponible), `/admin/stats`, `/admin/clients` (SCAN +
pipeline), `/admin/reset?scope=all|counters|stats` (SCAN + DEL, règles et historique conservés),
`/admin/history` (`XREVRANGE tests:runs`), `/admin/timeline?range=60|300|900`,
`/admin/rules` (GET / PUT validé), `/admin/algorithm` (GET / PUT).

### 8.5 Dashboard

Page HTML/CSS/JS sans framework (style classique : barre latérale, thème clair, responsive) servie par Express ; seule dépendance
externe : Chart.js (CDN). Elle est pensée pour **expliquer le mécanisme pendant la soutenance** :

- **en-tête** : statut Redis (`PING` + temps de réponse), choix fenêtre fixe / glissante ;
- **parcours d'une requête** (Bouton → Script Python → Middleware → Redis → 200 / 429), animé pendant
  un test ;
- **filtre Trafic** Réel / Tests / Tout (« Tout » par défaut, « Tests » automatiquement pendant un scénario ; messages explicites quand il n'y a aucune donnée) ;
- **cartes** Total / Acceptées / Bloquées / Taux de blocage (`stats:real` / `stats:test`) ;
- **6 scénarios de test** lançables par bouton (`POST /admin/run/:scenario`) : le serveur exécute le
  script Python (`child_process.execFile`, liste blanche, un scénario à la fois, délai maximal) et
  renvoie un JSON ; le résultat s'affiche en **grille** (un carré par requête, vert = 200, rouge
  hachuré = 429), barre de synthèse et verdict CONFORME / NON CONFORME ;
- **inspecteur Redis** : pour chaque requête récente, les commandes réellement exécutées (`HGET`,
  `INCR`, `EXPIRE`, `TTL` ou `ZREMRANGEBYSCORE`, `ZADD`, `ZCARD`…, `HINCRBY`, `PUBLISH`) et leurs
  réponses, lues dans le journal ;
- **clients suivis** avec barre de quota, compte à rebours du TTL et badge d'état ;
- **graphique temps réel** (Chart.js) des requêtes acceptées / bloquées par seconde sur 60 s ;
- **journal** des 50 dernières requêtes avec leur source (Lists `log:real`, `log:test`) ;
- **alertes** en toast, poussées par Redis Pub/Sub puis Server-Sent Events ;
- **comparaison fenêtre fixe / glissante** à partir du scénario Frontière ;
- **règles par route** modifiables et bouton Reset ; **bannière rouge Fail-Open** si Redis est hors
  ligne.

Les données sont insérées avec `textContent` (jamais `innerHTML`) : une fausse IP contenant du HTML ne
peut pas exécuter de script (faille XSS testée puis corrigée aussi côté serveur par `net.isIP`). Les
429 sont rouges **et hachurés**, pour rester distincts des 200 pour un lecteur daltonien.

📷 **CAPTURE 6** — dashboard après le scénario Burst 100 : grille 30 verts / 70 rouges, verdict, inspecteur.
📷 **CAPTURE 7** — dashboard après Multi-clients : grille par IP, trois clients 10.0.0.x, un seul bloqué.
📷 **CAPTURE 8** — dashboard avec la **bannière rouge** (Redis arrêté).

### 8.6 Fail-Open

Si Redis est indisponible, le middleware laisse passer la requête, ajoute l'en-tête
`X-RateLimit-Status: fail-open` et écrit un avertissement dans la console. Justification : le rate
limiting est une protection secondaire ; le rendre bloquant transformerait une panne de Redis en panne
totale de l'API pour les clients légitimes.

📷 **CAPTURE 9** — logs du serveur pendant la panne : `Erreur de connexion`, lignes `FAIL-OPEN`,
puis `Connecté ... (base 1)`.

### 8.7 Bonus : fenêtre glissante

Activable par `RATE_LIMIT_ALGORITHM=sliding` ou à chaud par `PUT /admin/algorithm` (ou le dashboard).
Démonstration avec une fenêtre réduite à 10 s et une limite de 5 : 3 requêtes à t = 0 s
(`200 200 200`), 3 à t = 6 s (`200 200 429`, la fenêtre contient 5 requêtes), 4 à t = 11 s
(`200 200 200 429` : les 3 requêtes de t = 0 sont sorties de la fenêtre, celles de t = 6 y sont encore).
Une fenêtre fixe aurait au contraire tout libéré d'un coup.

📷 **CAPTURE 10** — `ZRANGE … WITHSCORES` d'une fenêtre glissante + colonne « glissante » du dashboard.

## 9. Tests et résultats

**Protocole.** Cinq scripts Python (`requests`, `concurrent.futures`) et un script de panne. Chaque
script vérifie le serveur, remet les compteurs à zéro par l'API d'administration, lit la limite
effective dans Redis, envoie ses requêtes et conclut par un verdict CONFORME / NON CONFORME avec un
code de sortie exploitable. La vérification finale a été faite sur un **clone neuf** du dépôt
(`git clone`, `npm install`, `cp .env.example .env`, `npm run init-redis`, `npm start`), dans une
VM Ubuntu 26.04 sous VMware Workstation, Redis 8.0.5, Node.js 22, Python 3.14, le 7 décembre 2026.

| Test | Scénario | Résultat mesuré | Verdict |
|---|---|---|---|
| `normal.py` | 20 requêtes séquentielles | 20 × 200 ; `Remaining` 29 → 10 ; 6,0 ms en moyenne | ✅ |
| `burst.py` | 100 requêtes, 10 threads | **30 × 200 + 70 × 429**, 0 erreur ; 100 requêtes en 0,22 s (464 req/s) ; temps moyen 19,5 ms (min 9,4 / max 33,1) ; `Retry-After: 60` | ✅ |
| `reset.py` | 35 requêtes, attente 61 s | 30 × 200 + 5 × 429 ; 429 juste après ; **200 après 61 s**, `Remaining = 29` | ✅ |
| `multi_clients.py` | 3 IP simultanées (40 / 10 / 10 req.) | 10.0.0.1 : 30 × 200 + 10 × 429 ; 10.0.0.2 et 10.0.0.3 : 10 × 200 ; 3 clés distinctes dans Redis | ✅ |
| `bruteforce.py` | 8 mots de passe faux + le bon | tentatives 1–5 : 401 ; **bloqué à la 6e** (429, `Retry-After: 60`) ; bon mot de passe : 429 | ✅ |
| `panne_demo.sh` | rafale de 100 requêtes en 11 s, Redis coupé ~4 s | 56 × 200 + 5 × 429 + **39 en Fail-Open**, **0 erreur**, temps moyen 9,5 ms ; reconnexion automatique | ✅ |
| `burst.py` (glissante) | idem en mode `sliding` | 30 × 200 + 70 × 429 ; 0,24 s (414 req/s) ; 22,5 ms en moyenne | ✅ |
| `multi_clients.py`, `bruteforce.py` (glissante) | idem en mode `sliding` | résultats identiques | ✅ |
| `frontiere.py` | 1 requête, attente ~57 s, 29 requêtes, passage de la frontière, 30 requêtes — fixe (10.0.9.1) et glissante (10.0.9.2) en parallèle | en 6,1 s autour de la fin de fenêtre : **fixe 59 acceptées** (≈ 2 × 30), **glissante 30** (= limite) | ✅ |

📷 **CAPTURE 11** — récapitulatif coloré de `burst.py` (séquence, compteurs, verdict).
📷 **CAPTURE 12** — fin de `reset.py` (compte à rebours, phase 3 à 200, verdict).
📷 **CAPTURE 13** — `bruteforce.py` (tentatives 1 à 9).
📷 **CAPTURE 14** — `panne_demo.sh` ou procédure manuelle (séquence `.…o…x`).

**Analyse.**

- **Atomicité** : dans `burst.py`, la séquence affichée montre des 429 intercalés parmi les 200 (ex.
  `..........................x....xxxx`) : les requêtes parallèles n'arrivent pas dans l'ordre
  d'envoi. Le total reste pourtant toujours exactement 30 / 70 sur toutes les exécutions, ce qui
  confirme qu'aucune requête n'est perdue ni comptée deux fois grâce à `INCR`.
- **Coût du contrôle** : en séquentiel, une requête complète (HTTP + 4 à 6 commandes Redis) prend
  environ 4 à 6 ms en local. Les temps plus élevés de `burst.py` (≈ 20 ms) traduisent la file
  d'attente de 10 requêtes simultanées dans un seul processus Node, pas le coût de Redis
  (`PING` : 0 à 3 ms).
- **TTL** : `reset.py` prouve la réinitialisation sans aucune intervention : la clé disparaît à
  l'expiration (`TTL` = -2) et le compteur repart à 1.
- **Isolation** : `multi_clients.py` montre qu'un client abusif bloqué n'affecte pas les autres.
- **Force brute** : le blocage intervient **avant** la vérification du mot de passe ; l'attaquant ne
  peut même pas savoir s'il a trouvé le bon. À 5 essais par minute, tester 10 000 mots de passe
  prendrait plus de 33 heures.
- **Panne** : aucune erreur, aucun ralentissement (les commandes échouent immédiatement) ; les
  39 requêtes servies pendant la coupure n'ont été ni limitées ni comptées, ce qui est le coût
  assumé du Fail-Open. Le nombre exact varie légèrement d'une exécution à l'autre (38 à 41) selon
  l'instant de la coupure.

Les procédures et résultats détaillés du test de panne figurent dans `docs/test-panne.md`.

## 10. Difficultés, limites et perspectives

**Difficultés rencontrées**

- [À compléter avec votre vécu. Exemples réels du projet :] la base 0 de Redis contenait déjà les
  données d'un autre TP ; un reset aurait pu les toucher → passage à une base dédiée (`REDIS_DB=1`)
  et reset par `SCAN MATCH` ciblé, jamais `FLUSHDB`.
- Un serveur de développement resté actif (`npm run dev`) occupait le port 3000 et n'avait pas relu
  le `.env` : les tests interrogeaient le mauvais serveur. L'erreur `EADDRINUSE` était ignorée
  silencieusement → ajout d'un message clair et d'un arrêt du processus.
- Une fausse adresse IP contenant du HTML (`X-Forwarded-For: <img … onerror=…>`) était acceptée et
  affichée dans le dashboard → validation `net.isIP` côté serveur et affichage par `textContent`.
- Ubuntu interdit `pip install` global (PEP 668) et `python3-venv` n'était pas installé → environnement
  virtuel documenté, `requests` disponible via le paquet système.

**Limites**

1. **Fail-Open** : pendant une panne de Redis, les requêtes ne sont ni limitées ni comptées. C'est un
   choix de disponibilité contre sécurité, assumé, borné dans le temps (reconnexion ≤ 2 s après le
   retour de Redis) et signalé (logs, header, health 503, bannière).
2. **Atomicité partielle de la fenêtre fixe** : `INCR` puis `EXPIRE` sont deux commandes. Si le serveur
   s'arrête entre les deux, la clé reste sans TTL. Un filet de sécurité (`TTL == -1 → EXPIRE`) corrige
   ce cas à la requête suivante, mais ne le rend pas impossible.
3. **Fenêtre glissante en deux temps** : la transaction `MULTI` ajoute la requête, puis un `ZREM`
   séparé la retire si elle est refusée. Entre les deux, une requête concurrente peut compter un
   élément de trop et être refusée à tort (jamais acceptée à tort).
4. **Persistance** : sans persistance, un redémarrage de Redis efface compteurs, règles et
   statistiques. L'installation utilisée a la persistance RDB (instantané à l'arrêt) mais pas l'AOF :
   un crash peut perdre les écritures depuis le dernier instantané. Les règles perdues sont recréées
   par `HSETNX`, les compteurs repartent à zéro (au bénéfice des clients).
5. **Point de panne unique** : une seule instance Redis, sans réplication.
6. **Administration non authentifiée** : les routes `/admin` et le dashboard sont accessibles sans
   identification (prototype).
7. **Algorithme actif en mémoire** : propre à une instance du serveur, remis à la valeur du `.env` au
   redémarrage.
8. **Limitation par IP uniquement** : plusieurs utilisateurs derrière une même IP (NAT d'entreprise)
   partagent un quota ; un attaquant disposant de nombreuses IP (botnet) contourne la limite.

**Perspectives**

- **Scripts Lua** (`EVAL` / `FUNCTION`) : exécuter `INCR` + `EXPIRE` + `TTL`, ou `ZREMRANGEBYSCORE` +
  `ZCARD` + `ZADD` conditionnel, en **une seule opération atomique** côté Redis, ce qui supprime les
  limites 2 et 3 et réduit les allers-retours réseau. Alternative pour la fenêtre fixe :
  `SET key 0 EX 60 NX` puis `INCR` (perspective : la commande `SET` n'est pas utilisée aujourd'hui,
  `INCR` crée la clé tout seul).
- **Haute disponibilité** : réplication maître-réplique et **Redis Sentinel** (basculement
  automatique en quelques secondes) ou Redis Cluster ; persistance **AOF** (`appendonly yes`).
- **Mode Fail-Closed configurable** par route (503 pour `/api/login`), ou limitation de secours en
  mémoire locale pendant la panne.
- **Authentification de l'administration** (jeton dans `.env`, rôles) et **ACL Redis** (utilisateur
  Redis limité aux clés `ratelimit:*`, `rules:*`, `stats:*`).
- **Limitation par utilisateur authentifié** (`ratelimit:user:<id>:<route>`), quotas par offre,
  liste blanche / liste noire d'IP (Set Redis).
- **Algorithme token bucket** pour autoriser de courtes rafales tout en limitant le débit moyen.
- **Temps réel** : remplacer le polling par des Server-Sent Events alimentés par le Pub/Sub de Redis ;
  historique des statistiques par minute (Redis Streams ou TimeSeries).

## 11. Conclusion

Redis Shield répond à la problématique posée : une API exposée est protégée par un middleware qui
limite les requêtes par IP, par route et par période, répond 429 avec `Retry-After` et réinitialise
automatiquement ses compteurs. Tous les scénarios de test exigés sont conformes : 30 requêtes
acceptées et 70 bloquées sur une rafale de 100, retour à la normale après expiration du TTL,
isolation des clients, blocage d'une attaque par force brute dès la 6e tentative, et maintien du
service pendant une panne de Redis.

Le projet montre surtout pourquoi Redis est l'outil adapté : ses opérations atomiques garantissent un
comptage exact sous forte concurrence, son TTL natif supprime toute tâche de nettoyage, ses Sorted
Sets rendent possible une fenêtre glissante précise, et ses transactions, pipelines et `SCAN`
permettent une administration efficace sans bloquer le service. La modélisation retenue — une String
par compteur, un Sorted Set par fenêtre glissante, un Hash pour les règles et un pour les
statistiques — utilise pour chaque besoin la structure la plus simple qui y répond.

Les limites identifiées (Fail-Open, atomicité partielle, instance unique) sont documentées et ont des
solutions connues — scripts Lua, Sentinel, persistance AOF — qui constitueraient les prochaines étapes
vers un usage en production.

[À compléter : ce que ce projet vous a appris personnellement.]

---

## Utilisation de l'IA

> Section obligatoire. **À relire et adapter pour qu'elle corresponde exactement à votre usage réel.**

**Outil utilisé** : Claude (Anthropic), via l'assistant de développement en ligne de commande
Claude Code, dans la VM Ubuntu 26.04 sous VMware Workstation du projet.

**Méthode de travail.** Le projet a été mené étape par étape selon un plan fixé au départ (serveur et
connexion Redis, API, middleware fenêtre fixe, Fail-Open, règles, statistiques et administration,
fenêtre glissante, tests, dashboard, test de panne, documentation). À chaque étape, l'assistant :

- expliquait l'objectif et les choix techniques ;
- proposait le code, commenté en français, en particulier chaque commande Redis ;
- fournissait les commandes de test (`curl`, `redis-cli`, scripts) et les résultats attendus ;
- exécutait lui-même les tests dans l'environnement et en rapportait les résultats réels ;
- proposait des questions de soutenance avec leurs réponses.

**Ce que l'IA a produit** : la majeure partie du code source (`src/`, `public/`, `scripts/`, `tests/`),
les documents (`README.md`, `docs/`) et le présent brouillon de rapport, à partir de mon cahier des
charges (stack, structure, modèle de données Redis, liste des fonctionnalités et des tests imposés).
Elle a aussi détecté et corrigé des problèmes en cours de route (faille XSS via `X-Forwarded-For`,
erreur de port ignorée, base Redis partagée avec un autre TP).
Dans une seconde phase, elle a refait le dashboard à partir de mon cahier des charges (organisation
en 12 zones) : journal Redis (List), alertes Pub/Sub + SSE, inspecteur des commandes, lancement des
scénarios depuis l'interface et scénario « Frontière ».

**Ce que j'ai fait** [à compléter honnêtement, par exemple] : définition du plan et des contraintes ;
vérification de chaque étape sur mon poste (tests `curl`, `redis-cli`, dashboard, procédure de panne
réelle) ; relecture du code ligne par ligne pour pouvoir l'expliquer ; décisions (choix de la base
Redis 1, ajout de la recréation automatique des règles…) ; captures d'écran, mise en page du rapport
et des diapositives.

**Vérification et esprit critique.** Les résultats chiffrés de ce rapport proviennent d'exécutions
réelles des scripts de test, non de valeurs inventées. [À compléter : exemples où vous avez demandé
une explication, contesté ou modifié une proposition.] Je reste responsable du contenu rendu et je suis
en mesure d'expliquer chaque partie du code lors de la soutenance.

---

## Annexes

- A. `README.md` — installation et exécution
- B. `docs/redis-keys.md` — modèle de données Redis détaillé
- C. `docs/test-panne.md` — procédure et résultats du test de panne
- D. `docs/conformite.md` — correspondance exigences → preuves
- E. Historique Git (`git log --oneline`) 📷 **CAPTURE 15**
