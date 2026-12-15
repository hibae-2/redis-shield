# Chapitre 6 — Le dashboard de A à Z

Fichiers : `public/index.html` (355 l.), `public/style.css` (364 l.), `public/dashboard.js` (1024 l.).
Servis par `express.static` (`server.js:76`) : `http://<IP VM>:3000/` → `index.html`.

---

## 6.1 Technologies et rôle de chacune

| Techno | Rôle | Où |
|---|---|---|
| **HTML** | structure : barre latérale, en-tête, panneaux (`<section class="panel">`), tableaux vides remplis par JS, sprite d'icônes SVG | `index.html` |
| **CSS** | mise en forme : variables (`--ok`, `--ko`…), grille `.two-cols`, badges, barres de quota, animations (`.lit`, `pulse`), responsive (menu ☰) | `style.css` |
| **JavaScript « vanilla »** (sans framework) | appels HTTP (`fetch`), polling, construction du DOM, SSE | `dashboard.js` |
| **Chart.js 4.4.1** (CDN jsDelivr) | graphique en barres empilées acceptées/bloquées | `index.html:9`, `dashboard.js:704-763` |
| **EventSource** (API navigateur) | réception des alertes SSE | `dashboard.js:804` |

**Sécurité [IMPLÉMENTÉ]** : tout le texte est inséré avec `textContent` / `createTextNode` (fonction
`el`, l. 30-41), **jamais `innerHTML`** → une « IP » ou une URL malveillante ne peut pas injecter du
code (XSS). Commentaire `dashboard.js:13-15`.

---

## 6.2 Comment le navigateur communique avec Express

- Le navigateur ne parle **jamais** à Redis. Il appelle les routes `/admin/*` (JSON) et, pour la carte
  « Depuis mon navigateur », `/api/products`.
- **`fetch()`** envoie une requête HTTP et renvoie une promesse de `Response`. Le projet l'enveloppe
  dans `api(path, options)` (l. 85-93) :
  ```js
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
  // en cas d'erreur réseau : { ok:false, status:0, data:{ error:'Serveur injoignable' } }
  ```
  `res.ok` vaut vrai pour 200-299. Les chemins sont **relatifs** (`/admin/stats`) → même origine que
  la page, pas de problème CORS.
- **Polling** : `schedulePoll` (l. 963-971) rappelle `refresh()` toutes les **2 s** (1 s pendant un
  scénario).
- **`refresh()`** (l. 942-960) :
  1. `GET /admin/health` → `renderHealth` ; si Redis/serveur KO, on s'arrête là ;
  2. puis **en parallèle** (`Promise.all`) : `/admin/stats`, `/admin/clients`, `/admin/rules`,
     `/admin/logs?source=…`, `loadTimeline()`, `loadHistory()`.
- **Temps réel** : `EventSource('/admin/events')` (l. 804).

---

## 6.3 Parcours section par section

### a) Pastille Redis + latence (en-tête)
`refresh` → `GET /admin/health` → `adminRoutes.js:35` → `redis.ping()` → `PONG` →
`latencyMs = Date.now() − start` (mesuré **côté serveur**) → JSON → `renderHealth` (l. 122) →
`Redis : PONG · 1 ms`, pastille verte. Si 503 : pastille rouge + bannière « FAIL-OPEN … » (l. 140-147) ;
si `status 0` : « Serveur injoignable » (l. 133-139).
`renderHealth` mémorise aussi `utcOffsetMinutes` (heure du serveur), `yourIp`, `trustProxy`, `realUrl`.

### b) Choix Fixe / Glissante
Clic `button[data-algo]` (l. 1000-1002) → `changeAlgorithm` (l. 179) → `PUT /admin/algorithm
{algorithm:'sliding'}` → `adminRoutes.js:79` → `rules.setAlgorithm` (**variable en mémoire, pas
Redis**) → 200 → bouton actif + toast + nœud Redis affiche `ZREMRANGEBYSCORE · ZADD · ZCARD`.

### c) Filtre Trafic Réel / Tests / Tout
Clic `button[data-source]` (l. 1004-1006) → `setTrafficSource` (l. 229) → variable `trafficSource`
→ `refresh()`. Effet :
- **cartes** : `/admin/stats` renvoie toujours `{real, test, all}` ; `renderStats` choisit
  `allStats[trafficSource]` (l. 247) → le filtrage est **côté navigateur** ;
- **graphique** : `/admin/timeline?source=` → filtrage **côté serveur** (`getTimeline`, l. 104-116) ;
- **journal** : `/admin/logs?source=` → `getJournal` lit `log:real`, `log:test` ou fusionne les deux.
Valeur par défaut : **Tout** (`dashboard.js:217`). Un scénario bascule automatiquement sur **Tests**
(l. 426-429).
Classement : `sourceOf(req)` (`metricsService.js:43-45`) : header `X-Traffic-Source: test` → test.

