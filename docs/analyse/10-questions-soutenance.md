# Chapitre 10 — Banque de questions pour la soutenance (avec réponses basées sur le code)

Conseil : pour chaque réponse, **citez le fichier** (« dans `rateLimiter.js`, ligne 100, … ») : cela
montre que vous connaissez votre code.

---

## A. Questions générales

**1. En une phrase, que fait Redis Shield ?**
Un middleware Express compte les requêtes de chaque IP sur chaque route dans Redis et répond 429
au-delà de la limite de la route ; un dashboard montre tout en temps réel.

**2. Pourquoi Redis et pas une variable JavaScript (Map) ?**
Une Map est perdue au redémarrage et n'est pas partagée entre plusieurs serveurs Node. Redis offre
`INCR` atomique, l'expiration automatique (TTL), des structures adaptées (Sorted Set, Hash…) et répond
en moins d'une milliseconde.

**3. Quelles sont les limites par défaut ?**
`/api/products` 30, `/api/data` 30, `/api/login` 5 requêtes par 60 s (`rulesService.js:25-29`),
stockées dans le Hash `rules:routes`.

**4. Pourquoi la base Redis 1 ?**
Pour ne pas mélanger nos clés avec d'autres données (base 0). `REDIS_DB=1` → ioredis envoie `SELECT 1`
à chaque connexion (`redisClient.js:34`).

**5. Quelles opérations Redis « significatives » utilisez-vous ?**
`INCR`, `EXPIRE`, `TTL`, `HGET/HSET/HSETNX/HINCRBY/HGETALL/HMGET/HDEL`, `ZADD/ZREMRANGEBYSCORE/ZCARD/
ZRANGE/ZREM/ZCOUNT`, `LPUSH/LTRIM/LRANGE`, `PUBLISH/SUBSCRIBE`, `XADD/XREVRANGE`, `SCAN`, `PING`,
`MULTI/EXEC`, pipeline.

**6. Quelles fonctionnalités propres à Redis ?**
TTL, opérations atomiques, Sorted Sets, transactions MULTI, pipelining, SCAN, Pub/Sub, Streams,
bases logiques.

## B. Architecture

**7. Décrivez le parcours d'une requête.**
`server.js:86` → `rateLimiter` (aiguillage) → `startTracking` → limiteur (IP, route, HGET limite, INCR,
EXPIRE, TTL, stats) → 429 **ou** `next()` → `apiRoutes` → réponse → au `finish`, journal (LPUSH/LTRIM)
et alerte si 429.

**8. Pourquoi les routes `/admin` ne sont-elles pas limitées ?**
Elles sont montées sur `/admin` sans le limiteur (`server.js:80`) : le dashboard interroge le serveur
toutes les 2 s, il serait lui-même bloqué.

**9. Pourquoi un fichier `services/` séparé des routes ?**
Séparation des responsabilités : les routes gèrent HTTP (validation, codes), les services parlent à
Redis. On peut réutiliser `getLimitForRoute` dans les deux limiteurs, `scanKeys` dans le reset et
`demo_reset.js`.

**10. Pourquoi une seule connexion Redis partagée ?**
Ouvrir une connexion par requête serait lent. `redisClient.js` exporte une instance unique ; Node
mettant les modules en cache, tous les `require` réutilisent la même.

**11. Pourquoi une deuxième connexion ?**
Une connexion en `SUBSCRIBE` ne peut plus envoyer d'autres commandes : `redis.duplicate()`
(`alertsService.js:32`).

## C. Middleware

**12. Qu'est-ce que `next()` ?**
La fonction qui passe la requête au middleware suivant. Si le limiteur ne l'appelle pas (429), l'API
n'est jamais exécutée.

**13. Comment récupérez-vous l'IP ?**
`req.ip` (Express), validée par `net.isIP`, sinon `req.socket.remoteAddress` ; on retire `::ffff:` et
on transforme `::1` en `127.0.0.1` (`rateLimiter.js:33-44`).

