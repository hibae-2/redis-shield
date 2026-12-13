# Audit de Redis Shield — avant la phase « réalisme, sécurité, conformité »

Audit réalisé sur le commit `e401448` (branche `main`), sans modification du code.
Vérifications faites sur la VM : lecture de `src/`, `public/`, `tests/`, `scripts/`, `docs/`, et
interrogation du Redis local (`ACL LIST`, `CONFIG GET …`, `SCAN` de la base 1).

Difficulté : **Facile** (< 1 h, un seul fichier) · **Moyenne** (quelques fichiers, nouveaux tests) ·
**Difficile** (change le cœur du middleware ou demande des choix de conception).

## Résumé

| # | Point | État actuel | Risque | Difficulté |
|---|---|---|---|---|
| 1 | Clé admin | `/admin/*` ouvert à tous | **Élevé** | Moyenne |
| 2 | `X-Forwarded-For` | accepté depuis 127.0.0.1 par défaut (`loopback`) | Moyen | Facile |
| 3 | Utilisateur ACL Redis | utilisateur `default`, **sans mot de passe**, `+@all ~* &*` | Moyen (local) / Élevé (réseau) | Moyenne |
| 4 | Limitation par clé API | inexistante (IP seulement) | Conformité : la fiche demande « selon l'utilisateur » | Difficile |
| 5 | Fenêtre par route | fenêtre unique `RATE_LIMIT_WINDOW` (`.env`) | Conformité : « selon la période » partiellement couvert | Moyenne |
| 6 | Atomicité (Lua) | `INCR` puis `EXPIRE` ; `MULTI` puis `ZREM` séparé | Faible à moyen | Moyenne |
| 7 | Fail-Open / Fail-Closed par route | Fail-Open partout, y compris `/api/login` | **Élevé** pour le login | Moyenne |
| 8 | Clés sans limite de taille | `stats:sec:*` a déjà un TTL ; 3 autres sources de croissance trouvées | Moyen | Facile |
| 9 | Catalogue réaliste | 5 produits codés en dur, pas de pagination | Réalisme | Facile |
| 10 | Simplification | dashboard 12 zones, ~3 600 lignes au total | Difficile à expliquer à l'oral | Moyenne |
| + | 12 constats supplémentaires | voir § 11 | — | — |

---

## 1. Sécurité des routes d'administration

**État actuel.** Toutes les routes `/admin/*` répondent sans authentification
(`src/routes/adminRoutes.js`). Le README le signale comme « limite assumée du prototype ».

**Risque — élevé.** N'importe qui pouvant joindre le port 3000 peut :
- remettre les compteurs à zéro (`POST /admin/reset`) et **annuler un blocage** en cours ;
- passer `/api/login` à 10 000 tentatives (`PUT /admin/rules`) ;
- lancer des scripts Python sur le serveur en boucle (`POST /admin/run/:scenario`, un à la fois,
  mais sans fin) ;
- ouvrir un nombre illimité de connexions SSE (`GET /admin/events`) ;
- lire les IP des clients (`/admin/clients`, `/admin/logs`).

**Correction proposée.**
- Middleware `requireAdminKey` monté au début du routeur admin. Il lit le header `x-admin-key` et le
  compare à `ADMIN_KEY` (lu depuis `.env`) avec `crypto.timingSafeEqual`.
- Piège : `timingSafeEqual` exige deux tampons **de même longueur**, sinon il lève une erreur. On
  compare donc les **empreintes SHA-256** des deux valeurs (toujours 32 octets).
- Réponse : 401 si la clé est absente ou fausse. Si `ADMIN_KEY` est vide, le serveur refuse de
  démarrer, ou répond 503 sur `/admin`.
- `GET /admin/health` peut rester public (il sert à la supervision).
- Dashboard : au 1er 401, il demande la clé avec `prompt()`, la garde dans `sessionStorage` et
  l'envoie dans chaque `fetch`.