### d) Cartes statistiques (Total, Acceptées, Bloquées, Taux)
`GET /admin/stats` → `getStats` → pipeline `HGETALL stats:real` + `HGETALL stats:test` → `summarize`
calcule `blockedRate = round(blocked/total × 1000)/10` ; `all` = somme, `since` = la plus ancienne →
`renderStats` (l. 246-268) → `fmtNumber` (« 1 234 »), taux avec virgule. Si filtre Réel et total 0 →
message `#real-empty` avec l'URL `http://<IP VM>:3000/api/products`.
Bouton « Réinitialiser les statistiques » → `resetStats` (l. 271) → `confirm()` →
`POST /admin/reset?scope=real|test|stats` → `resetSource` : `DEL stats:<s> log:<s>`, `HDEL` des champs
dans `stats:sec:*`, `HSET since`.

### e) Scénarios de test (boutons « Lancer »)
Au chargement : `loadScenarios` → `GET /admin/scenarios` → `listScenarios` (liste blanche + dernier
résultat lu par `XREVRANGE tests:runs`) → `renderScenarios` (l. 307) → cartes avec badge
`CONFORME · 15:04:23`.
Clic « Lancer » → `runScenario(id)` (l. 419) :
1. désactive les boutons, filtre → Tests, polling 1 s ;
2. `POST /admin/run/burst` → `adminRoutes.js:162` → `isKnown` → `runScenario` (`scenarioService.js:149`)
   → `execFile(.venv/bin/python, tests/burst.py)` avec `BASE_URL=http://127.0.0.1:<port>`, `SHIELD_JSON=1` ;
3. le script envoie ses 100 requêtes **au même serveur** (`/api/products`, header test) → limiteur →
   Redis ;
4. le script imprime `@@SHIELD_JSON@@ {...}` → le serveur le parse, ajoute `verdict`, `XADD tests:runs`
   → réponse JSON ;
5. `renderResult`, `renderCompare` (si frontière), `loadHistory`, toast de synthèse.
Codes d'erreur possibles : 404 (inconnu), 409 (déjà en cours), 412 (test ignoré, TRUST_PROXY), 500, 504.

### f) Résultat du test : affichage des 200 et 429
`renderResult(r)` (l. 468-531) :
- verdict CONFORME / NON CONFORME ;
- méta : requêtes, 200, 429, autres (ex. `5 × 401`), temps moyen, durée ;
- **barre de synthèse** : largeur `flex: n` proportionnelle (vert 200, rouge hachuré 429, orange autre,
  gris erreur) ;
- **grille** : un carré par requête (`statusClass`), groupé par IP (multi-clients) ou par étiquette
  (frontière) ; info-bulle `#12 — 429 — 3.1 ms — 10.0.0.1` ;
- liste des vérifications ✔/✘ venant de `CHECKS` du script Python.

### g) Carte « Depuis mon navigateur »
`sendFromBrowser(n)` (l. 365-416) : n × `fetch('/api/products', {cache:'no-store'})` **l'un après
l'autre**, **sans** header `X-Traffic-Source` → comptées en **réel**, avec la **vraie IP** du navigateur.
Lit `X-RateLimit-Limit/Remaining/Reset` de la dernière réponse ; affiche le même `renderResult` sans
verdict.

### h) Redis Inspector
Données : la **trace** stockée dans chaque entrée du journal (`res.locals.shield.trace`, rempli par
`trace()` dans les limiteurs). `renderInspector` (l. 595-635) : liste des 12 dernières requêtes, puis
pour l'entrée choisie chaque commande `NOM args → résultat`, colorée par famille (`commandKind`,
l. 541-547 : Z = Sorted Set, H = Hash, L = List, PUBLISH, autre = String). Une ligne finale rappelle le
`LPUSH log:<source> … LTRIM 0 49` (exécuté **après** la trace, donc pas dedans). Clic sur une ligne du
journal → `selectEntry` (l. 587).
Exemple affiché pour une 31e requête : `HGET rules:routes /api/products → 30`, `INCR … → 31`,
`TTL … → 44`, `HINCRBY stats:real total 1 → 348`, … , `PUBLISH alerts <alerte JSON> → 1`.

### i) Clients suivis
`GET /admin/clients` → `listClients` → `SCAN ratelimit:ip:*` et `SCAN slidingwindow:ip:*` → pipeline
`GET`+`TTL` / `ZCOUNT`+`PTTL` → `HGETALL rules:routes` → tri par count → `renderClients` (l. 642) :
IP, route, algo, barre `count/limit` (classe `high` ≥ 80 %, `full` si bloqué), TTL, état OK/BLOQUÉ.
Le TTL est décompté **localement** toutes les 250 ms (l. 674-679) entre deux pollings.

