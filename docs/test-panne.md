# Test de panne — preuve du mode Fail-Open

## 1. Objectif

Démontrer que **l'API reste disponible quand Redis tombe** pendant un trafic soutenu :

- pendant la panne, les requêtes sont **acceptées sans limitation** (Fail-Open) au lieu d'échouer en 500 ;
- la panne est **visible** : avertissement console, header `X-RateLimit-Status: fail-open`,
  `/admin/health` en 503, bannière rouge sur le dashboard ;
- au retour de Redis, la **limitation reprend automatiquement**, sans redémarrer le serveur.

### Rappel du choix Fail-Open

Le rate limiting est une protection secondaire : le rendre bloquant transformerait une panne de
Redis en panne totale de l'API pour tous les clients légitimes. Le risque accepté est une période
sans limitation, bornée dans le temps et signalée. Mécanismes en jeu (voir `src/redisClient.js` et
`src/middleware/rateLimiter.js`) :

| Mécanisme | Effet pendant la panne |
|---|---|
| `enableOfflineQueue: false` | une commande envoyée pendant la coupure échoue **immédiatement** (pas d'attente) |
| `commandTimeout: 500` | une commande sans réponse échoue au bout de 500 ms maximum |
| `isRedisReady()` + `try/catch` | l'erreur est interceptée → `failOpen()` → `next()` |
| `retryStrategy` (≤ 2 s) | ioredis se reconnecte seul dès que Redis revient |

---

## 2. Procédure A — panne réelle du service Redis (démonstration principale)

### Préparation : 4 terminaux de la VM Ubuntu + le navigateur

| Terminal | Commande | Rôle |
|---|---|---|
| T1 | `npm start` | serveur Redis Shield (observer les logs) |
| T2 | `watch -n 1 'redis-cli -n 1 GET "ratelimit:ip:127.0.0.1:/api/products"'` | compteur en direct |
| T3 | *(prêt)* `python3 tests/burst.py --delay 0.1` | trafic : 100 requêtes en ~10 s |
| T4 | *(prêt)* `sudo service redis-server stop` | provoquer la panne |
| Navigateur | http://localhost:3000 | dashboard (bannière rouge) |

`--delay 0.1` envoie les requêtes une par une (≈ 10 s au total) pour laisser le temps de couper Redis
pendant le test ; sans cette option, les 100 requêtes partent en moins d'une seconde.

### Déroulé

1. **T3** : lancer `python3 tests/burst.py --delay 0.1`
2. **≈ 3 s plus tard, T4** : `sudo service redis-server stop`
3. Observer :
   - **T1** : `[Redis] Erreur de connexion : connect ECONNREFUSED 127.0.0.1:6379` (une seule fois),
     puis une ligne `[RateLimiter] FAIL-OPEN : Redis indisponible ...` par requête ;
   - **T2** : `Could not connect to Redis` ;
   - **Navigateur** : bannière rouge *« Redis est HORS LIGNE — mode Fail-Open »* sous 2 s ;
   - `curl -i localhost:3000/admin/health` → **503** `"status":"degraded"`.
4. **≈ 3 s plus tard, T4** : `sudo service redis-server start`
5. Observer :
   - **T1** : `[Redis] Connecté à 127.0.0.1:6379 (base 1)` en ≤ 2 s, plus aucune ligne FAIL-OPEN ;
   - **Navigateur** : la bannière disparaît, le tableau se remet à jour ;
   - **T3** : la fin de la rafale repasse en `200` puis `429`.
6. Lire le récapitulatif de `burst.py` (voir § 4).

### Preuves à conserver pour le rapport

- capture du récapitulatif de `burst.py` (séquence `.` / `o` / `x` et verdict) ;
- capture des logs T1 (erreur de connexion → FAIL-OPEN → reconnexion) ;
- capture du dashboard avec la bannière rouge, puis sans ;
- sortie de `curl -i localhost:3000/admin/health` pendant la panne (503) et après (200).

---

## 3. Procédure B — automatique, sans sudo (secours pour la soutenance)

```bash
bash tests/panne_demo.sh
```

Le script lance un **Redis temporaire** (port 6390, sans persistance) et une instance de Redis Shield
(port 3100) connectée à lui, exécute `burst.py --delay 0.1`, coupe Redis à t = 3 s
(`SHUTDOWN NOSAVE`) et le relance à t = 6 s, puis affiche les résultats et nettoie tout.
Le Redis principal (port 6379) et le serveur de développement (port 3000) ne sont **pas** touchés.

---

## 4. Résultat obtenu (procédure B, 7 décembre 2026)

```
Séquence  : ..........................ooooooooooooooooooooooooooooooooooooooooo..............................xxx
(. = 200   x = 429   o = 200 en Fail-Open   E = erreur)
Requêtes envoyées       : 100 en 10.64 s (9 req/s)
Acceptées (200)         : 56
Bloquées (429)          : 3
Acceptées en Fail-Open  : 41
Erreurs (autres codes)  : 0
Temps de réponse        : moyen 6.0 ms — min 2.4 ms — max 21.8 ms
  ✔ Aucune erreur pendant la panne (API toujours disponible)
  ✔ Le Fail-Open a bien été déclenché
  ██ VERDICT : CONFORME ██ (mode Fail-Open)
```

Logs du serveur :

```
[Redis] Connecté à 127.0.0.1:6390 (base 1)
[Redis] Reconnexion dans 200 ms...
[Redis] Erreur de connexion : connect ECONNREFUSED 127.0.0.1:6390
[RateLimiter] FAIL-OPEN : Redis indisponible (statut reconnecting) → GET /api/products autorisée sans limitation
   ... (41 lignes FAIL-OPEN)
[Redis] Connecté à 127.0.0.1:6390 (base 1)
```

`/admin/health` pendant la panne → `503 {"status":"degraded", ..., "mode":"fail-open"}` ;
après la reprise → `200 {"status":"ok", ...}`.

Les nombres exacts varient légèrement d'une exécution à l'autre (ex. 38 ou 41 requêtes en Fail-Open)
selon l'instant précis de la coupure ; le verdict, lui, reste identique.

### Lecture de la séquence

| Phase | Séquence | Explication |
|---|---|---|
| Avant la panne | 26 × `.` | limitation normale (compteur 1 → 26) |
| Panne (≈ 4 s) | 41 × `o` | Redis coupé : requêtes acceptées en Fail-Open, **0 erreur**, temps de réponse non dégradé |
| Après la reprise | 30 × `.` puis 3 × `x` | ioredis s'est reconnecté seul ; la limitation reprend (30 acceptées puis 429) |

Pourquoi 30 nouvelles requêtes acceptées après la reprise (et pas 4) ? Le Redis temporaire tourne
**sans persistance** : en redémarrant, il a perdu le compteur (26) → nouvelle fenêtre à 0.
Au total, 56 requêtes ont été limitées normalement et 41 sont passées sans contrôle : c'est le
**coût assumé** du Fail-Open.

---

## 5. Différence avec le vrai service (persistance RDB)

Le Redis installé par apt est configuré avec la persistance **RDB** (`CONFIG GET save` →
`3600 1 300 100 60 10000`, `appendonly no`). Lors d'un `sudo service redis-server stop`,
Redis **sauvegarde ses données sur disque** (`/var/lib/redis/dump.rdb`) avant de s'arrêter, et
les recharge au démarrage. Conséquences pour la procédure A :

- les **règles** `rules:routes` et les **statistiques** `stats:real` / `stats:test` survivent à la panne ;
- les **compteurs** reprennent là où ils en étaient : l'expiration est stockée comme une date absolue,
  donc une clé dont le TTL est écoulé pendant la panne est supprimée au rechargement, les autres
  gardent leur TTL restant ;
- la fin de la rafale montre donc en général **directement des 429** (le compteur d'avant la panne
  est conservé), au lieu de 30 nouvelles requêtes acceptées comme en procédure B ;
- les requêtes servies en Fail-Open, elles, n'ont **jamais été comptées**.

> Cas d'une panne **avec perte de données** (crash, `FLUSHDB`, Redis sans persistance) : le Hash
> `rules:routes` disparaît. À chaque (re)connexion (`ready`), le serveur recrée automatiquement les
> règles par défaut manquantes avec `HSETNX` (*set if not exists*), sans écraser une règle modifiée
> (log : `[Règles] Règles par défaut recréées (HSETNX) : ...`). Sans ce mécanisme, `/api/login`
> passerait silencieusement de 5 à 30 tentatives (limite par défaut du `.env`).

---

## 6. Conclusion

| Exigence | Résultat |
|---|---|
| L'API reste disponible si Redis tombe | ✅ 0 erreur sur 100 requêtes, dont 41 pendant la panne |
| La panne est détectée et signalée | ✅ log console, header `X-RateLimit-Status: fail-open`, health 503, bannière rouge |
| Pas de ralentissement pendant la panne | ✅ échec immédiat des commandes (`enableOfflineQueue: false`), 6 ms en moyenne |
| Reprise automatique | ✅ reconnexion ioredis ≤ 2 s, limitation de nouveau active, sans redémarrage |
| Limite assumée | ⚠️ les requêtes reçues pendant la panne ne sont ni limitées ni comptées |

**Pistes d'amélioration :** mode *Fail-Closed* (503) configurable pour les routes sensibles comme
`/api/login` ; limitation de secours en mémoire locale pendant la panne ; persistance AOF ou
réplication Redis (Sentinel) pour réduire la durée et l'impact d'une panne.