- Tests Python : `common.py` lit `ADMIN_KEY` dans `.env` (la fonction `env()` existe déjà) et
  l'ajoute aux appels `/admin`. Le lanceur de scénarios la transmet déjà via `process.env`.

**Point bloquant à décider : `EventSource` ne peut pas envoyer de header personnalisé.** Le flux
d'alertes `GET /admin/events` ne peut donc pas utiliser `x-admin-key`. Trois options :

| Option | Simplicité | Inconvénient |
|---|---|---|
| a) clé dans l'URL : `/admin/events?key=…` | très simple | la clé apparaît dans l'historique du navigateur et les logs |
| b) `fetch()` + lecture du flux à la main (au lieu d'`EventSource`) | moyenne | ~30 lignes de plus ; plus de reconnexion automatique |
| c) laisser `/admin/events` public, en ne diffusant que des alertes sans IP | simple | fuite d'information limitée, mais réelle |

Recommandation : **a**, documentée dans `limites.md` (prototype en local, sans HTTPS de toute façon).

> Consigne : **c'est toi qui codes ce point** (je fournirai fichiers, étapes et indices, puis je relirai).

---

## 2. Usurpation d'IP via `X-Forwarded-For`

**État actuel.** `src/server.js:55` : `TRUST_PROXY` vaut `loopback` **par défaut**, même si la
variable est absente. Le header est donc cru pour toute connexion venant de la machine elle-même.
Une valeur qui n'est pas une IP est rejetée par `net.isIP` (`rateLimiter.js:38`).

**Risque — moyen, à expliquer avec nuance.**
- Avec `loopback`, un client **distant** ne peut pas usurper d'IP : Express ignore son header.
- En revanche, **tout programme local** peut changer d'IP à chaque requête. C'est exactement ce que
  font `multi_clients.py` et `frontiere.py`.
- Le vrai danger est la valeur `true` (ou une liste trop large) : n'importe qui obtient un compteur
  neuf à chaque requête, et la limitation est **totalement contournée**.
- Sans proxy devant le serveur, croire ce header n'a aucune utilité.

**Correction proposée.**
- Par défaut, `TRUST_PROXY` est désactivé (`false` si la variable est absente) ;
  `.env.example` : `TRUST_PROXY=false`.
- `GET /admin/health` indique `trustProxy: true/false`.
- `multi_clients.py` et `frontiere.py` lisent cette valeur. Si elle est fausse, ils s'arrêtent avec un
  message clair (« activez `TRUST_PROXY=loopback` dans `.env` puis redémarrez ») et un code de sortie
  distinct, au lieu d'un faux NON CONFORME.
- `docs/limites.md` : le risque, le rôle d'un reverse proxy (Nginx ajoute l'IP réelle en fin de liste)
  et pourquoi on ne met jamais `true`.

**À décider.** La consigne « les tests restent CONFORMES » et « TRUST_PROXY activé seulement pour les
tests multi-clients » se contredisent légèrement. Proposition : ton `.env` de démonstration garde
`loopback`, mais `.env.example` et la valeur par défaut du code passent à `false`.

---

## 3. Accès à Redis : utilisateur ACL dédié

**État actuel** (vérifié avec `redis-cli ACL LIST`) :

```
user default on nopass sanitize-payload ~* &* +@all
```

Utilisateur `default` **sans mot de passe**, toutes les commandes (`+@all`), toutes les clés (`~*`),
tous les canaux (`&*`). Redis n'écoute que sur `127.0.0.1` et `::1` (`bind`), avec
`protected-mode yes`. `.env` est bien exclu de Git (`.gitignore`).

**Risque.** Faible tant que Redis reste local. Mais si le serveur Node est compromis (ou si une
commande est injectée), il peut faire `FLUSHALL`, `CONFIG SET`, lire la base 0 d'un autre projet ou
arrêter Redis (`SHUTDOWN`).

