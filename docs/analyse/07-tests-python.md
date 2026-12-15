# Chapitre 7 — Les tests Python (et le script bash de panne)

Dossier `tests/`. Bibliothèque externe **unique** : `requests` (`requirements.txt` : `requests>=2.31`,
installée dans `.venv` : requests 2.34.2). Le reste vient de la bibliothèque standard Python :
`json`, `os`, `sys`, `time`, `argparse`, `concurrent.futures.ThreadPoolExecutor`, `subprocess`,
`datetime`.

---

## 7.1 [THÉORIE] Comment `requests` fonctionne ici

`requests.request(method, url, headers=…, json=…, timeout=5)` envoie une vraie requête HTTP et
renvoie un objet `Response` : `r.status_code` (200, 429…), `r.headers` (dictionnaire insensible à la
casse), `r.json()`. Le paramètre `json=` sérialise le dictionnaire et ajoute
`Content-Type: application/json`. `timeout=5` évite d'attendre indéfiniment. En cas de problème
réseau, une exception `requests.exceptions.RequestException` est levée.

---

## 7.2 Le module commun `tests/common.py`

| Élément | Lignes | Rôle |
|---|---|---|
| `env(name)` | 16-34 | lit une variable d'environnement, sinon dans `.env` (mini-dotenv, sans dépendance) |
| `JSON_MODE` | 42 | vrai si `SHIELD_JSON=1` (script lancé par le dashboard) |
| `RESULTS`, `CHECKS`, `EXTRA` | 43-45 | listes remplies pendant le test, renvoyées au dashboard |
| `BASE_URL` | 48 | `http://localhost:3000` par défaut, ou variable `BASE_URL` |
| `check_server()` | 99-111 | `GET /admin/health` ; serveur injoignable → **exit 2** |
| `skip(reason)` | 114-122 | test impossible → **exit 3** (+ JSON `skipped`) |
| `require_trust_proxy(health)` | 125-133 | skip si le serveur ignore X-Forwarded-For |
| `get_limit(route)` | 136-142 | lit la vraie limite via `GET /admin/rules` (pas codée en dur) |
| `reset_counters()` | 145-155 | `POST /admin/reset?scope=counters` → départ propre |
| `send(...)` | 161-172 | envoie et mémorise `{status, ms, ip, failOpen, tag}` dans `RESULTS` |
| `TEST_HEADERS` | 177 | `{"X-Traffic-Source": "test"}` |
| `_send(...)` | 180-198 | `requests.request(...)` avec `headers={**TEST_HEADERS, **headers}` ; mesure `time.perf_counter()` ; lit `X-RateLimit-Remaining`, `X-RateLimit-Reset`, `Retry-After`, `X-RateLimit-Status` |
| `check(label, cond)` | 88-93 | affiche ✔/✘ et ajoute à `CHECKS` |
| `json_summary(conform)` | 204-222 | `{conform, total, ok, blocked, counts, avgMs, requests, checks, extra}` |
| `verdict(conform)` | 225-233 | imprime `@@SHIELD_JSON@@ {...}` en mode JSON, puis **exit 0** (conforme) ou **1** |

Codes de sortie : **0** conforme · **1** non conforme · **2** serveur injoignable · **3** ignoré.

---

## 7.3 Chaque script

| Script | Route | Ce qu'il fait | Ce qu'il vérifie |
|---|---|---|---|
| `normal.py` | /api/products | 20 requêtes séquentielles | 20 × 200 ; `Remaining` = 29, 28, …, 10 |
| `burst.py` | /api/products | **100 requêtes en parallèle** (10 threads) ; option `--delay` (séquentiel lent, test de panne) | `limit` × 200, `100 − limit` × 429, 0 erreur, `Retry-After` présent ; en mode panne : 0 erreur et Fail-Open déclenché |
| `reset.py` | /api/products | 35 requêtes, attente **61 s**, 1 requête | 30 × 200 + 5 × 429 ; toujours 429 juste après ; puis 200 avec `Remaining = 29` (TTL a supprimé la clé) |
| `multi_clients.py` | /api/products | 3 IP simulées en parallèle : 10.0.0.1 × 40, .2 × 10, .3 × 10 | 30+10 pour .1, 10 × 200 pour les autres ; 3 compteurs distincts dans `/admin/clients` |
| `bruteforce.py` | /api/login | 8 mots de passe faux puis le bon (`DEMO_PASSWORD` lu dans .env) | 5 × 401, 6e → 429, même le bon mot de passe → 429 |
| `frontiere.py` | /api/data | 1 requête, attente ≈ 57 s, L−1 requêtes, attente expiration, L requêtes ; IP 10.0.9.1 en **fixe**, 10.0.9.2 en **glissante** (bascule `PUT /admin/algorithm` avant chaque paquet, rétablie dans `finally`) | fixe > L acceptées sur ~4 s ; glissante ≤ L |
| `proxy.py` | /api/products | lance **3 serveurs temporaires** (ports 3101, 3102, 3103) avec `TRUST_PROXY` = false / loopback / true ; 31 requêtes avec 31 fausses IP | false : 31e = 429, un seul compteur 127.0.0.1 ; loopback : 31 × 200 ; true : refus de démarrer |
| `donnees_dashboard.py` | /api/products | reset **scope=test**, 7 requêtes | `stats.test` = 7, `stats.real` inchangé, `log:test` = 7, `since` stable, graphique 60 barres somme 7 (1/5/15 min), `range=42` → 400, historique trié |
| `demo_reset.py` | — | salit la base, lance `npm run -s demo:reset`, puis `REDIS_DB=0` | règles par défaut, tout vide ; avec base 0 : code 2 et `DBSIZE` base 0 inchangé |
| `panne_demo.sh` (bash) | — | Redis **temporaire** port 6390 sans persistance, serveur port 3100, `burst.py --delay 0.1`, `SHUTDOWN NOSAVE` à t=3 s, relance à t=6 s | Fail-Open sans erreur pendant la panne |

