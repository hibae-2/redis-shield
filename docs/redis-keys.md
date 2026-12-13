# Modèle de données Redis — Redis Shield

Toutes les clés sont dans la **base 1** (`REDIS_DB=1`) : vérification avec `redis-cli -n 1 ...`.

## Vue d'ensemble

| Clé | Type | Rôle | TTL | Nombre de clés |
|---|---|---|---|---|
| `ratelimit:ip:<ip>:<route>` | **String** (entier) | Compteur de la fenêtre fixe | **60 s**, fixé à la 1re requête | 1 par couple (IP, route) actif |
| `slidingwindow:ip:<ip>:<route>` | **Sorted Set** | Horodatages des requêtes (fenêtre glissante, bonus) | **60 s**, renouvelé à chaque requête | 1 par couple (IP, route) actif |
| `rules:routes` | **Hash** | Limite par route | aucun (permanent) | 1 |
| `stats:real` / `stats:test` | **Hash** | Statistiques de session **par source de trafic** : total / allowed / blocked + `since` (début) | aucun (permanent) | 2 |
| `stats:sec:<seconde>` | **Hash** | Requêtes acceptées / bloquées pendant une seconde (graphique 1 / 5 / 15 min) | **960 s** (16 min) | ≤ 960 |
| `log:real` / `log:test` | **List** | Journal des 50 dernières requêtes de chaque source (JSON + commandes Redis exécutées) | aucun (taille plafonnée à 50) | 2 |
| `alerts` | **canal Pub/Sub** (pas une clé) | Alerte temps réel à chaque 429 | — (message non stocké) | 0 clé |
| `tests:runs` | **Stream** | Historique des scénarios de test (résultat de chaque exécution) | aucun (plafonné à ~200 entrées) | 1 |

Exemple d'état de la base après quelques tests :

```
$ redis-cli -n 1 --scan --pattern '*'
rules:routes
stats:real
stats:test
log:real
log:test
stats:sec:1797018532
ratelimit:ip:127.0.0.1:/api/products
ratelimit:ip:10.0.0.1:/api/products
slidingwindow:ip:127.0.0.1:/api/data
```

## Conventions de nommage

- **Préfixe = espace de noms** : `ratelimit:`, `slidingwindow:`, `rules:`, `stats:`, `log:`. Les clés d'un même
  rôle se retrouvent avec un seul motif `SCAN MATCH ratelimit:ip:*`, et le reset ne peut toucher
  qu'aux compteurs.
- **`ip:<ip>`** : la dimension de limitation est explicite dans la clé (on pourrait ajouter
  `user:<id>` sans conflit).
- **`<route>`** = `/api/` + premier segment (`/api/products`, même pour `/api/products/2`) :
  un attaquant ne peut pas contourner la limite en variant l'identifiant.
- **Séparateur `:`** (convention Redis). La route commence toujours par `/` : la clé est découpée sur
  `":/"`, ce qui fonctionne aussi pour les IPv6 (qui contiennent des `:` mais jamais `:/`).
- **IP normalisée** : `::ffff:127.0.0.1` et `::1` deviennent `127.0.0.1` ; une valeur qui n'est pas
  une IP valide (`net.isIP`) est remplacée par l'adresse réelle de la connexion.

---

## 1. `ratelimit:ip:<ip>:<route>` — String (compteur, fenêtre fixe)

**Exemple** : `ratelimit:ip:127.0.0.1:/api/products` → `"12"`, TTL 41 s.

**Fichier** : `src/middleware/rateLimiter.js`

| Commande | Quand | Rôle |
|---|---|---|
| `INCR key` | à chaque requête | +1 et renvoie la nouvelle valeur ; crée la clé à 1 si absente. **Atomique** |
| `EXPIRE key 60` | seulement si `INCR` a renvoyé 1 | démarre la fenêtre de 60 s |
| `TTL key` | à chaque requête | secondes restantes → headers `X-RateLimit-Reset` et `Retry-After` |
| `EXPIRE key 60` | si `TTL` renvoie -1 | filet de sécurité : clé restée sans expiration |
| `GET key` + `TTL key` | `/admin/clients` (pipeline) | lecture pour le dashboard |
| `SCAN 0 MATCH ratelimit:ip:* COUNT 100` + `DEL` | `/admin/reset` | suppression ciblée, non bloquante |