**14. Pourquoi `/api/products/1` et `/api/products/2` ont-ils le même compteur ?**
`getRouteKey` garde `/api` + le premier segment ; sinon un attaquant changerait l'id pour avoir un
compteur neuf.

**15. Pourquoi EXPIRE seulement quand count vaut 1 ?**
Sinon chaque requête repousserait la fin de la fenêtre et un client actif ne serait jamais débloqué.

**16. Que se passe-t-il si le serveur plante entre INCR et EXPIRE ?**
La clé resterait sans TTL. Le code vérifie `ttl === -1` et remet l'EXPIRE (`rateLimiter.js:118-121`).

**17. Que fait le middleware si Redis tombe ?**
Fail-Open : `failOpen()` laisse passer la requête, ajoute `X-RateLimit-Status: fail-open` et logue un
avertissement.

**18. Combien de temps une requête attend-elle si Redis est lent ?**
Au maximum 500 ms (`commandTimeout`), puis Fail-Open.

**19. Comment la limite est-elle lue ?**
`HGET rules:routes <route>` à chaque requête (`rulesService.js:54`) ; valeur invalide ou absente →
`RATE_LIMIT_DEFAULT`.

**20. Pourquoi relire la règle à chaque requête ?**
Pour qu'une modification (dashboard, redis-cli) s'applique immédiatement, sans redémarrer. Coût : un
`HGET` (O(1), < 1 ms).

## D. Fonctions importantes

**21. Que fait `recordRequest` ?**
Un `MULTI` : `HINCRBY stats:<source> total`, `HINCRBY … allowed|blocked`, `HINCRBY stats:sec:<s>
<source>:<champ>`, `EXPIRE stats:sec:<s> 960`, `HSETNX … since` (`metricsService.js:53-79`).

**22. Que fait `listClients` ?**
`SCAN` des clés des deux algorithmes, pipeline `GET/TTL` et `ZCOUNT/PTTL`, `HGETALL rules:routes`,
puis construit `{ip, route, count, limit, remaining, ttl, blocked}` trié par count.

**23. Que fait `ensureDefaultRules` et quand ?**
`HSETNX` des 3 règles dans un `MULTI` à chaque événement `ready` : recrée les règles manquantes sans
écraser celles modifiées.

**24. Comment `runScenario` lance-t-il Python en sécurité ?**
`execFile` (pas de shell), nom vérifié dans une liste blanche (`isKnown`), timeout, un seul scénario à
la fois (409).

**25. Comment le résultat du script revient-il au serveur ?**
Le script imprime une ligne `@@SHIELD_JSON@@ {json}` quand `SHIELD_JSON=1` ; le serveur la cherche dans
`stdout` et la parse.

## E. Redis

**26. Pourquoi un String pour la fenêtre fixe ?**
Un seul entier, `INCR` atomique, TTL sur la clé.

**27. Pourquoi un Sorted Set pour la glissante ?**
Les membres sont triés par horodatage : on purge les anciens en une commande (`ZREMRANGEBYSCORE`) et on
compte en O(1) (`ZCARD`).

**28. Pourquoi le membre contient-il un suffixe aléatoire ?**
Deux requêtes de la même milliseconde auraient le même membre ; un Sorted Set ne garde qu'un exemplaire
→ une requête ne serait pas comptée.

**29. Différence MULTI / pipeline ?**
MULTI : exécution d'un bloc, isolée. Pipeline : simple regroupement réseau sans isolation.

**30. Pourquoi LPUSH + LTRIM ?**
Liste plafonnée : la plus récente en tête, jamais plus de 50 éléments → mémoire bornée.

**31. Pourquoi `stats:sec:*` a-t-il un TTL de 960 s ?**
Le graphique affiche au maximum 15 min (900 s) ; une minute de marge. Redis nettoie seul.

**32. Pourquoi un Stream pour l'historique ?**
Il est persistant, ordonné, et l'ID donne la date ; `MAXLEN ~ 200` borne la taille.

**33. Pourquoi SCAN et pas KEYS ?**
KEYS bloque Redis pendant tout le parcours ; SCAN avance par petits lots avec un curseur.

