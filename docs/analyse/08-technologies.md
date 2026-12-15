# Chapitre 8 — Technologies et bibliothèques réellement présentes

Vérifié dans `package.json`, `node_modules/*/package.json`, `tests/requirements.txt`, `.venv`,
`public/index.html` et les `require` / `import` du code. **Aucune autre bibliothèque n'est utilisée.**

## 8.1 Dépendances directes

| Techno (version installée) | Rôle | Où | Ce qu'elle apporte | Alternative et pourquoi pas |
|---|---|---|---|---|
| **Node.js** v22.22.1 | exécuter le serveur JS ; boucle d'événements non bloquante | tout `src/`, `scripts/` | beaucoup de requêtes simultanées sans threads ; même langage que le dashboard | Python/Flask, Java/Spring : plus lourds pour un prototype ; le cours/projet vise une API web légère |
| **Express** 5.3.0 | serveur HTTP, routage, middlewares | `server.js`, `apiRoutes.js`, `adminRoutes.js` | modèle middleware `(req,res,next)` idéal pour placer le limiteur devant l'API ; Express 5 transmet les erreurs des fonctions `async` | Fastify (plus rapide, moins connu) ; module `http` brut (tout à coder) ; `express-rate-limit` (**non utilisé** : le but est de coder la logique Redis soi-même) |
| **ioredis** 6.1.1 | client Redis | `redisClient.js` et tous les services | promesses (`await`), `multi()`, `pipeline()`, `duplicate()`, reconnexion auto, `commandTimeout`, `enableOfflineQueue` | `node-redis` (officiel) : équivalent ; ioredis choisi pour ses options de résilience simples à régler |
| **dotenv** 18.0.10 | charger `.env` → `process.env` | `server.js:8`, `init_redis.js:8`, `demo_reset.js:20` | secrets et réglages hors du code | variables exportées à la main (`export …`) : moins pratique |
| **Redis** 8.0.5 (serveur local, apt, **sans Docker**) | stockage en mémoire | base 1 | INCR atomique, TTL, Hash, Sorted Set, List, Stream, Pub/Sub, en < 1 ms | Map JS (perdue au redémarrage, non partagée), MongoDB (disque, pas de TTL fin ni d'INCR aussi rapide), Memcached (pas de Sorted Set/Pub/Sub/Stream) |
| **Chart.js** 4.4.1 (CDN jsDelivr) | graphique en barres | `index.html:9`, `dashboard.js:704-763` | graphique interactif (légende, info-bulle) en quelques lignes | SVG/canvas fait main (long) ; D3 (plus complexe) ; **inconvénient** : dépend d'Internet |
| **Python** 3.14.4 | scripts de test | `tests/*.py` | rapide à écrire, threads simples | Postman/Newman (prévu A3), `curl` en bash |
| **requests** 2.34.2 | requêtes HTTP en Python | `tests/common.py`, tests | API simple (`requests.get`, `json=`, `timeout=`) | `urllib.request` (standard mais verbeux), `httpx` (async, inutile ici) |

Dépendances **indirectes** installées par `requests` (non importées par le projet) : `urllib3`,
`certifi`, `idna`, `charset-normalizer`.

## 8.2 Modules intégrés utilisés (pas de npm)

| Module Node | Où | Usage |
|---|---|---|
| `path` | `server.js:10`, `scenarioService.js:18` | chemins absolus (`path.join(__dirname, …)`) |
| `net` | `rateLimiter.js:16` | `net.isIP()` pour valider une IP |
| `os` | `adminRoutes.js:20` | `os.networkInterfaces()` → IP de la VM |
| `fs` | `scenarioService.js:17` | `fs.existsSync(.venv/bin/python)` |
| `child_process` | `scenarioService.js:19` | `execFile` pour lancer les scripts Python |

| Module Python standard | Usage |
|---|---|
| `concurrent.futures.ThreadPoolExecutor` | requêtes parallèles (`burst.py`, `multi_clients.py`) |
| `subprocess` | lancer des serveurs temporaires (`proxy.py`), `npm run demo:reset`, `redis-cli DBSIZE` (`demo_reset.py`) |
| `argparse` | options `--workers`, `--delay` de `burst.py` |
| `time`, `datetime`, `json`, `os`, `sys` | mesures, dates ISO, JSON, environnement, codes de sortie |

## 8.3 API du navigateur (pas de bibliothèque)

`fetch`, `EventSource` (SSE), `IntersectionObserver` (lien actif de la barre latérale),
`Intl` / `toLocaleString('fr-FR', { timeZone: 'UTC' })`, `performance.now()`, `canvas` (motif hachuré),
`confirm()`.

## 8.4 Outils d'environnement

- VM **Ubuntu 26.04** sous **VMware Workstation** (réseau NAT VMnet8, IP 192.168.146.132), accès
  par **VS Code Remote-SSH** (et tunnel de port `localhost:3200`).
- `node --watch` (`npm run dev`) : redémarre le serveur quand un fichier change.
- **Git** pour l'historique ; `redis-cli -n 1` pour vérifier les données.
- **Pas de Docker, pas de WSL** (contrainte du projet).

## 8.5 Ce qui n'est PAS utilisé (à ne pas citer)

`express-rate-limit`, `rate-limiter-flexible`, `node-redis`, `jsonwebtoken`, `bcrypt`, `helmet`,
`cors`, `nodemon`, `pytest`, React/Vue, Bootstrap, Docker, Postman (prévu), scripts Lua (prévus).
