# Chapitre 5 — Fenêtre fixe et fenêtre glissante (à partir du code réel)

Exemples avec **limite = 30 requêtes / 60 s** (`/api/products`, `rules:routes`).

---

## 5.1 Fenêtre fixe (Fixed Window) — `src/middleware/rateLimiter.js:73-149` [IMPLÉMENTÉ]

### Fonctionnement exact
1. Clé `ratelimit:ip:<ip>:<route>` (l. 76).
2. `INCR` → `count` (l. 100).
3. Si `count === 1` : `EXPIRE key 60` (l. 106-108) → **la fenêtre démarre à la 1re requête du client**,
   pas à une minute « ronde » de l'horloge.
4. `TTL` → secondes restantes (l. 112) ; filet `ttl === -1` → `EXPIRE` (l. 118-121).
5. `count > limit` → 429 avec `Retry-After = ttl` ; sinon `next()` (l. 143-148).
6. Quand le TTL atteint 0, **Redis supprime la clé** ; la requête suivante recommence à 1.

### Calcul de la limite
- Acceptée si `count ≤ limit` ; refusée si `count > limit`.
- `X-RateLimit-Remaining = max(0, limit − count)`.
- Le compteur **continue d'augmenter** sur les requêtes refusées (31, 32…), sans conséquence :
  la clé expire quand même à la fin de la fenêtre.

### Exemple chiffré (limite 30)
| Temps | Requête | INCR → | TTL | Réponse | Remaining |
|---|---|---|---|---|---|
| t = 0 s | n°1 | 1 (+ EXPIRE 60) | 60 | 200 | 29 |
| t = 10 s | n°20 | 20 | 50 | 200 | 10 |
| t = 15 s | n°30 | 30 | 45 | 200 | 0 |
| t = 16 s | n°31 | 31 | 44 | **429**, Retry-After 44 | 0 |
| t = 60 s | — | clé supprimée par Redis | -2 | — | — |
| t = 61 s | n°32 | 1 (+ EXPIRE 60) | 60 | 200 | 29 |

C'est exactement ce que vérifie `tests/reset.py` (35 requêtes, attente 61 s, puis 200 avec
remaining = 29).

### Problème de la frontière (burst à la limite)
Le compteur repart de 0 **d'un coup**. Un client peut envoyer 29 requêtes à t = 57 s (juste avant
la fin) puis 30 à t = 61 s (juste après) : **59 requêtes acceptées en ~4 s**, presque 2 × la limite.
Prouvé par `tests/frontiere.py` (IP simulée 10.0.9.1 : fixe ≈ 2L−1 = 59 acceptées).

### Avantages / inconvénients
| + | − |
|---|---|
| 1 entier par (IP, route) : mémoire minimale | effet de frontière (≈ 2 × la limite) |
| 3 commandes simples (`INCR`, `EXPIRE`, `TTL`) | `INCR` + `EXPIRE` non atomiques ensemble |
| `INCR` atomique → comptage exact en rafale | fenêtre propre à chaque client (pas alignée) |
| nettoyage automatique par TTL | |

---

## 5.2 Fenêtre glissante (Sliding Window Log) — `src/middleware/slidingWindowLimiter.js:29-113` [IMPLÉMENTÉ, bonus]

### Fonctionnement exact
1. Clé `slidingwindow:ip:<ip>:<route>` (l. 32), un **Sorted Set** : membre = id unique, score = ms.
2. `now = Date.now()`, `windowStart = now − 60000` (l. 41-42).
3. `MULTI` (l. 55-69) : `ZREMRANGEBYSCORE 0 windowStart` → `ZADD now member` → `ZCARD` →
   `ZRANGE 0 0 WITHSCORES` → `PEXPIRE 60000` → `EXEC`.
4. `count = ZCARD` (inclut la requête courante).
5. Si `count > limit` → `ZREM member` (l. 86-88) : seules les requêtes **acceptées** restent.
6. `resetSeconds = max(1, ceil((oldestScore + 60000 − now) / 1000))` (l. 99) = quand la plus ancienne
   requête sortira de la fenêtre → `X-RateLimit-Reset` et `Retry-After`.

### Exemple chiffré (limite 30)
| Temps | Évènement | ZCARD | Réponse |
|---|---|---|---|
| t = 0 s | 10 requêtes | 1 → 10 | 200 |
| t = 30 s | 20 requêtes | 11 → 30 | 200 |
| t = 45 s | 1 requête | 31 → ZREM | **429**, Retry-After = ceil(0 + 60 − 45) = **15 s** |
| t = 60,1 s | 1 requête | les 10 de t=0 sont purgées → 20 + 1 = 21 | 200 |

Frontière : avec 29 requêtes à t = 57 s puis 30 à t = 61 s, à t = 61 s le Sorted Set contient encore
les 29 (+ celle de t = 0 si < 60 s) → seulement 1 place → **au plus 30 acceptées sur toute
période de 60 s**. Prouvé par `frontiere.py` (IP 10.0.9.2 : glissante ≤ L).

