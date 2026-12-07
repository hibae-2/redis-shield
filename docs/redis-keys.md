# Modèle de données Redis — Redis Shield

Toutes les clés sont dans la **base 1** (`REDIS_DB=1`) : vérification avec `redis-cli -n 1 ...`.

## Vue d'ensemble

| Clé | Type | Rôle | TTL | Nombre de clés |
|---|---|---|---|---|
| `ratelimit:ip:<ip>:<route>` | **String** (entier) | Compteur de la fenêtre fixe | **60 s**, fixé à la 1re requête | 1 par couple (IP, route) actif |
| `slidingwindow:ip:<ip>:<route>` | **Sorted Set** | Horodatages des requêtes (fenêtre glissante, bonus) | **60 s**, renouvelé à chaque requête | 1 par couple (IP, route) actif |
| `rules:routes` | **Hash** | Limite par route | aucun (permanent) | 1 |
| `stats:global` | **Hash** | Compteurs globaux total / allowed / blocked | aucun (permanent) | 1 |

Exemple d'état de la base après quelques tests :

```
$ redis-cli -n 1 --scan --pattern '*'
rules:routes
stats:global
ratelimit:ip:127.0.0.1:/api/products
ratelimit:ip:10.0.0.1:/api/products
slidingwindow:ip:127.0.0.1:/api/data
```

## Conventions de nommage

- **Préfixe = espace de noms** : `ratelimit:`, `slidingwindow:`, `rules:`, `stats:`. Les clés d'un même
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

## 4. `stats:global` — Hash (statistiques)

```
$ redis-cli -n 1 HGETALL stats:global
1) "total"    2) "261"
3) "allowed"  4) "168"
5) "blocked"  6) "93"
```

**Fichier** : `src/services/metricsService.js`

| Commande | Quand | Rôle |
|---|---|---|
| `MULTI` / `HINCRBY stats:global total 1` / `HINCRBY stats:global allowed\|blocked 1` / `EXEC` | à chaque requête `/api` limitée | incrémente les deux compteurs d'un bloc |
| `HGETALL stats:global` | `GET /admin/stats` (dashboard toutes les 2 s) | lecture des 3 compteurs |
| `DEL stats:global` | `POST /admin/reset?scope=stats\|all` | remise à zéro |

**TTL** : aucun — cumul depuis le dernier reset.

**Pourquoi ce choix**

- `HINCRBY` est atomique et crée le champ à 0 s'il n'existe pas : aucune initialisation nécessaire.
- La transaction `MULTI/EXEC` garantit l'invariant `total = allowed + blocked` : aucune autre commande
  ne peut s'intercaler entre les deux incréments.
- Les requêtes servies en Fail-Open (Redis indisponible) ne sont pas comptées : c'est une conséquence
  assumée de la panne.

---

## Commandes transversales

| Commande / mécanisme | Où | Rôle |
|---|---|---|
| `SELECT 1` | ioredis, à chaque (re)connexion | travailler dans la base dédiée |
| `AUTH <mot de passe>` | ioredis, si `REDIS_PASSWORD` est défini | authentification |
| `PING` | `GET /admin/health` | santé de Redis + latence |
| `SCAN <curseur> MATCH <motif> COUNT 100` | `/admin/clients`, `/admin/reset` | parcours **non bloquant** (jamais `KEYS`) |
| Pipeline | `/admin/clients` | toutes les lectures `GET`/`TTL`/`ZCOUNT`/`PTTL` en un aller-retour réseau |
| `MULTI` / `EXEC` | stats, fenêtre glissante, `HSETNX` | exécution groupée sans interruption |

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
| Usage dans le projet | lecture des clients pour le dashboard | stats, fenêtre glissante, `HSETNX` des règles |

Remarque : `MULTI/EXEC` n'annule pas les commandes en cas d'erreur (pas de *rollback*) ; il garantit
seulement qu'elles s'exécutent sans interruption.

## Fonctionnalités propres à Redis utilisées

1. **Expiration automatique des clés (TTL)** : `EXPIRE`, `PEXPIRE`, `TTL`, `PTTL` — réinitialisation
   des compteurs sans tâche de nettoyage.
2. **Opérations atomiques** : `INCR`, `HINCRBY` — comptage exact sous forte concurrence.
3. **Sorted Sets** : `ZADD`, `ZREMRANGEBYSCORE`, `ZCARD`, `ZCOUNT`, `ZRANGE … WITHSCORES`, `ZREM` —
   fenêtre glissante triée par horodatage.
4. **Transactions** `MULTI` / `EXEC` et **pipelining**.
5. **Parcours incrémental** `SCAN` avec curseur.
6. **Bases logiques** numérotées (`SELECT`) pour l'isolation des données.