**34. Comment vérifier dans Redis ?**
`redis-cli -n 1 GET ratelimit:ip:127.0.0.1:/api/products`, `TTL …`, `HGETALL rules:routes`,
`HGETALL stats:real`, `LRANGE log:test 0 4`, `XREVRANGE tests:runs + - COUNT 3`, `ZRANGE … WITHSCORES`.

## F. Algorithmes

**35. Quel est le défaut de la fenêtre fixe ?**
Effet de frontière : 30 requêtes juste avant la fin et 30 juste après → ~60 en quelques secondes.
Démontré par `frontiere.py`.

**36. Pourquoi retirer (ZREM) les requêtes refusées en glissante ?**
Pour ne compter que les requêtes acceptées ; sinon un client qui insiste resterait bloqué indéfiniment.

**37. Comment est calculé Retry-After en glissante ?**
`ceil((score de la plus ancienne + 60000 − maintenant) / 1000)`, au moins 1 (`slidingWindowLimiter.js:99`).

**38. Peut-on changer d'algorithme sans redémarrer ?**
Oui, `PUT /admin/algorithm` ; la valeur est en mémoire (perdue au redémarrage).

## G. Dashboard

**39. Comment le dashboard obtient-il les données ?**
Polling `fetch` toutes les 2 s des routes `/admin/*` (`refresh`, `dashboard.js:942`) + SSE pour les
alertes.

**40. Qu'est-ce que le SSE ?**
Une réponse HTTP qui reste ouverte (`text/event-stream`) dans laquelle le serveur écrit des événements ;
le navigateur les reçoit avec `EventSource` et se reconnecte seul.

**41. Pourquoi SSE et pas WebSocket ?**
Le flux va dans un seul sens (serveur → navigateur) ; SSE est du HTTP simple, sans bibliothèque, avec
reconnexion automatique.

**42. Comment éviter le XSS dans le dashboard ?**
Tout est inséré avec `textContent` / `createTextNode` (fonction `el`), jamais `innerHTML`.

**43. Comment fonctionne le filtre Réel / Tests ?**
Les scripts envoient `X-Traffic-Source: test` ; le serveur range la requête dans `stats:test` /
`log:test` ; le dashboard choisit la source à afficher.

**44. D'où vient la latence affichée ?**
`/admin/health` mesure le temps d'un `PING` côté serveur.

**45. Que montre l'Inspecteur Redis ?**
Les commandes réellement exécutées pour une requête, notées par `trace()` pendant le middleware et
stockées dans l'entrée du journal.

## H. Python et tests

**46. Comment envoyez-vous 100 requêtes simultanées ?**
`ThreadPoolExecutor(max_workers=10)` + `executor.map` (`burst.py:47-48`).

**47. Comment simulez-vous plusieurs IP ?**
Header `X-Forwarded-For`, accepté seulement si `TRUST_PROXY=loopback` et connexion locale.

**48. Comment prouvez-vous la réinitialisation par TTL ?**
`reset.py` : 35 requêtes, attente 61 s sans rien faire, la requête suivante reçoit 200 et `Remaining = 29`.

**49. Que signifient les codes de sortie ?**
0 conforme, 1 non conforme, 2 serveur injoignable, 3 test ignoré.

**50. Comment testez-vous la panne ?**
`panne_demo.sh` : Redis temporaire port 6390, arrêt brutal pendant `burst.py --delay 0.1`, vérification
du Fail-Open sans erreur.

## I. Choix technologiques

**51. Pourquoi ne pas utiliser `express-rate-limit` ?**
Le but pédagogique est de modéliser la limitation dans Redis nous-mêmes (clés, TTL, structures).

**52. Pourquoi ioredis ?**
Promesses, `multi`/`pipeline`/`duplicate`, options de résilience (`enableOfflineQueue`,
`commandTimeout`, `retryStrategy`).

**53. Pourquoi Express 5 ?**
Gestion native des erreurs des fonctions `async`, callback d'erreur dans `listen`.

