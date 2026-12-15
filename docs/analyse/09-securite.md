# Chapitre 9 — Sécurité et problèmes techniques (sur l'implémentation réelle)

---

## 9.1 Atomicité de INCR

**[IMPLÉMENTÉ]** `redis.incr(key)` (`rateLimiter.js:100`). Redis exécute les commandes **une par une**
(boucle principale mono-thread) : `INCR` lit, ajoute 1 et écrit **sans qu'aucune autre commande ne
s'intercale**. 100 requêtes simultanées obtiennent 100 valeurs différentes. Preuve : `burst.py`
(10 threads) → toujours 30 × 200 / 70 × 429.
Contre-exemple **[THÉORIE]** : `GET` puis `SET valeur+1` depuis Node → deux requêtes lisent 12 et
écrivent toutes deux 13 → une requête « perdue » → la limite pourrait être dépassée.

## 9.2 Race conditions restantes

| Où | Problème | Effet | Statut |
|---|---|---|---|
| `rateLimiter.js:100-108` | `INCR` et `EXPIRE` séparés | crash/timeout entre les deux → clé sans TTL | **mitigé** par `ttl === -1` (l. 118-121) ; solution Lua **[PRÉVU]** |
| `slidingWindowLimiter.js:87` | `ZREM` hors du `MULTI` | sur-blocage possible d'une requête, jamais de dépassement | **[PRÉVU]** Lua |
| `recordRequest` vs décision | 2 allers-retours | requête Fail-Open non comptée | accepté |
| `scenarioService.js:76,150` | variable `running` | un seul scénario à la fois (409) — fiable car Node est mono-thread | OK |

## 9.3 Fail-Open et Fail-Closed

- **[IMPLÉMENTÉ] Fail-Open partout** : Redis indisponible → requête servie **sans limite**, header
  `X-RateLimit-Status: fail-open`, log console (`rateLimiter.js:63-69`, appels l. 80-82, 127-129 ;
  `slidingWindowLimiter.js:34-36, 94-96`). Durée maximale d'une panne ressentie : ~500 ms
  (`commandTimeout`), 0 ms si ioredis sait déjà que la connexion est coupée (`enableOfflineQueue:false`).
  Prouvé par `tests/panne_demo.sh` et `docs/test-panne.md`.
- **Fail-Closed** = refuser (503) quand Redis est absent. **Non implémenté** ; **[PRÉVU]** au moins pour
  `/api/login` (audit point 7).
- **Risque actuel** : pendant une panne Redis, la force brute sur `/api/login` n'est **plus limitée**.
- Arguments à l'oral : Fail-Open = disponibilité (un bug du limiteur ne coupe pas l'API) ;
  Fail-Closed = sécurité (routes sensibles). Le bon choix dépend de la route.

## 9.4 X-Forwarded-For et usurpation d'IP

- **[IMPLÉMENTÉ]** `TRUST_PROXY` (`server.js:49-67`) : `false` par défaut (header ignoré), `loopback`
  (accepté seulement si la connexion vient de 127.0.0.1/::1), liste d'IP de proxys ; **`true` refusé**
  au démarrage. `getClientIp` valide avec `net.isIP` (`rateLimiter.js:38-40`).
- Prouvé par `tests/proxy.py` (3 cas).
- **Point d'attention dans VOTRE configuration** : votre `.env` contient `TRUST_PROXY=loopback`.
  Avec le **tunnel VS Code** (`localhost:3200`), les connexions arrivent par `sshd` depuis 127.0.0.1 :
  le navigateur (ou un outil) passant par le tunnel **pourrait** envoyer un `X-Forwarded-For` et choisir
  son IP. Risque faible (seul vous avez le tunnel), mais à dire : `loopback` est un **mode test** ;
  en démonstration de sécurité, repasser à `false`.
- Le header `X-Traffic-Source` est aussi **écrit par le client** : il ne change pas la limitation,
  seulement le classement des statistiques (documenté `docs/limites.md` § 2).

## 9.5 Sécurisation des routes Admin — **VULNÉRABILITÉ PRINCIPALE**