---

## 7.4 Comment les 100 requêtes du burst sont envoyées (`burst.py:47-48`)

```python
with ThreadPoolExecutor(max_workers=args.workers) as executor:
    results = list(executor.map(lambda _: send("GET", ROUTE), range(N)))
```
- `ThreadPoolExecutor(10)` : 10 threads ; `executor.map` lance `send` 100 fois, **10 à la fois**, et
  renvoie les résultats dans l'ordre d'envoi.
- Côté serveur, ces requêtes simultanées font des `INCR` concurrents ; comme `INCR` est atomique,
  le résultat est **toujours** exactement 30 × 200 et 70 × 429. C'est la preuve de l'atomicité.
- `list.append` (dans `send`) est sûr entre threads en CPython (commentaire `common.py:166`).

---

## 7.5 Comment les IP multiples sont simulées

- En ajoutant le header `X-Forwarded-For: 10.0.0.1` (`multi_clients.py:33`, `frontiere.py:46`).
- Le serveur n'en tient compte **que si** `TRUST_PROXY=loopback` et que la connexion vient de
  127.0.0.1 (`server.js:59-67`). C'est pourquoi le dashboard lance les scripts avec
  `BASE_URL=http://127.0.0.1:<port>` (`adminRoutes.js:170`).
- Sinon (`TRUST_PROXY=false`, défaut) : le script s'arrête proprement avec **exit 3** (« TEST
  IGNORÉ ») et le dashboard reçoit **412**.
- `getClientIp` valide la valeur avec `net.isIP` : une fausse IP mal formée est ignorée.

---

## 7.6 Comment les résultats arrivent dans le dashboard

1. `POST /admin/run/:scenario` → `execFile(python, script, { env: {BASE_URL, SHIELD_JSON:'1', …} })`
   (`scenarioService.js:160-168`) : **pas de shell**, nom vérifié dans une liste blanche.
2. Le script fait son test normalement (texte coloré) **et** imprime une dernière ligne
   `@@SHIELD_JSON@@ {"conform":true,"total":100,"ok":30,"blocked":70,…}` (`common.py:228`).
3. Le serveur cherche cette ligne dans `stdout` (`scenarioService.js:181`), la parse, ajoute
   `scenario`, `title`, `finishedAt`, `durationMs`, `verdict`, l'enregistre (`XADD tests:runs`) et
   la renvoie au navigateur.
4. Les requêtes du script, elles, passent par le **vrai** limiteur → elles apparaissent aussi en
   direct dans le journal `log:test`, le graphique, les clients, les alertes.

Un script lancé **à la main** (`python3 tests/burst.py`) n'enregistre rien dans `tests:runs`
(pas de `SHIELD_JSON`), mais ses requêtes sont visibles dans le dashboard (filtre Tests).

---

## 7.7 Comment on vérifie que la limite est respectée

- On lit la limite réelle (`get_limit`) au lieu de supposer 30.
- On remet les compteurs à zéro avant (`reset_counters`) → résultat déterministe.
- On compte les codes HTTP (`status_code`) et on compare à l'attendu exact (`ok == limit`,
  `blocked == N − limit`).
- On vérifie les headers (`X-RateLimit-Remaining` décroissant, `Retry-After` présent).
- On vérifie l'état dans Redis via l'API admin (`/admin/clients`, `/admin/stats`, `/admin/logs`).

---

## 7.8 Tests Python vs requêtes du navigateur

| | Scripts Python | Bouton « Depuis mon navigateur » / URL dans un onglet |
|---|---|---|
| Lancement | terminal ou bouton « Lancer » (le **serveur** lance Python) | `fetch` dans la page, ou barre d'adresse |
| IP vue par le serveur | 127.0.0.1 (ou IP simulée via X-Forwarded-For) | IP réelle du PC (ex. 192.168.146.1), ou 127.0.0.1 via le tunnel VS Code |
| Classement | **test** (`X-Traffic-Source: test`) | **réel** (pas de header) |
| Parallélisme | possible (threads) | séquentiel (`await` dans une boucle) |
| Vérification | automatique (✔/✘, verdict, code de sortie) | visuelle, pas de verdict |
| Historique | `XADD tests:runs` (si lancé par le dashboard) | non |

---

## 7.9 Problème trouvé : `tests/demo_reset.py` est obsolète

Depuis la séparation réel / test (commit `3acb1d9`), `GET /admin/stats` renvoie
`{real, test, all}` et non plus `{total, since, …}`. Or `demo_reset.py` lit encore
`get('/admin/stats')['total']` (l. 51) et `stats["total"]`, `stats["since"]` (l. 63) → **KeyError**,
le test plantera. De plus `get("/admin/logs")` (l. 65) ne lit que `log:real` (source par défaut).
**À corriger** (lire `['all']['total']`, `['all']['since']`, et `/admin/logs?source=all`) — non
modifié ici (analyse en lecture seule). Ce test efface aussi les statistiques réelles : ne pas le
lancer sans le vouloir.