### Avantages / inconvénients
| + | − |
|---|---|
| limite respectée **à tout instant** | mémoire : jusqu'à `limit` membres par (IP, route) au lieu d'1 entier |
| `Retry-After` précis | 5 commandes + `ZREM` séparé |
| MULTI : pas d'entrelacement des 5 commandes | dépend de l'horloge du serveur Node (`Date.now()`) |

Le dashboard l'affiche : « Coût mémoire : 1 entier par client (fixe) contre jusqu'à 30 éléments de
Sorted Set (glissante) » (`dashboard.js:872`).

---

## 5.3 Différences résumées

| | Fixe | Glissante |
|---|---|---|
| Type Redis | String | Sorted Set |
| Commandes | `INCR`, `EXPIRE`, `TTL` | `ZREMRANGEBYSCORE`, `ZADD`, `ZCARD`, `ZRANGE`, `PEXPIRE`, `ZREM` |
| Atomicité | `INCR` seul atomique | bloc `MULTI` atomique, `ZREM` à part |
| Requêtes refusées | comptées (compteur > limit) | retirées (`ZREM`) |
| Remise à zéro | d'un coup (TTL) | progressive (chaque requête sort à son tour) |
| Effet de frontière | oui (≈ 2 × limite) | non |
| Mémoire / client | O(1) | O(limite) |
| `blocked` dans `/admin/clients` | `count > limit` | `count >= limit` (`metricsService.js:238`) |
| Choix | `RATE_LIMIT_ALGORITHM` ou `PUT /admin/algorithm` (mémoire, `rulesService.js:108-121`) | idem |

---

## 5.4 Gestion du temps et du TTL

- **Fixe** : temps géré **par Redis** (horloge de Redis, `EXPIRE` en secondes). Le serveur Node ne
  calcule aucune date.
- **Glissante** : temps géré **par Node** (`Date.now()` en ms) pour les scores ; Redis gère
  seulement `PEXPIRE`. Avec plusieurs serveurs Node aux horloges décalées, les scores seraient
  incohérents **[THÉORIE]** — la solution serait d'utiliser l'heure de Redis (`TIME`) dans un script
  Lua **[PRÉVU : audit point 6]**.
- `stats:sec:<t>` utilise aussi `Date.now()` (`metricsService.js:56`) et expire après 960 s.

---

## 5.5 Problèmes de concurrence (race conditions)

### Fenêtre fixe
1. **INCR** est atomique : 100 requêtes simultanées → valeurs 1…100 distinctes → exactement 30 × 200
   et 70 × 429 (`burst.py`, 10 threads). **Pas** de « lire-puis-écrire » côté Node.
2. **INCR puis EXPIRE** sont deux allers-retours. Cas possibles :
   - le serveur plante (ou Redis coupe, ou timeout 500 ms) entre les deux → clé **sans TTL** →
     le client serait bloqué indéfiniment. **Mitigation** : `ttl === -1` → `EXPIRE` (l. 118-121),
     mais seulement **quand le client revient**.
   - deux requêtes simultanées : A fait `INCR → 1`, B fait `INCR → 2` avant le `EXPIRE` de A →
     B voit `TTL = -1` et pose aussi `EXPIRE 60`. Résultat correct (deux EXPIRE quasi simultanés).
3. Solution complète **[PRÉVU]** : script Lua (`EVAL`) qui fait INCR + EXPIRE + TTL atomiquement, ou
   `SET key 0 EX 60 NX` + `INCR` **[AMÉLIORATION]**.

### Fenêtre glissante
1. Les 5 commandes du `MULTI` sont exécutées sans entrelacement : deux requêtes ne peuvent pas lire
   le même ZCARD.
2. Le `ZREM` d'une requête refusée est **hors** du MULTI (l. 87). Entre `EXEC` et `ZREM`, une autre
   requête peut compter le membre refusé. Effet : un client peut être **bloqué une fois de trop**
   (sur-blocage), **jamais** laissé passer au-delà de la limite. C'est une erreur « du côté sûr ».
   Correction **[PRÉVU]** : tout faire dans un script Lua.
3. Le membre unique `${now}-${random 6 caractères}` (l. 46) évite qu'un `ZADD` écrase un autre membre
   de la même milliseconde (risque de collision très faible, non nul).

### Statistiques
`recordRequest` est un `MULTI` (`metricsService.js:58-70`) → `total` = `allowed + blocked` toujours
cohérent. Mais il est **séparé** de la décision (INCR) : si Redis coupe entre les deux, la requête est
servie en Fail-Open et n'est pas comptée.

---

## 5.6 Algorithmes non implémentés (pour répondre aux questions) [THÉORIE]

| Algorithme | Idée | Présent ? |
|---|---|---|
| Token bucket | jetons qui se rechargent à débit constant, autorise des rafales | non |
| Leaky bucket | file vidée à débit constant | non |
| Sliding window counter | moyenne pondérée de 2 fenêtres fixes (2 entiers) | non |
| Sliding window log | journal horodaté (Sorted Set) | **oui** (= la « glissante » du projet) |
