# Redis Shield — Sécurisation d'API et limitation des requêtes

Projet P03 — Module « Bases de données NoSQL »

Middleware de **rate limiting** basé sur Redis, placé devant une API REST Express :
limite configurable par route (30 requêtes / minute par défaut), réponse **HTTP 429**
avec `Retry-After`, réinitialisation automatique des compteurs par **TTL**.

```
Client Web  →  Middleware de sécurité (Express)  →  Redis (compteurs, TTL, règles)
                         │
                         └→  API REST protégée (/api/products, /api/data, /api/login)
```

> 🚧 README en cours de rédaction : les sections Tests, Dashboard et Test de panne
> seront complétées aux étapes suivantes.

---

## 1. Prérequis (Windows + WSL2 Ubuntu, sans Docker)

| Outil | Version testée | Vérification |
|---|---|---|
| Redis (installé avec apt) | 8.0.5 | `redis-cli ping` → `PONG` |
| Node.js / npm | 22 / 9 | `node -v` |
| Python | 3.14 | `python3 --version` |
| Git | 2.x | `git --version` |

Installation et démarrage de Redis dans Ubuntu (WSL) :

```bash
sudo apt update && sudo apt install -y redis-server
sudo service redis-server start
redis-cli ping            # PONG
```

## 2. Installation

```bash
git clone <url-du-depot> redis-shield
cd redis-shield
npm install
cp .env.example .env      # puis adapter les valeurs si besoin
```

## 3. Configuration (`.env`)

| Variable | Défaut | Rôle |
|---|---|---|
| `PORT` | `3000` | Port du serveur Express |
| `REDIS_HOST` | `127.0.0.1` | Adresse de Redis |
| `REDIS_PORT` | `6379` | Port de Redis |
| `REDIS_PASSWORD` | *(vide)* | Mot de passe Redis (`requirepass`), vide si aucun |
| `REDIS_DB` | `1` | **Numéro de base Redis utilisé par le projet** (voir ci-dessous) |
| `RATE_LIMIT_DEFAULT` | `30` | Limite appliquée à une route sans règle dans `rules:routes` |
| `RATE_LIMIT_WINDOW` | `60` | Durée de la fenêtre en secondes |
| `RATE_LIMIT_ALGORITHM` | `fixed` | `fixed` (fenêtre fixe) ou `sliding` (fenêtre glissante) |
| `DEMO_USERNAME` / `DEMO_PASSWORD` | — | Compte fictif de démonstration pour `/api/login` |

Le fichier `.env` n'est **jamais** versionné (il est dans `.gitignore`) ; seul `.env.example`
(sans aucun secret) l'est.

### Base Redis dédiée (`REDIS_DB=1`)

Une instance Redis contient 16 bases numérotées de 0 à 15, totalement séparées.
`redis-cli` et la plupart des outils utilisent la **base 0** par défaut : elle contient
souvent les données d'autres projets. Redis Shield utilise donc la **base 1** :

- les commandes du projet (`SCAN`, `DEL`, reset…) ne peuvent pas toucher aux données des autres bases ;
- `redis-cli -n 1 DBSIZE` ne compte que les clés du projet.

ioredis envoie automatiquement `SELECT 1` à chaque connexion et reconnexion.

## 4. Initialisation de la base

```bash
npm run init-redis
```

Écrit les règles par défaut dans le Hash `rules:routes` de la base 1 :
`/api/products = 30`, `/api/data = 30`, `/api/login = 5`.
Le script peut être relancé à tout moment pour revenir aux valeurs par défaut.

## 5. Lancement

```bash
npm start          # ou : npm run dev (redémarre automatiquement à chaque modification)
```

Console attendue :

```
[Serveur] Redis Shield démarré sur http://localhost:3000
[Redis] Connecté à 127.0.0.1:6379 (base 1)
```

## 6. Vérifier les données dans Redis (`redis-cli -n 1`)

L'option `-n 1` indique à `redis-cli` d'utiliser la base 1. **Sans `-n 1`, vous êtes dans la
base 0 et ne verrez pas les clés du projet.**

```bash
redis-cli -n 1 DBSIZE                                  # nombre de clés du projet
redis-cli -n 1 --scan --pattern '*'                    # liste des clés (SCAN, non bloquant)
redis-cli -n 1 HGETALL rules:routes                    # règles par route
redis-cli -n 1 HGETALL stats:global                    # total / allowed / blocked
redis-cli -n 1 GET "ratelimit:ip:127.0.0.1:/api/products"
redis-cli -n 1 TTL "ratelimit:ip:127.0.0.1:/api/products"
redis-cli -n 1 ZRANGE "slidingwindow:ip:127.0.0.1:/api/data" 0 -1 WITHSCORES
redis-cli -n 1 MONITOR                                 # commandes en direct (toutes bases ; Ctrl+C)
```