**Constat [IMPLÉMENTÉ… sans protection]** : aucune authentification sur `/admin/*`
(`adminRoutes.js` n'a aucun contrôle d'accès ; limite reconnue dans `README.md:326`,
`docs/conformite.md:196`, rapport § 10). Toute personne qui atteint le port 3000 peut :
- `POST /admin/reset?scope=counters` → **se débloquer elle-même** (annule tout le rate limiting) ;
- `PUT /admin/rules {route:'/api/login', limit:10000}` → désactiver la protection anti-force-brute ;
- `PUT /admin/algorithm` ; `POST /admin/run/:scenario` (lance des scripts Python côté serveur ; liste
  blanche + `execFile` → **pas** d'injection de commande, mais chaque scénario **remet les compteurs à
  zéro** pour tout le monde) ;
- lire les IP de tous les clients (`/admin/clients`, `/admin/logs`) ;
- ouvrir un nombre illimité de flux SSE (`/admin/events`) — les routes admin ne sont pas limitées.

**[PRÉVU]** clé admin dans un header `x-admin-key` (audit point 1, que vous devez coder vous-même) ;
**[AMÉLIORATION]** n'écouter que sur 127.0.0.1, ou reverse proxy avec authentification, HTTPS.

## 9.6 Mots de passe et `.env`

- **[IMPLÉMENTÉ]** `.env` est dans `.gitignore` (l. 5) et **n'a jamais été commité** (vérifié :
  `git ls-files` ne liste que `.env.example`, `git log -- .env` vide).
- `REDIS_PASSWORD`, `DEMO_USERNAME`, `DEMO_PASSWORD` sont lus dans `process.env`, jamais écrits dans le
  code (`redisClient.js:15`, `apiRoutes.js:109-110`). `bruteforce.py` lit le mot de passe dans `.env`
  (`common.env`).
- `/api/login` : message volontairement vague « Identifiants incorrects » (l. 118-122), longueurs
  bornées (l. 104).
- **Faiblesses** :
  - comparaison `password !== demoPass` (l. 120) **non à temps constant** **[AMÉLIORATION]** :
    `crypto.timingSafeEqual` ;
  - mot de passe en clair dans `.env` (compte fictif, acceptable ; en production : hash bcrypt/argon2) ;
  - Redis : utilisateur `default` **sans mot de passe** dans la VM (audit point 3) → **[PRÉVU]** ACL ;
  - **`REDIS_DB` absent ⇒ base 0** : `redisClient.js:21` (`?? '0'`). Sans `.env`, le serveur écrirait
    en base 0. `demo_reset.js` se protège (refus si `db !== 1`), mais pas le serveur.
    **[AMÉLIORATION]** refuser de démarrer si `REDIS_DB` est absent, ou défaut `1`.

## 9.7 Risques liés aux erreurs Redis

| Risque | Traitement actuel |
|---|---|
| requête HTTP bloquée en attendant Redis | `enableOfflineQueue:false`, `maxRetriesPerRequest:1`, `commandTimeout:500` (`redisClient.js:39-49`) |
| crash « Unhandled error event » | écouteurs `error` sur les 2 connexions (`redisClient.js:73`, `alertsService.js:35`) |
| règles perdues si Redis redémarre vide | `ensureDefaultRules` (HSETNX) à chaque `ready` (`server.js:24-33`) |
| journal qui échoue | erreurs ignorées, réponse déjà envoyée (`journalService.js:71`) |
| routes admin | garde 503 + gestionnaire d'erreurs 503 (`adminRoutes.js:104-109, 242-245`) |
| persistance | **non configurée par le projet** (dépend de la config `redis-server` : RDB/AOF) → **[PRÉVU]** étape B1 |

## 9.8 HTTP 401 vs 429 vs 500 (et 400, 404, 409, 412, 503, 504)

| Code | Sens | Dans le projet |
|---|---|---|
| **400** Bad Request | requête mal formée | validation (`apiRoutes.js:40,56,100,105`, `adminRoutes.js:83,132,144,191,216,225`, JSON invalide `server.js:97`) |
| **401** Unauthorized | identité non prouvée / mauvais identifiants | `/api/login` mauvais mot de passe (`apiRoutes.js:121`) |
| **404** Not Found | ressource inconnue | produit inexistant, route inconnue (`server.js:90`), scénario inconnu |
| **409** Conflict | conflit d'état | scénario déjà en cours (`scenarioService.js:152`) |
| **412** Precondition Failed | condition non remplie | test ignoré car `TRUST_PROXY=false` (`scenarioService.js:192`) |
| **429** Too Many Requests | trop de requêtes, réessayer plus tard (`Retry-After`) | limiteurs (`rateLimitResponse.js:28`) |
| **500** Internal Server Error | erreur du serveur | `.env` sans compte démo (`apiRoutes.js:115`), exception (`server.js:101`), script sans résultat |
| **503** Service Unavailable | dépendance indisponible | `/admin/health` et routes admin quand Redis est absent |
| **504** Gateway Timeout | délai dépassé | scénario tué par le timeout (`scenarioService.js:176`) |