**TTL** : 60 s (`RATE_LIMIT_WINDOW`), posé **une seule fois** au début de la fenêtre. Redis supprime
la clé tout seul à l'expiration → le compteur repart de 0 sans aucun code de nettoyage.

**Pourquoi ce choix**

- String + `INCR` est la structure la plus légère possible : un entier de quelques octets par client.
- `INCR` est atomique (Redis exécute les commandes une par une) : 100 requêtes simultanées donnent
  exactement 100 incréments (vérifié par `burst.py` : toujours 30 / 70).
- Le TTL rend la réinitialisation automatique, exigence du sujet.
- `EXPIRE` n'est **pas** rappelé à chaque requête : sinon un client régulier repousserait sans cesse
  la fin de sa fenêtre et ne serait jamais réinitialisé.

**Limite connue** : `INCR` puis `EXPIRE` sont deux commandes distinctes (non atomiques ensemble).
Un arrêt du serveur entre les deux laisserait une clé sans TTL (client bloqué à vie) : d'où le
filet de sécurité `TTL == -1 → EXPIRE`. Solution totalement atomique : script Lua (`EVAL`).

---

## 2. `slidingwindow:ip:<ip>:<route>` — Sorted Set (fenêtre glissante, bonus)

**Exemple** :

```
$ redis-cli -n 1 ZRANGE "slidingwindow:ip:127.0.0.1:/api/data" 0 -1 WITHSCORES
1) "1796673430467-h99s9h"      ← membre : horodatage + suffixe aléatoire (unicité)
2) "1796673430467"             ← score  : horodatage en millisecondes
3) "1796673430488-6eqrk9"
4) "1796673430488"
```

**Fichier** : `src/middleware/slidingWindowLimiter.js`

Commandes exécutées **dans une transaction `MULTI … EXEC`** à chaque requête :

| # | Commande | Rôle |
|---|---|---|
| 1 | `ZREMRANGEBYSCORE key 0 <now − 60000>` | supprime les requêtes de plus de 60 s |
| 2 | `ZADD key <now> <now>-<aléatoire>` | enregistre la requête courante |
| 3 | `ZCARD key` | nombre de requêtes dans les 60 dernières secondes |
| 4 | `ZRANGE key 0 0 WITHSCORES` | plus ancienne requête → calcul de `Retry-After` |
| 5 | `PEXPIRE key 60000` | la clé d'un client inactif disparaît |

Puis, **si la requête est refusée** : `ZREM key <membre>` (seules les requêtes acceptées comptent).

Lecture pour le dashboard (`/admin/clients`, pipeline) : `ZCOUNT key <now − 60000> +inf` (comptage
sans modification) et `PTTL key`. Reset : `SCAN MATCH slidingwindow:ip:*` + `DEL`.

**TTL** : 60 000 ms, **renouvelé à chaque requête** (contrairement à la fenêtre fixe) : la clé ne doit
disparaître que lorsque sa requête la plus récente a plus de 60 s.

**Pourquoi ce choix**

- Le Sorted Set trie les membres par score (horodatage) : supprimer « tout ce qui est plus vieux que
  60 s » se fait en une commande, en O(log N + M).
- Le comptage est exact à tout instant : plus de pic « 2 × la limite » au changement de fenêtre,
  défaut de la fenêtre fixe (démontré : à t = 11 s, exactement les places libérées par les requêtes
  de t = 0 redeviennent disponibles).
- Suffixe aléatoire dans le membre : un Sorted Set n'accepte pas deux fois le même membre ; deux
  requêtes dans la même milliseconde seraient sinon comptées une seule fois.
- `ZREM` des requêtes refusées : un client qui insiste n'allonge pas son blocage.