En mode interactif : `redis-cli -n 1`, ou `redis-cli` puis `SELECT 1` (l'invite devient `127.0.0.1:6379[1]>`).

## 7. Routes

### API protégée (soumise au rate limiting)

| Méthode | Route | Description |
|---|---|---|
| GET | `/api/products` | Produits fictifs (`?category=audio` pour filtrer) |
| GET | `/api/products/:id` | Un produit (400 si id invalide, 404 si inexistant) |
| GET | `/api/data` | Mesures fictives |
| POST | `/api/login` | `{"username","password"}` → 400 / 401 / 200 |

Headers renvoyés : `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`,
`X-RateLimit-Algorithm`, et `Retry-After` en cas de 429.

### Administration

| Méthode | Route | Description |
|---|---|---|
| GET | `/admin/health` | État de Redis (`PING`), 503 si indisponible |
| GET | `/admin/stats` | Statistiques globales |
| GET | `/admin/clients` | Compteurs actifs par IP et route |
| POST | `/admin/reset?scope=all\|counters\|stats` | Remise à zéro (`SCAN` + `DEL`) |
| GET / PUT | `/admin/rules` | Lire / modifier une règle `{"route":"/api/login","limit":5}` |
| GET / PUT | `/admin/algorithm` | Lire / changer l'algorithme `{"algorithm":"sliding"}` |

## 8. Tests de charge (Python)

Le serveur doit être lancé (`npm start`). Chaque script remet les compteurs à zéro,
envoie ses requêtes et affiche un verdict **CONFORME / NON CONFORME** (code de sortie 0 / 1).

### Environnement Python

Ubuntu interdit `pip install` global (PEP 668). Utiliser un environnement virtuel :

```bash
sudo apt install -y python3.14-venv        # une seule fois (fournit ensurepip)
python3 -m venv .venv
source .venv/bin/activate
pip install -r tests/requirements.txt
```

Alternative sans venv : `sudo apt install python3-requests`.

### Scripts

| Script | Scénario | Résultat attendu |
|---|---|---|
| `python3 tests/normal.py` | 20 requêtes | 20 × 200, `Remaining` de 29 à 10 |
| `python3 tests/burst.py` | 100 requêtes en parallèle | 30 × 200 + 70 × 429, temps moyen |
| `python3 tests/reset.py` | 35 requêtes, attente 61 s, 1 requête | 30 × 200 + 5 × 429, puis 200 (TTL expiré) — ~65 s |
| `python3 tests/multi_clients.py` | 3 IP via `X-Forwarded-For` (40 / 10 / 10 req.) | 10.0.0.1 bloquée, les 2 autres jamais |
| `python3 tests/bruteforce.py` | 8 mots de passe faux + le bon | 5 × 401, bloqué en 429 dès la 6e tentative |

Options : `BASE_URL=http://localhost:3100` pour cibler un autre serveur ;
`burst.py --workers 20` (requêtes simultanées) ; `burst.py --delay 0.1` (envoi lent, pour le test de panne).

### Test de panne (Fail-Open)

Procédure complète et résultats : [`docs/test-panne.md`](docs/test-panne.md).
Version automatique, sans sudo et sans toucher au Redis principal : `bash tests/panne_demo.sh`.

`multi_clients.py` nécessite `TRUST_PROXY=loopback` (valeur par défaut) : le serveur n'accepte
`X-Forwarded-For` que pour les connexions locales.

## 9. Structure du projet

```
redis-shield/
├── src/
│   ├── server.js                         point d'entrée Express
│   ├── redisClient.js                    connexion ioredis unique (base REDIS_DB)
│   ├── middleware/rateLimiter.js         fenêtre fixe + Fail-Open
│   ├── middleware/slidingWindowLimiter.js fenêtre glissante (bonus)
│   ├── routes/apiRoutes.js               API protégée
│   ├── routes/adminRoutes.js             routes d'administration
│   ├── services/metricsService.js        statistiques, clients, reset
│   ├── services/rulesService.js          règles par route, algorithme actif
│   └── utils/rateLimitResponse.js        headers X-RateLimit-* et réponse 429
├── scripts/init_redis.js                 initialisation des règles
├── tests/                                scripts de test Python (common.py + 5 scénarios) + panne_demo.sh
├── docs/test-panne.md                    procédure et résultats du test de panne
├── .env.example                          modèle de configuration (sans secret)
└── package.json
```