## J. Questions pièges et approfondies

**54. INCR est atomique, donc votre fenêtre fixe est parfaitement atomique ?**
Non : INCR et EXPIRE sont deux commandes. Le filet `ttl === -1` corrige le cas du crash ; la solution
complète serait un script Lua (prévu, pas fait).

**55. Votre glissante est entièrement atomique ?**
Les 5 commandes du MULTI oui, mais le `ZREM` est à part : risque de sur-blocage ponctuel, jamais de
dépassement.

**56. Un attaquant peut-il contourner la limite ?**
Avec `X-Forwarded-For` : non par défaut (`TRUST_PROXY=false`). En changeant d'IP réelle (proxies, VPN) :
oui, c'est la limite d'une identification par IP (solution : clé API / utilisateur, prévu). Et
**surtout** : les routes `/admin` ne sont pas protégées, il pourrait faire `POST /admin/reset` pour se
débloquer — c'est la principale faiblesse, documentée.

**57. Que se passe-t-il pour `/api/login` si Redis tombe ?**
Fail-Open : plus de limite anti-force-brute pendant la panne. Il faudrait du Fail-Closed sur cette
route (prévu).

**58. Vos données survivent-elles à un redémarrage de Redis ?**
Cela dépend de la persistance (RDB/AOF) de `redis-server`, non configurée par le projet. Les règles
sont de toute façon recréées par `ensureDefaultRules` ; les compteurs sont temporaires par nature.

**59. Que se passe-t-il avec deux serveurs Node derrière un load balancer ?**
Les compteurs sont partagés (dans Redis), donc la limite est globale ; mais l'algorithme choisi est en
mémoire de chaque serveur, et la glissante dépend de l'horloge de chaque serveur.

**60. Pourquoi `remaining` ne devient-il jamais négatif ?**
`Math.max(0, remaining)` dans `setRateLimitHeaders`.

**61. Le compteur dépasse 30 en fenêtre fixe ?**
Oui, INCR continue sur les requêtes refusées (31, 32…). Sans effet : la clé expire quand même.

**62. Un client sans header `X-Traffic-Source` peut-il fausser vos stats ?**
Il peut s'ajouter le header pour être compté « test » et disparaître des stats réelles, mais il est
limité exactement pareil ; le filtre « Tout » le montre.

**63. 401 ou 429 au 6e essai de login avec le bon mot de passe ?**
429 : le limiteur passe avant la route, le mot de passe n'est même pas vérifié.

**64. Pourquoi pas `KEYS ratelimit:*` dans le reset ?**
Bloquant ; on utilise `SCAN` + `DEL` par paquets de 100, et jamais `FLUSHDB` (qui viderait toute la base).

**65. Si `REDIS_DB` est absent ?**
Le serveur prend la base 1 par défaut et affiche un avertissement (`redisClient.js:21-31`), jamais la
base 0 ; `demo_reset.js` refuse en plus de tourner hors base 1.

**66. Pourquoi le journal est-il écrit au `finish` ?**
Pour ne pas retarder la réponse : on journalise après l'envoi.

**67. Que se passe-t-il si personne n'écoute le canal `alerts` ?**
`PUBLISH` renvoie 0 et le message est perdu — c'est le principe du Pub/Sub.

**68. Pourquoi `MAXLEN ~` et pas `MAXLEN` exact ?**
`~` coupe par blocs entiers, plus efficace ; la taille peut dépasser 200 de quelques entrées.

**69. Quelle complexité pour vos opérations principales ?**
`INCR`, `EXPIRE`, `TTL`, `HGET`, `HINCRBY`, `ZCARD`, `LPUSH` : O(1). `ZADD`, `ZREM` : O(log N).
`ZREMRANGEBYSCORE` : O(log N + M supprimés). `LTRIM` : O(M supprimés). `SCAN` : O(1) par appel.

**70. Qu'avez-vous fait avec l'IA ?**
À compléter honnêtement par vous dans `docs/utilisation-ia.md` (fichier demandé, pas encore créé).