### j) Graphique (Chart.js)
`initChart` (l. 704) crée un graphique `bar` **empilé** (60 barres, 2 jeux : Acceptées vert, Bloquées
rouge hachuré `hatchPattern` pour les daltoniens). `loadTimeline` (l. 765) →
`GET /admin/timeline?range=60|300|900&source=` → `getTimeline` : pipeline de 60/300/900 `HMGET
stats:sec:<t>` → 60 barres de 1/5/15 s → `renderTimeline` (l. 743) remplace `chart.data` et appelle
`chart.update('none')` (sans animation). Si total 0 → message `#chart-empty`. Boutons 1/5/15 min
(l. 1008-1014).

### k) Fixe vs glissante
`renderCompare(result)` (l. 840) utilise `result.extra` du scénario Frontière (`frontiere.py:110`) :
barres « acceptées / envoyées » pour chaque algorithme et un repère « limite 30 ».

### l) Historique des tests
`loadHistory` (l. 773) → `GET /admin/history` → `XREVRANGE tests:runs + - COUNT 50` → `parseRun`
(date tirée de l'ID) → tableau Date / Scénario / Requêtes / 200 / 429 / Autres / Durée / Verdict.

### m) Journal
`GET /admin/logs?source=` → `getJournal` → `LRANGE log:<source> 0 49` (`JSON.parse` de chaque élément)
→ `renderJournal` (l. 549) : Heure, Source, Requête, IP, Code, Compteur, Algo, Durée. Les lignes
nouvelles (id jamais vus, `seenIds`) sont animées et font clignoter le schéma « Parcours ».

### n) Règles par route
`GET /admin/rules` → `HGETALL rules:routes` → `renderRules` (l. 881) : un champ par route, sans
écraser une saisie en cours. Bouton « HSET » / Entrée → `saveRule` (l. 907) : validation locale
(1-10000) puis `PUT /admin/rules` → validation **serveur** (`ROUTE_REGEX`, `parseLimit`) →
`HSET rules:routes` → effet **immédiat** sur la requête suivante.

### o) Bouton Reset des compteurs
`resetCounters` (l. 926) → `confirm()` → `POST /admin/reset?scope=counters` → `deleteByPattern
('ratelimit:ip:*')` + `deleteByPattern('slidingwindow:ip:*')` (SCAN + DEL par 100) →
`{countersDeleted: 3}` → toast. Les stats, le journal, les règles et l'historique sont conservés.

### p) Alertes temps réel (SSE)
1. Une requête reçoit 429 → `writeEntry` (`journalService.js:105-118`) → `PUBLISH alerts <json>`.
2. La connexion `subscriber` (`SUBSCRIBE alerts`) reçoit le message → `broadcast('alert', msg)`
   (`alertsService.js:52-55, 66-70`).
3. Chaque navigateur connecté à `GET /admin/events` (réponse HTTP **restée ouverte**,
   `Content-Type: text/event-stream`) reçoit `event: alert\ndata: {...}\n\n`.
4. `EventSource` déclenche `addEventListener('alert')` (l. 805) → toast `429 — 10.0.0.1 sur
   /api/products (15:04:23) · test`. Les rafales sont **regroupées** par IP+route (`× 70`, Map
   `alertToasts`), 4 toasts max.
5. Reconnexion automatique après 3 s (`retry: 3000`, `alertsService.js:82`) ; ping `: ping` toutes
   les 20 s pour garder la connexion.

### q) Heures affichées
`formatHeure(ts, avecDate)` (l. 73-78) : instant ISO UTC + `serverOffsetMinutes` (lu dans
`/admin/health`) formaté avec `timeZone:'UTC'` → l'heure du **serveur**, indépendante du fuseau du
navigateur.

---

## 6.4 Comment les statistiques sont calculées (récapitulatif)

| Chiffre | Calcul | Où |
|---|---|---|
| total / allowed / blocked | `HINCRBY` à chaque requête limitée | `metricsService.js:61-62` |
| taux de blocage | `round(blocked / total × 1000) / 10` | `metricsService.js:130` |
| « Tout » | somme real + test | `metricsService.js:152-157` |
| « depuis » | `HSETNX since` à la 1re requête de la session | `metricsService.js:69` |
| barres du graphique | somme des secondes de chaque tranche | `metricsService.js:109-120` |

Les requêtes servies en **Fail-Open** ne sont **pas** comptées (Redis indisponible).

---

## 6.5 Incohérences trouvées dans le dashboard (commentaires périmés, sans effet sur le fonctionnement)

- `dashboard.js:8` et `:534` parlent encore de `log:requests` (aujourd'hui `log:real` / `log:test`).
- `dashboard.js:748` dit « heure locale du navigateur » alors que `formatHeure` affiche l'heure du serveur.
- `index.html:90` : « par défaut : trafic réel » alors que le défaut est **Tout**.
- `index.html:170` : texte initial `HGETALL stats:real` (remplacé au chargement par `applySourceLabels`).
- Le dashboard dépend d'Internet pour Chart.js (CDN) ; sans réseau, message `#chart-fallback`.