**Correction proposée.**
- Créer un utilisateur `shield` avec seulement :
  - les **commandes** réellement utilisées (liste établie à la fin, voir l'ordre conseillé) ;
  - les **clés** `~ratelimit:* ~slidingwindow:* ~rules:* ~stats:* ~log:* ~apikey:* ~plan:*` ;
  - le **canal** `&alerts`.
- Ajouter `REDIS_USERNAME` dans `.env` (ioredis accepte l'option `username`).
- Documenter la création (`ACL SETUSER …` puis `ACL SAVE`, ou un fichier `users.acl`) dans le README.

**Pièges repérés.**
- ioredis envoie la commande `INFO` à la connexion (*ready check*) : il faut autoriser `+info` ou
  mettre `enableReadyCheck: false`.
- Les ACL Redis **ne limitent pas les bases** : l'utilisateur peut toujours faire `SELECT 0`. Ce sont
  les **motifs de clés** qui protègent, pas le numéro de base.
- Avec Lua (point 6), il faut `+evalsha +eval +script|load`. Les clés doivent être passées dans
  `KEYS[]` (et non construites dans le script) pour que l'ACL les contrôle.
- `panne_demo.sh` utilise un Redis temporaire sans ACL : il faudra lui passer un utilisateur vide.
- `npm run init-redis` a besoin de `HSET` sur `rules:*` : il est couvert par les mêmes droits.

**Ordre conseillé : faire ce point en dernier**, car la liste des commandes dépend des points 4 à 9.

---

## 4. Limitation par utilisateur (clé API)

**État actuel.** Seule l'IP identifie le client. La fiche demande une limitation « selon l'utilisateur,
l'adresse IP ou la période » : **la dimension « utilisateur » manque.**

**Correction proposée** (conception, à valider) :
- `apikey:<empreinte>` (Hash) : `plan` = `free` | `premium`, `name` = libellé.
- `plan:free` (Hash) : `limit` = 30, `window` = 60 ; `plan:premium` : `limit` = 100, `window` = 60.
- Middleware :
  - header `x-api-key` présent et valide → identité `key:<id>`, limite du plan ;
  - absent → identité `ip:<ip>`, règle de la route (comportement actuel) ;
  - présent mais **inconnu** → **401**.
- Clé de compteur : `ratelimit:key:<id>:<route>`. Le motif `ratelimit:<type>:<id>:<route>` est
  **déjà prévu** par les conventions de nommage (`docs/redis-keys.md`).
- Script de création : `npm run create-key -- premium "Client démo"`.
- Test : `tests/api_keys.py`, sur `/api/data` (déjà limité à 30) :
  - sans clé : 30 × 200 puis 429 ;
  - clé free : 30 × 200 puis 429 ;
  - clé premium : 100 × 200 puis 429 ;
  - clé inconnue : 401 ;
  - les trois compteurs sont distincts dans Redis.

**Décisions à prendre.**
1. **Clé inconnue : 401 ou repli sur l'IP ?** Recommandé : 401. C'est plus clair, et ça évite de
   créer un compteur par clé inventée.
2. **Stocker la clé en clair ?** Recommandé : stocker son **empreinte SHA-256**. Le dashboard affiche
   les identifiants de compteurs et le journal : une clé en clair y serait visible par tout admin, et
   une fuite de Redis exposerait toutes les clés. Coût : une ligne (`crypto.createHash`).
3. **Plan ou règle de route ?** Le plan remplace-t-il la règle de route ? Recommandé : on prend la
   plus stricte des deux (`min(plan, route)`). Ainsi `/api/login` reste à 5, même en premium.

> Consigne : **c'est toi qui codes ce point** (je fournirai fichiers, étapes et indices, puis je relirai).

---

## 5. Période configurable par route

**État actuel.** La limite est par route (`rules:routes`), mais la fenêtre est unique
(`RATE_LIMIT_WINDOW=60`, lue au démarrage dans `rateLimiter.js` et `slidingWindowLimiter.js`).

**Correction proposée** (garder `rules:routes`, comme demandé) : trois champs par route dans le même
Hash, lus en **une seule commande** :

```
HSET rules:routes /api/login:limit 5 /api/login:window 300
HMGET rules:routes /api/login:limit /api/login:window   → ["5", "300"]
```

Alternative plus lisible, mais elle crée une clé par route : `rules:route:/api/login` (Hash `limit`,
`window`). Je recommande la 1re option : elle garde une seule clé pour toutes les règles.

**Impacts à prévoir.**
- `PUT /admin/rules` accepte `window`, validée entre 1 et 86 400 s.
- Le dashboard ajoute un champ « fenêtre ».
- `ensureDefaultRules` (`HSETNX`) et `init_redis.js` sont adaptés.
- Migration : l'ancien format (`/api/login → 5`) est relu comme `limit`, avec une fenêtre de 60 s.
- Test : `tests/window.py` met `/api/data` à 3 requêtes / 5 s, vérifie 3 × 200, 429, puis 200 après
  6 s, et remet la règle d'origine.
- Avantage annexe : un test de réinitialisation **en 6 s** au lieu de 65 s. `reset.py` reste
  inchangé, la consigne étant de garder les tests existants.

---

## 6. Atomicité : scripts Lua

**État actuel.**
- **Fenêtre fixe** : `INCR`, puis `EXPIRE` si le compteur vaut 1, puis `TTL`, soit 3 allers-retours.
  Entre `INCR` et `EXPIRE`, un arrêt du serveur laisse une clé **sans TTL** (client bloqué pour
  toujours). Un filet de sécurité existe (`TTL == -1 → EXPIRE`, `rateLimiter.js:119`).
- **Fenêtre glissante** : `MULTI` (`ZREMRANGEBYSCORE`, `ZADD`, `ZCARD`, `ZRANGE`, `PEXPIRE`), puis un
  `ZREM` **séparé** si la requête est refusée. Entre les deux, d'autres requêtes voient un compteur
  gonflé par la requête qui va être retirée. Effet : la glissante peut **refuser à tort** au voisinage
  de la limite, mais **jamais accepter à tort**.
- `MULTI` ne permet pas de **décider** au milieu de la transaction (« ajoute seulement si
  `ZCARD < limite` ») : d'où le `ZREM` après coup.

**Correction proposée.** Deux petits scripts Lua (~10 lignes chacun), dans `src/lua/` :
- **fenêtre fixe** : `INCR` ; si le résultat vaut 1, `EXPIRE` ; renvoie `{compteur, ttl}` ;
- **fenêtre glissante** : `ZREMRANGEBYSCORE`, puis `ZCARD`. **Seulement si** `ZCARD < limite` :
  `ZADD` et `PEXPIRE`. Renvoie `{autorisé, compteur, plus ancien}`. Plus besoin de `ZREM`.

Chargement avec `redis.defineCommand()` d'ioredis : il utilise `EVALSHA` (le script est envoyé une
fois, puis appelé par son empreinte SHA1) et repasse tout seul à `EVAL` si Redis répond `NOSCRIPT`
(après un redémarrage de Redis par exemple).

**Pourquoi c'est atomique.** Redis exécute un script Lua **en entier, sans exécuter aucune autre
commande pendant ce temps** (mono-thread). Personne ne peut s'intercaler entre `INCR` et `EXPIRE`, ni
entre `ZCARD` et `ZADD`. Le filet de sécurité `TTL == -1` devient inutile.

**Contreparties à expliquer.**
- Un script long bloque tout Redis : les nôtres font O(log N) et sont très courts.
- L'heure (`now`) est passée en `ARGV` par Node : plus simple à tester.
- L'inspecteur du dashboard affichera `EVALSHA <sha> …` et les commandes internes décrites, au lieu
  de chaque commande séparée.

**Impact tests.** Aucun changement attendu : `burst.py` doit toujours donner exactement 30 / 70. On
pourra ajouter une vérification qu'aucune clé `ratelimit:*` n'a un TTL de -1.

---

## 7. Fail-Open / Fail-Closed par route

**État actuel.** Fail-Open partout (`failOpen()` dans `rateLimiter.js`). Pendant une panne de Redis,
**`/api/login` n'est plus protégé contre la force brute**.

**Correction proposée.** Mode par route :
- `/api/login` en **Fail-Closed** : 503 + `Retry-After: 5` + header `X-RateLimit-Status: fail-closed` ;
- les autres routes restent en Fail-Open.

**Point de conception important.** Le mode **ne peut pas être stocké dans Redis**, puisqu'il sert
justement quand Redis est indisponible. Proposition : variable `.env`
`FAIL_CLOSED_ROUTES=/api/login`, lue au démarrage (liste séparée par des virgules). C'est simple,
explicable et toujours disponible.

**Test.** Ajouter le cas dans `panne_demo.sh` (Redis temporaire, déjà sans sudo) :
`POST /api/login` pendant la coupure doit répondre 503, tandis que `GET /api/products` passe en
Fail-Open. `docs/test-panne.md` est mis à jour en conséquence.

---

## 8. Clés qui pourraient grossir sans limite

**État actuel (vérifié).**

| Clé | Borne actuelle | Verdict |
|---|---|---|
| `stats:sec:<seconde>` | **TTL 120 s déjà en place** (ajouté lors de la refonte du dashboard) | ✅ |
| `log:requests` | `LTRIM 0 49` (50 entrées max) ; URL tronquée à 80 caractères | ✅ |
| `ratelimit:*`, `slidingwindow:*` | TTL 60 s ; le Sorted Set est borné à `limite` éléments | ✅ par clé, ⚠️ en nombre (voir ci-dessous) |
| `stats:global` | 3 champs, entiers 64 bits | ✅ |
| `rules:routes` | **aucune borne sur le nombre de routes** (`PUT /admin/rules`) | ⚠️ protégé une fois la clé admin en place |

**Trois sources de croissance trouvées.**
1. **Nombre de clés compteurs.** Chaque premier segment d'URL différent crée une clé :
   `/api/aaa`, `/api/aab`… sont tous comptés, même s'ils répondent 404 (`getRouteKey`). Un client
   peut donc créer des milliers de clés par minute. Le TTL les efface, mais le nombre n'est pas borné.
   - Correction : ne limiter que les routes connues, et regrouper les autres sous `/api/*`.
2. **Avec `TRUST_PROXY` actif**, une IP inventée par requête crée une clé par requête (même effet).
   Le point 2 règle ce cas.
3. **Redis sans plafond mémoire** : `maxmemory 0`, politique `noeviction`. Si la mémoire est pleine,
   toutes les écritures échouent, et donc **tout passe en Fail-Open** : une saturation mémoire
   désactiverait la limitation.
   - Proposition, à documenter (pas à appliquer de force sur ta VM) : `maxmemory 128mb` et
     `maxmemory-policy volatile-ttl`. Redis n'évince alors que des clés à TTL (les compteurs), jamais
     les règles.

**Test proposé.** `tests/memoire.py` : envoie 200 requêtes vers des routes inventées, puis vérifie
(via `/admin/clients`) que le nombre de clés compteurs n'augmente pas, et que toutes les clés de la
base 1 sans TTL sont dans une liste autorisée (`rules:routes`, `stats:global`, `log:requests`,
`apikey:*`, `plan:*`).

---

## 9. Données réalistes : catalogue de ~100 produits

**État actuel.** 5 produits codés en dur dans `apiRoutes.js`. `GET /api/products` renvoie tout ; seul
le filtre `?category=` existe.

**Correction proposée.**
- `scripts/generate_products.js` génère `data/products.json` : 100 produits, 6 catégories, prix et
  stock fictifs. Utiliser un générateur **déterministe** (graine fixe), pour que le fichier soit
  identique à chaque génération ; le fichier est versionné.
- `GET /api/products?page=2&limit=20&category=audio` :
  - `page` : entier ≥ 1 ; `limit` : entier entre 1 et 50 (défaut 20) ;
  - sinon 400 avec un message clair ;
  - la réponse contient `{ page, limit, total, totalPages, items }`.
- `GET /api/products/:id` inchangé.
- Test : `tests/catalogue.py` vérifie la pagination, les bornes, les 400 et la dernière page.
- Le comptage par route ne change pas : `?page=` ne crée pas de nouveau compteur, car la route est
  normalisée.

---

## 10. Simplifications possibles (sans perdre une exigence)

Taille actuelle : ~3 600 lignes (`src` + `public` + `tests`). `public/dashboard.js` (~770 lignes) et
`public/style.css` (~330 lignes) sont les plus longs à expliquer.

| Élément | Exigé par la fiche ? | Proposition | Gain |
|---|---|---|---|
| **Inspecteur** : liste + détail | non (pédagogique) | supprimer la **liste** de gauche : un clic sur une ligne du **journal** remplit déjà le détail | ~40 lignes, une zone de moins |
| **Parcours animé** (Bouton → … → 200/429) | non | le garder en **schéma statique** (sans animation ni `flash()`) | ~50 lignes JS/CSS |
| **Carte Fixe vs glissante** séparée | non (bonus) | l'afficher **dans le panneau Résultat** quand le scénario est Frontière | une zone de moins |
| **Barre latérale** (navigation) | non | garder : simple, utile pour la démonstration | — |
| **Regroupement des toasts** pendant une rafale | non | garder : sans lui, 70 toasts pendant `burst` | — |
| **Lanceur de scénarios** (`child_process`) | non (la fiche demande les scripts, pas les boutons) | garder, mais **derrière la clé admin** et désactivable (`ENABLE_SCENARIOS=false`) | surface d'attaque réduite |
| **Filet `TTL == -1`** dans `rateLimiter.js` | — | **supprimé par le point 6** (Lua) | ~6 lignes |
| **Trace commande par commande** (`trace()`) | non | simplifiée par le point 6 (un seul `EVALSHA` à tracer) | ~15 lignes |
| `/admin/stats`, `/clients`, `/logs`, `/timeline` | partiellement | **un seul `GET /admin/overview`** au lieu de 5 appels toutes les 2 s | moins de code client, 1 aller-retour |
| Algorithme gardé **en mémoire** | bonus | le stocker dans Redis (`config:algorithm`) : un seul endroit, partagé entre serveurs | +5 lignes, mais plus juste (voir § 11-D) |

À garder absolument (consignes) : cartes de stats, clients suivis avec TTL, règles modifiables, reset,
bannière Fail-Open, les 5 scripts de test, `/api/login` limité, réponse 429 + `Retry-After`.

**Recommandation :** les quatre premières lignes du tableau et le `GET /admin/overview`. Le dashboard
perd environ 25 % de code sans perdre aucune information.

---

## 11. Constats supplémentaires

| | Constat | Risque | Correction proposée | Difficulté |
|---|---|---|---|---|
| A | `EventSource` ne peut pas envoyer `x-admin-key` (voir § 1) | bloque le point 1 si non anticipé | option a, b ou c | — |
| B | **Force brute distribuée** : `/api/login` n'est limité que **par IP**. 100 IP différentes = 500 essais / min sur le même compte | élevé pour le login | 2e compteur **par nom d'utilisateur** : `ratelimit:user:<username>:/api/login`. Couvre aussi « selon l'utilisateur » de la fiche | Moyenne |
| C | Lancer un scénario (`/admin/run`) **remet à zéro les compteurs de tout le monde** et `frontiere.py` **change l'algorithme global** pendant ~62 s | démo faussée si du trafic réel arrive | `ENABLE_SCENARIOS` (désactivable) + avertissement dans l'interface | Facile |
| D | Algorithme stocké **en mémoire** du processus : remis à la valeur du `.env` au redémarrage, différent d'un serveur à l'autre | incohérence (plusieurs serveurs) | `config:algorithm` dans Redis (voir § 10) | Facile |
| E | **Chart.js chargé depuis un CDN** sans attribut `integrity` (SRI) | si le CDN est compromis, du JS étranger s'exécute dans le dashboard admin | ajouter `integrity="sha384-…" crossorigin="anonymous"` ou copier le fichier dans `public/vendor/` (fonctionne aussi sans Internet) | Facile |
| F | `docs/soutenance.md` est cité dans le README mais **n'existe pas** | incohérence de documentation | créer le fichier ou retirer la ligne | Facile |
| G | Messages d'erreur internes renvoyés au client : `details: err.message` (admin, 503), extrait de `stderr` du script (`/admin/run`) | fuite d'information mineure | message générique au client, détail seulement dans la console | Facile |
| H | Persistance : RDB seulement (`save 3600 1 300 100 60 10000`), `appendonly no` | après un crash, perte jusqu'à 60 s des compteurs (acceptable) et **des règles modifiées** (les défauts sont recréés par `HSETNX`) | documenter dans `limites.md` ; AOF (`appendfsync everysec`) si les règles doivent survivre | Facile (documentation) |
| I | IPv6 : un compteur **par adresse /128**. Un attaquant IPv6 dispose de 2⁶⁴ adresses dans son /64 | contournement en IPv6 | documenter dans `limites.md` (en production, limiter par préfixe /64) | Documentation |
| J | Données personnelles : le journal stocke des IP (50 entrées, sans durée de conservation) | RGPD (minime) | documenter ; ou TTL sur `log:requests` (ex. 24 h) | Facile |
| K | `rules:routes` accepte des routes **qui n'existent pas** (`/api/xyz`) | encombrement | combiné avec § 8-1 : ne régler que les routes connues | Facile |
| L | Chaque requête fait encore ~5 allers-retours Redis : `HGET` règle + compteur + `MULTI` stats + journal (+ `PUBLISH`) | performance (pas un bug) | le point 6 regroupe le compteur ; on peut lire la règle dans le même script Lua (la clé `rules:routes` passée en `KEYS[2]`) | Moyenne |

---

## Ordre de réalisation proposé

Les points dépendent les uns des autres. L'ordre ci-dessous évite de refaire le travail :

1. **Point 2** — `TRUST_PROXY` (facile, isolé ; prépare les tests).
2. **Point 1** — clé admin (**toi**) : tous les tests et le dashboard en dépendent.
3. **Point 9** — catalogue (facile, isolé).
4. **Point 5** — fenêtre par route (change le format des règles, dont les points 4 et 6 dépendent).
5. **Point 6** — scripts Lua (fenêtre fixe et glissante, avec la fenêtre par route).
6. **Point 7** — Fail-Closed (`.env`) + test de panne.
7. **Point 4** — clé API et plans (**toi**), sur la base Lua déjà en place ; + § 11-B si tu le souhaites.
8. **Point 8** — vérification des clés, routes inconnues, test `memoire.py`.
9. **Point 10** — simplification du dashboard.
10. **Point 3** — utilisateur ACL, quand la liste des commandes est définitive.
11. Documentation finale : `limites.md`, `utilisation-ia.md`, README, `redis-keys.md`, rapport.

## Questions à trancher avant de commencer

1. **Flux d'alertes et clé admin** : option a (clé dans l'URL), b (`fetch` manuel) ou c (flux public
   sans IP) ? *Recommandé : a.*
2. **`TRUST_PROXY`** : défaut `false` dans le code et `.env.example`, ton `.env` de démonstration à
   `loopback` ? *Recommandé : oui.*
3. **Clé API inconnue** : 401 ou repli sur l'IP ? Clé stockée en empreinte SHA-256 ? Plan ou règle :
   le plus strict ? *Recommandé : 401, oui, oui.*
4. **Format des règles** : champs `/api/login:limit` / `/api/login:window` dans `rules:routes` ?
   *Recommandé : oui.*
5. **Constats supplémentaires** : lesquels intégrer ? *Recommandé : B (limitation par utilisateur sur
   le login), E (Chart.js local), F, G ; les autres seulement documentés dans `limites.md`.*
6. **Simplifications** (§ 10) : d'accord avec la recommandation ?