Différence clé : **401** = « qui êtes-vous ? » (la requête est arrivée à l'API) ; **429** = « vous allez
trop vite » (refusée **avant** l'API, même avec le bon mot de passe — `bruteforce.py`) ; **500** = « c'est
le serveur qui a un problème ».

## 9.9 Pub/Sub vs Streams

| | Pub/Sub (`alerts`) | Stream (`tests:runs`) |
|---|---|---|
| Stockage | **aucun** (fire and forget) | **persistant** dans une clé |
| Abonné absent | message perdu | lisible plus tard |
| Lecture | push en temps réel aux abonnés | `XRANGE` / `XREVRANGE` par plage d'ID, `XREAD` |
| ID / date | non | ID `ms-séq` = date |
| Taille | — | bornée par `MAXLEN ~ 200` |
| Usage ici | alerte instantanée 429 → SSE | historique des scénarios |
| Connexion | dédiée (mode abonné) | connexion normale |

## 9.10 KEYS vs SCAN

- `KEYS motif` parcourt **toutes** les clés en une seule commande : O(N), **bloque Redis** pendant ce
  temps (toutes les requêtes des clients attendent). Interdit en production.
- `SCAN curseur MATCH motif COUNT 100` (`metricsService.js:169-180`) renvoie un petit lot + un nouveau
  curseur ; on boucle jusqu'au curseur `0`. Redis reste disponible entre chaque appel. Peut renvoyer
  des doublons → `new Set(keys)` (l. 179). Peut manquer/compter des clés créées pendant le parcours
  (acceptable pour un dashboard).
- Le projet n'utilise **jamais** `KEYS` ni `FLUSHDB` (vérifié par recherche).

## 9.11 Autres constats

| Constat | Gravité | Où |
|---|---|---|
| Chart.js chargé depuis un CDN **sans attribut `integrity` (SRI)** | faible | `index.html:9` |
| HTTP en clair (pas de HTTPS) | moyen en réseau, acceptable en VM | `server.js:107` |
| Le journal stocke des IP (donnée personnelle, RGPD) | info | `journalService.js:92` ; « à compléter » dans `limites.md` |
| Fenêtre unique pour toutes les routes | conformité partielle (« selon la période ») | `RATE_LIMIT_WINDOW` |
| Limitation **par IP seulement** (pas par utilisateur / clé API) | conformité partielle (« selon l'utilisateur ») | audit point 4 **[PRÉVU]** |
| Algorithme actif en mémoire : perdu au redémarrage, non partagé entre plusieurs serveurs | faible | `rulesService.js:108-121` |
| Headers `X-RateLimit-*` seulement (pas les `RateLimit-*` IETF) | info | **[PRÉVU]** A6 |

## 9.12 Fonctionnalités annoncées mais absentes, et incohérences

| Annoncé où | Réalité |
|---|---|
| Plan « nouvelle phase » A2–A6, B1–B4 | **non faits** (seul A1 `demo:reset` existe) |
| Audit points 1, 3, 4, 5, 6, 7, 8, 9, 10 | **non faits** (seul le point 2, `TRUST_PROXY`, est fait) |
| `docs/utilisation-ia.md` (demandé) | **absent** |
| `docs/limites.md` « Sections à compléter » | non complétées |
| `tests/demo_reset.py` | **obsolète** : lit `stats['total']` (n'existe plus) → KeyError |
| `docs/conformite.md` § B1 | numéros de ligne périmés ; TTL « 120 s » au lieu de **960 s** |
| `dashboard.js:8, 534` | mentionnent `log:requests` (ancienne clé) |
| `dashboard.js:748` | « heure locale du navigateur » → c'est l'heure du serveur |
| `index.html:90` | « par défaut : trafic réel » → défaut **Tout** |
| `adminRoutes.js:189` | « une des 3 valeurs » → 5 valeurs |
| description du scénario `scenarioService.js:45` | « exactement 30 × 200 » suppose la limite par défaut (le script, lui, lit la vraie limite) |