**Coût** : mémoire proportionnelle au nombre de requêtes (jusqu'à `limite` éléments par client et par
route, ~30 au lieu d'un seul entier).

---

## 3. `rules:routes` — Hash (règles par route)

```
$ redis-cli -n 1 HGETALL rules:routes
1) "/api/products"   2) "30"
3) "/api/data"       4) "30"
5) "/api/login"      6) "5"
```

**Fichiers** : `src/services/rulesService.js`, `scripts/init_redis.js`, `src/routes/adminRoutes.js`

| Commande | Quand | Rôle |
|---|---|---|
| `HGET rules:routes <route>` | à **chaque** requête `/api` | limite de la route (relue à chaque fois → modifiable à chaud) |
| `HGETALL rules:routes` | `GET /admin/rules`, `/admin/clients` | toutes les règles en une commande |
| `HSET rules:routes <route> <limite>` | `PUT /admin/rules`, dashboard | créer / modifier une règle |
| `HSET rules:routes r1 30 r2 30 r3 5` | `npm run init-redis` | écrit les 3 règles par défaut en une commande |
| `MULTI` / `DEL rules:routes` / `HSET rules:routes r1 30 r2 30 r3 5` / `EXEC` | `npm run demo:reset` | retire aussi les routes ajoutées ; `MULTI` évite que le serveur lise un Hash vide entre les deux |
| `HSETNX rules:routes <route> <limite>` (dans `MULTI`) | à chaque connexion à Redis | recrée une règle manquante **sans écraser** une règle modifiée |

**TTL** : aucun — configuration permanente.

**Pourquoi ce choix**

- Un Hash regroupe toutes les règles sous une seule clé : `HGETALL` pour l'administration, `HGET`
  en O(1) pour le middleware.
- Stocker les règles dans Redis (et non dans le code ou le `.env`) permet de les modifier **sans
  redémarrer** le serveur (`redis-cli -n 1 HSET rules:routes /api/login 3` → effet immédiat).
- Validation : une valeur absente ou invalide (non entière, hors de 1 à 10000) est remplacée par
  `RATE_LIMIT_DEFAULT` ; `PUT /admin/rules` refuse une route ou une limite invalide (400).

---

## 4. `stats:real` et `stats:test` — Hash (statistiques par source de trafic)

```
$ redis-cli -n 1 HGETALL stats:real
1) "since"    2) "2026-12-13T20:15:02.310Z"
3) "total"    4) "36"
5) "allowed"  6) "30"
7) "blocked"  8) "6"
```

**Deux sources de trafic** : une requête qui porte le header `X-Traffic-Source: test` est comptée dans
`stats:test` ; **toute autre requête** est du trafic réel (`stats:real`). Tous les scripts
`tests/*.py` envoient ce header (`TEST_HEADERS` dans `tests/common.py`). Ainsi les chiffres « Réel »
du dashboard ne contiennent que les vraies tentatives (navigateur, curl, Postman…).

**Plus de `stats:global`** : le total « Tout » n'est pas stocké, le serveur calcule
`stats:real + stats:test` à la lecture. Garder un troisième Hash obligerait à écrire chaque requête
deux fois, et les trois compteurs pourraient diverger (une seule source de vérité).

`since` = début de la **session de statistiques** de la source, en ISO 8601 UTC (le `Z` final = UTC).
Pour « Tout », c'est la plus ancienne des deux dates.

**Fichier** : `src/services/metricsService.js`

| Commande | Quand | Rôle |
|---|---|---|
| `MULTI` / `HINCRBY stats:<source> total 1` / `HINCRBY stats:<source> allowed\|blocked 1` / (+ `stats:sec:*`, voir § 5) / `EXEC` | à chaque requête `/api` limitée | incrémente les compteurs de **sa** source d'un bloc |
| `HSETNX stats:<source> since <maintenant>` | dans le même `MULTI`, à chaque requête | écrit `since` **seulement s'il n'existe pas** (1re requête d'une session) ; sinon ne fait rien et renvoie 0 |
| Pipeline `HGETALL stats:real` + `HGETALL stats:test` | `GET /admin/stats` (dashboard toutes les 2 s) | lit les deux sources en un aller-retour → `{ real, test, all }` |
| `DEL stats:<source> log:<source>` + `HDEL` des champs `<source>:*` de `stats:sec:*` + `HSET stats:<source> since <maintenant>` | `POST /admin/reset?scope=real\|test` (bouton « Réinitialiser les statistiques », selon le filtre) ; `scope=stats\|all` = les deux | nouvelle session pour cette source, **l'autre n'est pas touchée** |

**TTL** : aucun — cumul depuis le début de la session (`since`). Le reset des statistiques ne touche
ni aux compteurs des clients, ni aux règles, ni à l'historique des tests (`tests:runs`).

**Limite** : le header est écrit par le client. Un client peut donc se déclarer « test » pour sortir
ses requêtes des statistiques réelles. Il reste **limité exactement pareil** (le header ne change que
le classement dans les statistiques, jamais le compteur de rate limiting). Voir `docs/limites.md`.

**Pourquoi ce choix**

- `HINCRBY` est atomique et crée le champ à 0 s'il n'existe pas : aucune initialisation nécessaire.
- La transaction `MULTI/EXEC` garantit l'invariant `total = allowed + blocked` : aucune autre commande
  ne peut s'intercaler entre les deux incréments.
- Les requêtes servies en Fail-Open (Redis indisponible) ne sont pas comptées : c'est une conséquence
  assumée de la panne.

---

## 5. `stats:sec:<seconde>` — Hash (graphique « requêtes par seconde »)

```
$ redis-cli -n 1 HGETALL stats:sec:1797018532
1) "real:allowed"  2) "1"
3) "test:allowed"  4) "5"
5) "test:blocked"  6) "2"
$ redis-cli -n 1 TTL stats:sec:1797018532
(integer) 937
```

Un seul Hash par seconde, **un champ par source et par résultat** (`real:allowed`, `real:blocked`,
`test:allowed`, `test:blocked`).

`<seconde>` = horodatage Unix en secondes (`Math.floor(Date.now() / 1000)`).

**Fichier** : `src/services/metricsService.js` (`recordRequest`, `getTimeline`)

| Commande | Quand | Rôle |
|---|---|---|
| `HINCRBY stats:sec:<s> <source>:allowed\|blocked 1` | à chaque requête limitée, **dans le même `MULTI`** que `stats:<source>` | compte la requête dans la seconde en cours |
| `EXPIRE stats:sec:<s> 960` | idem | la clé disparaît seule après 16 minutes |
| Pipeline de 60, 300 ou 900 × `HMGET stats:sec:<s> real:allowed real:blocked test:allowed test:blocked` | `GET /admin/timeline?range=60\|300\|900&source=real\|test\|all` (sélecteur 1 / 5 / 15 min + filtre Trafic) | toutes les secondes de la période en **un seul aller-retour** réseau ; le serveur les regroupe en 60 barres (1 s, 5 s ou 15 s par barre) |
| `SCAN MATCH stats:sec:*` + pipeline `HDEL stats:sec:<s> <source>:allowed <source>:blocked` | `POST /admin/reset?scope=real\|test\|stats\|all` | efface le graphique d'**une** source ; un Hash sans champ disparaît seul |

**TTL** : 960 s. Le graphique affiche au plus 15 min (900 s) ; la minute de marge évite qu'une seconde
disparaisse pendant qu'on la lit.

**Pourquoi ce choix**

- Une clé **par seconde** + TTL = une série temporelle « jetable » : Redis fait le ménage, aucune
  tâche de nettoyage, et la mémoire reste bornée (au plus ~960 petits Hash, un seul par seconde
  ayant reçu au moins une requête).
- Les données viennent de Redis et non du navigateur : le graphique est juste même si le dashboard
  était fermé pendant le test, et identique dans tous les onglets.
- `HMGET` (plusieurs champs d'un Hash en une commande) renvoie `[nil, nil]` pour une seconde sans
  requête : pas d'erreur, on affiche 0.
- Alternative possible : Redis Stack propose un module **TimeSeries** ; inutile ici, et absent d'une
  installation Redis standard.

---

## 6. `log:real` et `log:test` — Lists (journal des 50 dernières requêtes de chaque source)

```
$ redis-cli -n 1 LLEN log:real
(integer) 50
$ redis-cli -n 1 LRANGE log:test 0 0
1) "{\"id\":\"1797018532412-k3f9a\",\"at\":\"2026-12-13T19:48:52.412Z\",\"source\":\"test\",\"method\":\"POST\",\"path\":\"/api/login\",\"ip\":\"127.0.0.1\",
    \"route\":\"/api/login\",\"status\":429,\"algorithm\":\"fixed\",\"count\":7,\"limit\":5,
    \"resetSeconds\":60,\"ms\":6,\"trace\":[{\"cmd\":\"HGET rules:routes /api/login\",\"result\":\"5\"},
    {\"cmd\":\"INCR ratelimit:ip:127.0.0.1:/api/login\",\"result\":\"7\"}, ...]}"
```

Une List **par source** : effacer le trafic de test (`DEL log:test`) ne touche jamais au journal réel.
Le filtre « Tout » lit les deux listes et les fusionne par date (dans le serveur).

Chaque élément est un objet JSON : heure, source, méthode, URL, IP, route, **code HTTP final** (200, 401,
429…), compteur, limite, durée, et `trace` = la liste des **commandes Redis réellement exécutées**
pour cette requête avec leur réponse (affichée par l'**inspecteur Redis** du dashboard).

**Fichier** : `src/services/journalService.js`

| Commande | Quand | Rôle |
|---|---|---|
| `LPUSH log:<source> <json>` | à la fin de chaque requête `/api` (événement `finish`) | ajoute l'entrée **en tête** (index 0) |
| `LTRIM log:<source> 0 49` | juste après, dans le même `MULTI` | garde seulement les index 0 à 49 : la liste ne dépasse jamais 50 |
| `LRANGE log:<source> 0 49` | `GET /admin/logs?source=real\|test` (dashboard) | lit les 50 entrées, la plus récente d'abord |
| `LRANGE log:real 0 49` + `LRANGE log:test 0 49` | `GET /admin/logs?source=all` | fusion par date, 50 plus récentes |
| `DEL log:<source>` | `POST /admin/reset?scope=real\|test\|stats\|all` | vide le journal de la source |

**TTL** : aucun — c'est `LTRIM` qui borne la taille, pas le temps.

**Pourquoi ce choix**

- `LPUSH` + `LTRIM` est le motif classique de la **liste plafonnée** (*capped list*) : toujours les N
  derniers événements, mémoire constante, deux commandes en O(1) amorti.
- Une List conserve l'**ordre d'insertion** (contrairement à un Set) : `LRANGE 0 49` renvoie
  directement les requêtes de la plus récente à la plus ancienne, sans tri.
- `MULTI` : aucune autre écriture ne peut s'intercaler entre `LPUSH` et `LTRIM`.
- L'écriture a lieu **après** l'envoi de la réponse HTTP (`res.on('finish')`) : le journal n'ajoute
  aucun délai au client, et il enregistre le vrai code final (ex. 401 sur `/api/login`).
- En cas d'erreur Redis pendant l'écriture, l'erreur est ignorée : le journal ne doit jamais faire
  échouer l'API (même logique que le Fail-Open). Les requêtes servies en Fail-Open ne sont pas
  journalisées.
- Les commandes du journal lui-même (`LPUSH`, `LTRIM`) ne figurent pas dans la `trace` de l'entrée :
  elles sont exécutées après sa construction (l'inspecteur les signale en grisé).

---

## 7. `alerts` — canal Pub/Sub (alertes temps réel)

Ce n'est **pas une clé** : `SCAN` ne le voit pas, `DBSIZE` ne le compte pas. Un canal Pub/Sub n'existe
que le temps de transmettre un message.

**Fichiers** : `src/services/alertsService.js`, `src/services/journalService.js`

```
middleware (429) ──PUBLISH alerts──▶ Redis ──▶ connexion abonnée (SUBSCRIBE alerts)
                                                    │
                       navigateur ◀── SSE ──────────┘   GET /admin/events (EventSource)
```

| Commande | Quand | Rôle |
|---|---|---|
| `PUBLISH alerts <json>` | à chaque réponse **429** | envoie `{ts, ip, route, count, limit, retryAfter, algorithm}` à tous les abonnés ; renvoie le **nombre d'abonnés** qui l'ont reçu (visible dans l'inspecteur) |
| `SUBSCRIBE alerts` | au démarrage du serveur, sur une **2e connexion** | reçoit chaque message et le relaie aux navigateurs en Server-Sent Events |

Observer le canal à la main : `redis-cli SUBSCRIBE alerts` (dans un autre terminal), puis lancer
`python3 tests/bruteforce.py`.

**Pourquoi ce choix**

- Pub/Sub **pousse** l'information au lieu d'attendre le prochain polling : l'alerte apparaît
  instantanément dans le dashboard (toast).
- **Deux connexions** : une connexion en mode `SUBSCRIBE` ne peut plus envoyer que des commandes
  d'abonnement ; la connexion principale reste libre pour `INCR`, `HGET`… (`redis.duplicate()`).
  ioredis se réabonne automatiquement après une coupure.
- **Fire and forget** : Redis ne stocke pas les messages. Sans abonné, l'alerte est perdue
  (`PUBLISH` renvoie 0) — acceptable pour une notification ; l'historique, lui, est dans
  `log:real` / `log:test`. Pour des messages persistants, il faudrait un **Stream** (`XADD` / `XREAD`).
- Les canaux Pub/Sub sont **communs à toute l'instance Redis** (ils ignorent `SELECT`) : le canal
  `alerts` n'écrit rien, ni en base 0 ni en base 1. Si un autre projet de la même instance utilisait
  un canal `alerts`, il faudrait le préfixer (ex. `redis-shield:alerts`).
- **SSE plutôt que WebSocket** : le flux ne va que du serveur vers le navigateur ; SSE est du HTTP
  simple, et `EventSource` se reconnecte seul (champ `retry: 3000`).

---

## 8. `tests:runs` — Stream (historique des tests)

```
$ redis-cli -n 1 XRANGE tests:runs - +
1) 1) "1797190883544-0"
   2)  1) "scenario"  2) "normal"     3) "title"    4) "Usage normal"
       5) "total"     6) "20"         7) "ok"       8) "20"
       9) "blocked"  10) "0"         11) "verdict" 12) "CONFORME"
      13) "duree_ms" 14) "1301"      15) "avg_ms"  16) "13.2"
2) 1) "1797190885156-0"
   2) …
```

**Qu'est-ce qu'un Stream ?** Un **journal d'événements en ajout seul** (*append-only log*), introduit
dans Redis 5. Chaque entrée est un petit ensemble de couples champ → valeur, comme un Hash, et porte
un **identifiant** `<millisecondes>-<numéro>` attribué par Redis :

- `1797190883544-0` = heure Unix en millisecondes (13/12/2026 19:41:23,544 UTC) + numéro de séquence
  (0, 1, 2… si plusieurs entrées arrivent dans la même milliseconde) ;
- les identifiants sont **toujours croissants** : le Stream est trié par date, sans index à gérer ;
- la date de chaque test vient donc de Redis lui-même, pas d'un champ ajouté à la main.

**Fichier** : `src/services/scenarioService.js` (`saveRun`, `getHistory`, `listScenarios`)

| Commande | Quand | Rôle |
|---|---|---|
| `XADD tests:runs MAXLEN ~ 200 * scenario … total … ok … blocked … verdict … duree_ms … avg_ms …` | à la fin de chaque scénario lancé depuis le dashboard | ajoute une entrée ; `*` = Redis choisit l'identifiant ; `MAXLEN ~ 200` garde environ les 200 dernières |
| `XREVRANGE tests:runs + - COUNT 50` | `GET /admin/history` (panneau « Historique des tests ») | les 50 plus récentes, **de la plus récente à la plus ancienne** (`+` = fin, `-` = début) |
| `XREVRANGE tests:runs + - COUNT 200` | `GET /admin/scenarios` | dernier résultat de chaque scénario (badge « CONFORME · HH:MM:SS ») |
| `XRANGE tests:runs - +` / `XLEN tests:runs` | à la main (`redis-cli`) | tout lire dans l'ordre chronologique / compter les entrées |

**`MAXLEN ~ 200`** : sans limite, un Stream grossit indéfiniment. `MAXLEN 200` couperait exactement à
200 entrées ; avec `~` (« environ »), Redis ne supprime que des **blocs entiers** de son stockage
interne : c'est plus rapide, et le Stream peut contenir quelques entrées de plus que 200.

**TTL** : aucun. L'historique survit à « Réinitialiser les statistiques » et au reset des compteurs.

**Pourquoi un Stream et pas une List ?**

| | List (`log:real`) | Stream (`tests:runs`) |
|---|---|---|
| Contenu d'une entrée | une chaîne (ici du JSON) | des champs nommés, lisibles dans `redis-cli` |
| Date | à stocker soi-même | dans l'identifiant, attribuée par Redis |
| Lecture par période | non (seulement par position) | oui : `XRANGE tests:runs 1797190880000 1797190890000` |
| Plafond | `LTRIM 0 49` (commande séparée) | `MAXLEN ~ 200` dans le même `XADD` |
| Lecteurs multiples | non | oui, avec des *consumer groups* (`XREADGROUP`, non utilisé ici) |

Le journal des requêtes reste une List : 50 entrées, lues toujours en entier, très fréquentes. Les
tests sont des **événements datés** qu'on veut garder et relire par date : c'est le rôle d'un Stream.

---

## Commandes transversales

| Commande / mécanisme | Où | Rôle |
|---|---|---|
| `SELECT 1` | ioredis, à chaque (re)connexion | travailler dans la base dédiée |
| `AUTH <mot de passe>` | ioredis, si `REDIS_PASSWORD` est défini | authentification |
| `PING` | `GET /admin/health` | santé de Redis + latence |
| `SCAN <curseur> MATCH <motif> COUNT 100` | `/admin/clients`, `/admin/reset` | parcours **non bloquant** (jamais `KEYS`) |
| Pipeline | `/admin/clients`, `/admin/timeline` | toutes les lectures `GET`/`TTL`/`ZCOUNT`/`PTTL`/`HMGET` en un aller-retour réseau |
| `MULTI` / `EXEC` | stats, fenêtre glissante, `HSETNX`, journal (`LPUSH`+`LTRIM`) | exécution groupée sans interruption |

### Pourquoi `SCAN` et jamais `KEYS`

`KEYS motif` parcourt toute la base en une seule opération : Redis étant mono-thread, aucun autre
client n'est servi pendant ce temps — y compris le rate limiter lui-même. `SCAN` parcourt la base par
lots grâce à un curseur (on rappelle `SCAN` tant que le curseur renvoyé n'est pas `0`) et Redis traite
les autres commandes entre deux lots. Une clé pouvant être renvoyée deux fois, le résultat est
dédoublonné (`Set` JavaScript). Le reset supprime ensuite par paquets de 100 clés (`DEL k1 … k100`).

### Pipeline ou transaction ?

| | Pipeline | `MULTI` / `EXEC` |
|---|---|---|
| Objectif | performance : 1 aller-retour réseau pour N commandes | cohérence : exécution d'un bloc |
| Atomicité | non (d'autres commandes peuvent s'intercaler) | oui (aucune autre commande entre `MULTI` et `EXEC`) |
| Usage dans le projet | lecture des clients et du graphique pour le dashboard | stats (+ `HSETNX since`), fenêtre glissante, `HSETNX` des règles, journal |

Remarque : `MULTI/EXEC` n'annule pas les commandes en cas d'erreur (pas de *rollback*) ; il garantit
seulement qu'elles s'exécutent sans interruption.

## Fonctionnalités propres à Redis utilisées

1. **Expiration automatique des clés (TTL)** : `EXPIRE`, `PEXPIRE`, `TTL`, `PTTL` — réinitialisation
   des compteurs et des statistiques par seconde sans tâche de nettoyage.
2. **Opérations atomiques** : `INCR`, `HINCRBY` — comptage exact sous forte concurrence.
3. **Sorted Sets** : `ZADD`, `ZREMRANGEBYSCORE`, `ZCARD`, `ZCOUNT`, `ZRANGE … WITHSCORES`, `ZREM` —
   fenêtre glissante triée par horodatage.
4. **Transactions** `MULTI` / `EXEC` et **pipelining**.
5. **Streams** : `XADD … MAXLEN ~`, `XRANGE`, `XREVRANGE`, `XLEN` — historique daté des tests.
5. **Parcours incrémental** `SCAN` avec curseur.
6. **Bases logiques** numérotées (`SELECT`) pour l'isolation des données.
7. **Lists** : `LPUSH`, `LTRIM`, `LRANGE` — journal plafonné aux 50 dernières requêtes.
8. **Pub/Sub** : `PUBLISH`, `SUBSCRIBE` — alertes poussées en temps réel vers le dashboard (SSE).
