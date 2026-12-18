# Redis Shield — Sécurisation d'API et limitation des requêtes

Projet P03 — Module « Bases de données NoSQL »

Redis Shield est un **middleware de rate limiting** basé sur Redis, placé devant une API REST
Express. Il limite le nombre de requêtes **par adresse IP et par route** sur une période donnée
(30 requêtes / minute par défaut, 5 pour `/api/login`), répond **HTTP 429** avec `Retry-After`
en cas de dépassement, et laisse Redis **réinitialiser automatiquement** les compteurs grâce au TTL.

```
┌────────────┐    HTTP    ┌──────────────────────────┐   commandes   ┌──────────────────────────────┐
│ Client Web │ ─────────▶ │ Middleware de sécurité   │ ────────────▶ │ Redis (base 1)               │
│ (curl, py, │            │ (Express : rateLimiter)  │ ◀──────────── │ compteurs + TTL, règles,     │
│ dashboard) │ ◀───────── │   429 si limite dépassée │               │ statistiques                 │
└────────────┘            └────────────┬─────────────┘               └──────────────────────────────┘
                                       │ next() si autorisé
                                       ▼
                          ┌──────────────────────────┐
                          │ API REST protégée        │
                          │ /api/products /api/data  │
                          │ /api/login               │
                          └──────────────────────────┘
```

**Fonctionnalités**

- Limitation **fenêtre fixe** (String + `INCR` / `EXPIRE` / `TTL`) et **fenêtre glissante** en bonus
  (Sorted Set + `ZADD` / `ZREMRANGEBYSCORE` / `ZCARD`), algorithme modifiable à chaud
- Règles **par route** stockées dans Redis (Hash `rules:routes`), modifiables **sans redémarrer**
- Headers `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, `Retry-After`
- Mode **Fail-Open** : si Redis tombe, l'API reste disponible (avec alerte)
- Statistiques globales, routes d'administration et **dashboard web** temps réel (style classique : barre latérale, thème clair)
- **Journal** des 50 dernières requêtes dans une List Redis (`LPUSH` + `LTRIM`) et **inspecteur** des
  commandes Redis réellement exécutées pour chaque requête
- **Alertes temps réel** : `PUBLISH alerts` à chaque 429 → `SUBSCRIBE` côté serveur → navigateur (SSE)
- Graphique **acceptées / bloquées sur 1, 5 ou 15 min** (Chart.js) alimenté par des Hash `stats:sec:<seconde>` à TTL
- **Statistiques de session** (« depuis HH:MM », bouton « Réinitialiser les statistiques »)
- **Historique des tests** dans un **Stream** Redis `tests:runs` (`XADD … MAXLEN ~ 200`, `XREVRANGE`)
- Boutons « Envoyer 1 / 35 requêtes » **depuis le navigateur**, avec l'IP réelle du PC
- 6 scripts de **tests Python** avec verdict automatique, **lançables depuis le dashboard**, + test de panne

**Documentation complémentaire**

| Document | Contenu |
|---|---|
| [`docs/redis-keys.md`](docs/redis-keys.md) | Modèle de données Redis : chaque clé, type, commandes, TTL, justification |
| [`docs/test-panne.md`](docs/test-panne.md) | Procédure et résultats du test de panne (Fail-Open) |
| [`docs/conformite.md`](docs/conformite.md) | Exigences du sujet → fichier / test qui les prouve |
| [`docs/audit.md`](docs/audit.md) | Audit de sécurité et de conformité, plan des corrections |
| [`docs/limites.md`](docs/limites.md) | Limites connues et ce qu'on ferait en production |

---

## Démarrage rapide

Pour lancer le projet en 5 minutes sur Ubuntu (détails et explications dans les sections suivantes) :

```bash
# 1. Prérequis : Redis, Node.js 18+ (22 testé), Python 3
sudo apt update
sudo apt install -y redis-server python3-venv
sudo systemctl enable --now redis-server
redis-cli ping                                   # → PONG

# 2. Récupérer le projet et installer les dépendances
git clone https://github.com/hibae-2/redis-shield.git
cd redis-shield
npm install
cp .env.example .env                             # configuration locale (valeurs par défaut suffisantes)

# 3. Initialiser les règles dans Redis (base 1)
npm run init-redis

# 4. Lancer le serveur
npm start                                        # ou : npm run dev (redémarrage automatique)
```

Ouvrir ensuite **http://localhost:3000** (dashboard) ou tester l'API :

```bash
curl -i localhost:3000/api/products              # 200 + headers X-RateLimit-*
```

Pour les tests Python, dans un second terminal (le serveur doit tourner) :

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r tests/requirements.txt
python3 tests/burst.py                           # 30 × 200 puis 70 × 429
```

Les scénarios peuvent aussi être lancés depuis le dashboard (zone « Scénarios de test »), à
condition que le venv `.venv` existe. Avant une démonstration : `npm run demo:reset`.

| Commande | Rôle |
|---|---|
| `npm start` | Lance le serveur sur le port `PORT` (3000) |
| `npm run dev` | Idem, avec redémarrage à chaque modification de `src/` |
| `npm run init-redis` | Remet les règles par défaut dans `rules:routes` |
| `npm run demo:reset` | Remet la base 1 à l'état d'une installation neuve |
| `bash tests/panne_demo.sh` | Test de panne automatique (Fail-Open) |

---

## Sommaire

1. [Prérequis](#1-prérequis-vm-ubuntu-2604-sous-vmware-workstation-sans-docker)
2. [Installation](#2-installation)
3. [Configuration](#3-configuration-env)
4. [Mot de passe Redis (optionnel)](#4-mot-de-passe-redis-optionnel)
5. [Initialisation de la base](#5-initialisation-de-la-base)
6. [Lancement](#6-lancement)
7. [Routes de l'API](#7-routes)
8. [Dashboard](#8-dashboard)
9. [Vérifier les données dans Redis](#9-vérifier-les-données-dans-redis-redis-cli--n-1)
10. [Tests](#10-tests)
11. [Test de panne](#11-test-de-panne-fail-open)
12. [Dépannage](#12-dépannage)
13. [Structure du projet](#13-structure-du-projet)

---

## 1. Prérequis (VM Ubuntu 26.04 sous VMware Workstation, sans Docker)

Le projet s'exécute **entièrement dans une VM Ubuntu 26.04 sous VMware Workstation**, avec un Redis
installé **nativement** (paquet apt). **Ni Docker ni WSL** ne sont utilisés.

| Outil | Version testée | Vérification |
|---|---|---|
| Redis | 8.0.5 | `redis-cli ping` → `PONG` |
| Node.js | 22 | `node -v` |
| npm | 9 | `npm -v` |
| Python | 3.14 | `python3 --version` |
| Git | 2.x | `git --version` |

### Installer Redis dans la VM Ubuntu

```bash
sudo apt update
sudo apt install -y redis-server
sudo systemctl enable --now redis-server   # démarre Redis maintenant ET à chaque démarrage de la VM
redis-cli ping                             # → PONG
```

> La VM utilise systemd : `systemctl status redis-server` affiche l'état du service.
> `sudo service redis-server start|stop` fonctionne aussi (utilisé dans la procédure de panne).

### Installer Node.js (si absent)

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
```

### Python pour les tests

Ubuntu interdit `pip install` en dehors d'un environnement virtuel (PEP 668). Deux possibilités :

```bash
# Option 1 (recommandée) : environnement virtuel
sudo apt install -y python3-venv          # ou python3.14-venv selon la version
python3 -m venv .venv                     # à lancer dans le dossier du projet
source .venv/bin/activate
pip install -r tests/requirements.txt     # installe "requests"

# Option 2 : paquet système
sudo apt install -y python3-requests
```

---

## 2. Installation

```bash
git clone https://github.com/hibae-2/redis-shield.git
cd redis-shield
npm install                    # installe express, ioredis, dotenv
cp .env.example .env           # crée la configuration locale (jamais versionnée)
```

---

## 3. Configuration (`.env`)

Toute la configuration est lue dans `.env` (chargé par `dotenv`). **Aucun secret n'est écrit dans le
code.** `.env` est exclu de Git par `.gitignore` ; seul `.env.example` (sans secret) est versionné.

| Variable | Valeur par défaut | Rôle |
|---|---|---|
| `PORT` | `3000` | Port du serveur Express |
| `REDIS_HOST` | `127.0.0.1` | Adresse de Redis |
| `REDIS_PORT` | `6379` | Port de Redis |
| `REDIS_PASSWORD` | *(vide)* | Mot de passe Redis (`requirepass`) ; vide = pas de mot de passe |
| `REDIS_DB` | `1` | Numéro de base Redis dédiée au projet ; absent ou vide → base 1 + avertissement (voir ci-dessous) |
| `RATE_LIMIT_DEFAULT` | `30` | Limite d'une route sans règle dans `rules:routes` |
| `RATE_LIMIT_WINDOW` | `60` | Durée de la fenêtre, en secondes |
| `RATE_LIMIT_ALGORITHM` | `fixed` | `fixed` (fenêtre fixe) ou `sliding` (fenêtre glissante) |
| `DEMO_USERNAME` / `DEMO_PASSWORD` | `demo` / `changez-moi` | Compte **fictif** pour `/api/login` |
| `TRUST_PROXY` | `false` | `X-Forwarded-For` ignoré (le plus sûr). `loopback` = accepté depuis la machine locale, **à activer pour `multi_clients.py` et `frontiere.py`** ; `true` est refusé au démarrage. Voir [`docs/limites.md`](docs/limites.md) |

### Base Redis dédiée (`REDIS_DB=1`)

Une instance Redis contient 16 bases indépendantes (0 à 15). La base 0, utilisée par défaut par
`redis-cli` et la plupart des outils, contient souvent les données d'autres projets.
Redis Shield travaille dans la **base 1** : ses opérations (dont le reset par `SCAN` + `DEL`) ne
peuvent jamais toucher aux autres bases. ioredis envoie `SELECT 1` à chaque connexion et reconnexion.
Une valeur non entière de `REDIS_DB` empêche le serveur de démarrer (plutôt que d'écrire dans la
mauvaise base).
Si `REDIS_DB` est **absent ou vide** (fichier `.env` oublié), le serveur utilise la **base 1 par
défaut** — jamais la base 0 — et affiche au démarrage :
`[Redis] REDIS_DB absent du .env : base 1 utilisée par défaut (jamais la base 0).`

---

## 4. Mot de passe Redis (optionnel)

Par défaut, le Redis installé par apt n'a pas de mot de passe et n'écoute que sur `127.0.0.1`.
Pour en activer un :

```bash
# 1. Définir le mot de passe dans la configuration de Redis
sudo nano /etc/redis/redis.conf
#    → décommenter / ajouter la ligne :   requirepass UnMotDePasseSolide
sudo service redis-server restart

# 2. Le renseigner dans .env (jamais dans le code)
REDIS_PASSWORD=UnMotDePasseSolide

# 3. redis-cli : passer le mot de passe par variable d'environnement
#    (évite qu'il apparaisse dans la liste des processus et l'historique)
export REDISCLI_AUTH=UnMotDePasseSolide
redis-cli -n 1 ping                       # → PONG
```

Le serveur transmet `REDIS_PASSWORD` à ioredis (commande `AUTH` à chaque connexion).
Mot de passe absent ou faux → erreur `NOAUTH` / `WRONGPASS` dans la console et passage en Fail-Open.

---

## 5. Initialisation de la base

```bash
npm run init-redis
```

Écrit les règles par défaut dans le Hash `rules:routes` (base 1) et les affiche :

```
[Redis] Connecté à 127.0.0.1:6379 (base 1)
[Init] Règles écrites dans rules:routes (base Redis 1) :
┌───────────────┬────────┐
│ /api/products │ '30'   │
│ /api/data     │ '30'   │
│ /api/login    │ '5'    │
└───────────────┴────────┘
```

Le script **remet** les valeurs par défaut (`HSET`) : à relancer pour annuler des modifications.
De plus, à chaque connexion à Redis, le serveur **recrée les règles manquantes** avec `HSETNX`
(sans écraser une règle modifiée) : le projet fonctionne même si on oublie cette étape ou si Redis
perd ses données.


### Remise à zéro avant une démo : `npm run demo:reset`

```bash
npm run demo:reset
```

Remet la base 1 dans l'état d'une installation neuve, **serveur allumé ou non** :

| Supprimé / rétabli | Clé(s) | Commande |
|---|---|---|
| Compteurs des clients | `ratelimit:*`, `slidingwindow:*` | `SCAN` + `DEL` |
| Graphique | `stats:sec:*` | `SCAN` + `DEL` |
| Statistiques, journaux, historique des tests | `stats:real`, `stats:test`, `log:real`, `log:test`, `tests:runs` (+ anciennes clés `stats:global`, `log:requests`) | `DEL` |
| Règles par défaut (routes ajoutées retirées) | `rules:routes` | `MULTI` `DEL` + `HSET` `EXEC` |

- Affiche un tableau de ce qui a été supprimé, puis `DBSIZE` (il ne reste que `rules:routes`).
- **Refuse de tourner** (code 2) si `REDIS_DB` n'est pas `1` : impossible d'effacer la base 0 par erreur.
- Jamais `KEYS` ni `FLUSHDB` : seulement les préfixes du projet, avec `SCAN` (non bloquant).
- L'algorithme choisi dans le dashboard (mémoire du serveur) n'est pas modifié.

---

## 6. Lancement

```bash
npm start            # production
npm run dev          # développement : redémarre à chaque modification de src/ (node --watch)
```

Console attendue :

```
[Serveur] Redis Shield démarré sur http://localhost:3000
[Redis] Connecté à 127.0.0.1:6379 (base 1)
```

Vérification rapide :

```bash
curl -i localhost:3000/admin/health      # 200 {"status":"ok", ... "reply":"PONG"}
curl -i localhost:3000/api/products      # 200 + headers X-RateLimit-*
```

---

## 7. Routes

### API protégée (soumise au rate limiting)

| Méthode | Route | Description | Codes |
|---|---|---|---|
| GET | `/api/products` | 5 produits fictifs ; `?category=audio` pour filtrer | 200, 400 (catégorie inconnue), 429 |
| GET | `/api/products/:id` | Un produit | 200, 400 (id non entier), 404, 429 |
| GET | `/api/data` | Mesures fictives (température, humidité) | 200, 429 |
| POST | `/api/login` | Corps `{"username":"demo","password":"..."}` | 200, 400 (champs manquants), 401, 429 |

Toutes les URL d'une même route partagent un compteur (`/api/products/2` compte pour `/api/products`).

Headers de chaque réponse :

| Header | Exemple | Signification |
|---|---|---|
| `X-RateLimit-Limit` | `30` | Limite de la route |
| `X-RateLimit-Remaining` | `12` | Requêtes encore autorisées |
| `X-RateLimit-Reset` | `41` | Secondes avant libération |
| `X-RateLimit-Algorithm` | `fixed` | Algorithme utilisé |
| `Retry-After` | `41` | (sur les 429) secondes à attendre |
| `X-RateLimit-Status` | `fail-open` | (si Redis est indisponible) requête non limitée |

Exemple de réponse bloquée :

```
HTTP/1.1 429 Too Many Requests
X-RateLimit-Limit: 30
X-RateLimit-Remaining: 0
Retry-After: 59
{"error":"Too Many Requests","message":"Limite de 30 requêtes dépassée pour /api/products. Réessayez dans 59 s.","retryAfter":59}
```

### Administration (non limitée, utilisée par le dashboard)

| Méthode | Route | Description |
|---|---|---|
| GET | `/admin/health` | État de Redis (`PING` + latence), `trustProxy`, `serverTime` (heure du serveur), `utcOffsetMinutes` (fuseau du serveur), `yourIp` (votre IP vue par le limiteur), `serverIps` + `port` (adresse de la VM sur le réseau) ; **503** si indisponible |
| GET | `/admin/stats` | `{ real, test, all }` : pour chaque source `total`, `allowed`, `blocked`, `blockedRate`, `since` (début de la session) ; `all` = somme calculée |
| GET | `/admin/clients` | Compteurs actifs : IP, route, algorithme, compteur, limite, restant, TTL |
| POST | `/admin/reset?scope=counters` | Supprime les compteurs des clients (`SCAN` + `DEL`) : débloque tout le monde |
| POST | `/admin/reset?scope=real` ou `test` | Nouvelle session pour **une** source : `stats:<source>`, `log:<source>`, champs `<source>:*` de `stats:sec:*` ; l'autre source n'est pas touchée |
| POST | `/admin/reset?scope=stats` | Les deux sources |
| POST | `/admin/reset?scope=all` | Les deux. Règles et historique des tests toujours conservés |
| GET | `/admin/rules` | Règles par route |
| PUT | `/admin/rules` | `{"route":"/api/login","limit":5}` — route `/api/<nom>`, limite entière 1 à 10000 |
| GET | `/admin/algorithm` | Algorithme actif |
| PUT | `/admin/algorithm` | `{"algorithm":"sliding"}` ou `"fixed"` |
| GET | `/admin/logs?source=real\|test\|all` | Journal des 50 dernières requêtes (`LRANGE log:<source> 0 49`), avec les commandes Redis exécutées ; par défaut `real` |
| GET | `/admin/timeline?range=60\|300\|900&source=real\|test\|all` | Acceptées / bloquées sur 1, 5 ou 15 min, en 60 barres (pipeline `HMGET stats:sec:*`) |
| GET | `/admin/history` | 50 derniers tests (`XREVRANGE tests:runs + - COUNT 50`) |
| GET | `/admin/events` | Flux **Server-Sent Events** : alertes 429 reçues par `SUBSCRIBE alerts` |
| GET | `/admin/scenarios` | Liste des 6 scénarios de test et dernier résultat |
| POST | `/admin/run/:scenario` | Lance un script de `tests/` (`normal`, `burst`, `reset`, `multi`, `bruteforce`, `frontiere`) et renvoie le résultat JSON ; **409** si un scénario tourne déjà |

Exemples :

```bash
curl -s localhost:3000/admin/stats
curl -s -X PUT -H "Content-Type: application/json" -d '{"route":"/api/login","limit":3}' localhost:3000/admin/rules
curl -s -X PUT -H "Content-Type: application/json" -d '{"algorithm":"sliding"}' localhost:3000/admin/algorithm
curl -s -X POST "localhost:3000/admin/reset?scope=counters"
curl -s -X POST localhost:3000/admin/run/burst              # lance burst.py et renvoie {ok, blocked, avgMs, verdict...}
curl -sN localhost:3000/admin/events                        # écoute les alertes en direct (Ctrl+C)
```

`POST /admin/run/:scenario` exécute `.venv/bin/python tests/<script>.py` avec `child_process.execFile`
(sans shell, nom de scénario vérifié dans une liste blanche), **un seul scénario à la fois** et avec un
délai maximal (30 s, 100 s pour Reset TTL, 120 s pour Frontière).

> Les routes `/admin` ne sont pas authentifiées : c'est une limite assumée du prototype (voir rapport).

---

## 8. Dashboard

Ouvrir **http://localhost:3000** dans Firefox, dans la VM. HTML / CSS / JavaScript vanilla, style
classique (barre latérale de navigation, barre supérieure, panneaux blancs), responsive. Seule dépendance externe : **Chart.js** (CDN jsDelivr). Sans accès Internet,
seul le graphique est indisponible.

| Zone | Contenu | Source Redis |
|---|---|---|
| En-tête | statut Redis (`PING` + temps de réponse), filtre **Trafic : Réel / Tests / Tout** (**Tout** par défaut ; passe seul sur **Tests** quand on lance un scénario), choix **fenêtre fixe / glissante** | `GET /admin/health`, `PUT /admin/algorithm` |
| Parcours d'une requête | Bouton → Script Python → Middleware → Redis → 200 / 429, animé pendant un test | journal + alertes |
| Cartes | Total, Acceptées (200), Bloquées (429), Taux de blocage, « depuis HH:MM », bouton **Réinitialiser les statistiques** (de la source affichée) | `HGETALL stats:real` / `stats:test` |
| Scénarios de test | 6 boutons avec description : Usage normal, Burst 100, Reset TTL, Multi-clients, Force brute `/api/login`, Frontière. Multi-clients et Frontière portent la mention **IP SIMULÉES (X-Forwarded-For)** | `POST /admin/run/:scenario` |
| Depuis mon navigateur | « Envoyer 1 requête » / « Envoyer 35 requêtes » : vrais `fetch GET /api/products`, votre IP vue par le serveur | limiteur normal |
| Résultat du test | grille (1 carré par requête : vert = 200, rouge hachuré = 429), barre de synthèse, vérifications, verdict **CONFORME / NON CONFORME** | sortie JSON du script |
| Inspecteur Redis | pour chacune des dernières requêtes : `HGET`, `INCR`, `EXPIRE`, `TTL` (ou `ZREMRANGEBYSCORE`, `ZADD`, `ZCARD`…), `HINCRBY`, `PUBLISH` et leur réponse | `LRANGE log:<source>` |
| Clients suivis | IP, route, barre de quota compteur / limite, compte à rebours du TTL, badge OK / BLOQUÉ | `SCAN` + pipeline `GET`/`TTL` |
| Graphique temps réel | acceptées vs bloquées, sélecteur **1 min / 5 min / 15 min** (Chart.js) | pipeline `HMGET stats:sec:*` |
| Historique des tests | date, scénario, nombre exact de 200 / 429 / autres, durée, verdict | `XREVRANGE tests:runs` |
| Journal | 50 dernières requêtes, colonne **Source** (réel / test) ; un clic ouvre la ligne dans l'inspecteur | `LRANGE log:real` / `log:test 0 49` |
| Alertes | toast à chaque 429 (regroupé par IP + route pendant une rafale) | `PUBLISH` / `SUBSCRIBE alerts` → SSE |
| Fixe vs glissante | requêtes acceptées autour de la frontière de fenêtre (scénario Frontière) | résultat du scénario |
| Règles par route | modification et ajout de règles, bouton **Reset des compteurs** | `HSET rules:routes`, `SCAN` + `DEL` |

- **Bannière rouge Fail-Open** si Redis est hors ligne (ou si le serveur est injoignable) ; les boutons
  de scénario sont alors désactivés.
- Rafraîchissement par polling toutes les **2 s** (1 s pendant un test), alertes **instantanées** (SSE).
- **Trafic réel ou de test** : toute requête qui porte le header `X-Traffic-Source: test` est du trafic
  de test (tous les scripts `tests/*.py` l'envoient) ; **toute autre requête est du trafic réel**
  (navigateur, curl, Postman). Statistiques, graphique et journal sont séparés (`stats:real` /
  `stats:test`, `log:real` / `log:test`) ; le filtre **Trafic** du dashboard affiche **Tout** par
  défaut et passe automatiquement sur **Tests** au lancement d'un scénario. Sur **Réel** sans aucune
  requête réelle, un message remplace les cartes à zéro et donne l'URL `http://<IP de la VM>:3000/api/products`
  (IP lue par `/admin/health` → `serverIps`) ; le graphique affiche aussi un message quand la période
  choisie n'a aucune requête. Le header ne change que le classement : la limitation est exactement la même.
- **Réinitialiser les statistiques** vide cartes, graphique et journal **de la source affichée**
  (`scope=real`, `test`, ou `stats` pour « Tout ») ; **Reset des compteurs** (`scope=counters`)
  débloque les clients. Les règles et l'historique des tests sont toujours conservés.
- Après des tests, pour ne garder que le trafic réel :
  `curl -s -X POST "localhost:3000/admin/reset?scope=test"`.
- **Heures = heure du SERVEUR** : le serveur envoie toutes les dates en ISO 8601 UTC
  (`2026-12-14T15:04:23.512Z`) et son décalage horaire dans `/admin/health`
  (`utcOffsetMinutes = -new Date().getTimezoneOffset()`, 0 pour une VM en `Etc/UTC`). Une seule
  fonction du dashboard, `formatHeure()`, ajoute ce décalage et formate avec `timeZone: 'UTC'` :
  le fuseau du navigateur n'est jamais utilisé (un navigateur peut appliquer un mauvais fuseau,
  ex. Edge en « GMT+0100 » alors que Windows est à UTC+0).
- **Quelle IP ?** Le serveur voit l'adresse de **la machine qui ouvre la connexion TCP** vers lui :

  | Comment j'ouvre le dashboard | Qui se connecte au serveur | IP vue |
  |---|---|---|
  | Scripts `tests/*.py`, `curl localhost:3000` dans la VM | un programme de la VM | `127.0.0.1` |
  | Firefox **dans la VM**, `http://localhost:3000` | idem | `127.0.0.1` |
  | Navigateur Windows via le **tunnel VS Code** (`http://localhost:3200`, onglet « Ports » de VS Code) | le serveur SSH **de la VM** (`sshd`), qui relaie le trafic du tunnel en se connectant à `localhost` | `127.0.0.1` |
  | Navigateur Windows, **`http://<IP de la VM>:3000`** (ex. `http://192.168.146.132:3000`) | Windows directement, via le réseau NAT de VMware | IP de Windows sur VMnet8 (ex. `192.168.146.1`) |

  Le transfert de ports de VS Code fait passer les requêtes **à l'intérieur de la connexion SSH** :
  côté VM, c'est `sshd` qui les rejoue vers `localhost`. Pour voir la vraie IP du client, il faut donc
  ouvrir **`http://<IP de la VM>:3000`** (IP donnée par `ip -4 addr` dans la VM). Le bloc « Depuis mon
  navigateur » du dashboard affiche l'IP vue par le serveur.
- Accessibilité : les 429 sont **rouges et hachurés** (pas seulement rouges) pour rester distincts
  des 200 pour un daltonien ; toutes les données sont insérées avec `textContent` (anti-XSS).

---

## 9. Vérifier les données dans Redis (`redis-cli -n 1`)

L'option `-n 1` sélectionne la base 1. **Sans `-n 1`, on est dans la base 0 et on ne voit pas les
clés du projet.**

```bash
redis-cli -n 1 DBSIZE                                         # nombre de clés du projet
redis-cli -n 1 --scan --pattern '*'                           # liste des clés (SCAN, non bloquant)
redis-cli -n 1 HGETALL rules:routes                           # règles
redis-cli -n 1 HGETALL stats:real                             # statistiques du trafic réel
redis-cli -n 1 HGETALL stats:test                             # statistiques des tests (X-Traffic-Source: test)
redis-cli -n 1 GET "ratelimit:ip:127.0.0.1:/api/products"     # compteur fenêtre fixe
redis-cli -n 1 TTL "ratelimit:ip:127.0.0.1:/api/products"     # secondes restantes (-2 = expirée)
redis-cli -n 1 ZRANGE "slidingwindow:ip:127.0.0.1:/api/products" 0 -1 WITHSCORES
redis-cli -n 1 HSET rules:routes /api/login 3                 # modifier une règle à chaud
redis-cli -n 1 LRANGE log:real 0 4                            # 5 dernières entrées du journal réel
redis-cli -n 1 HGETALL stats:sec:$(date +%s)                  # requêtes de la seconde en cours
redis-cli SUBSCRIBE alerts                                    # écouter les alertes 429 en direct (Ctrl+C)
redis-cli MONITOR                                             # toutes les commandes en direct (Ctrl+C)
redis-cli INFO keyspace                                       # nombre de clés par base
```

Mode interactif : `redis-cli -n 1` (l'invite affiche `127.0.0.1:6379[1]>`), ou `SELECT 1`.
Le détail de chaque clé est dans [`docs/redis-keys.md`](docs/redis-keys.md).

---

## 10. Tests

Le serveur doit tourner (`npm start`). Chaque script vérifie le serveur, **remet les compteurs à
zéro**, lit la limite réelle dans Redis, envoie ses requêtes puis affiche un récapitulatif coloré et un
verdict **CONFORME / NON CONFORME** (code de sortie 0 / 1 ; 2 si le serveur est injoignable).

```bash
source .venv/bin/activate         # si vous utilisez le venv
```

| Commande | Scénario | Résultat attendu |
|---|---|---|
| `python3 tests/normal.py` | 20 requêtes séquentielles sur `/api/products` | 20 × 200 ; `Remaining` décroît de 29 à 10 |
| `python3 tests/burst.py` | 100 requêtes **en parallèle** (10 threads) | **30 × 200 + 70 × 429**, `Retry-After` présent, temps moyen affiché |
| `python3 tests/reset.py` | 35 requêtes, attente 61 s, 1 requête (≈ 65 s) | 30 × 200 + 5 × 429 ; toujours 429 juste après ; **200 après 61 s** avec `Remaining = 29` |
| `python3 tests/multi_clients.py` | 3 IP via `X-Forwarded-For` : 40 / 10 / 10 requêtes simultanées | 10.0.0.1 : 30 × 200 + 10 × 429 ; 10.0.0.2 et .3 : 10 × 200 ; 3 compteurs distincts dans Redis |
| `python3 tests/bruteforce.py` | 8 mots de passe faux puis le bon sur `/api/login` | 5 × 401, **429 dès la 6e tentative**, le bon mot de passe est lui aussi refusé (429) |
| `python3 tests/proxy.py` | 31 requêtes avec 31 fausses IP (`X-Forwarded-For`), sur des serveurs temporaires `TRUST_PROXY=false` puis `loopback` ; puis démarrage avec `true` | `false` : **429 à la 31e** (un seul compteur, 127.0.0.1) ; `loopback` : 31 × 200 ; `true` : **démarrage refusé** |
| `python3 tests/demo_reset.py` | Ajoute une route, modifie `/api/login`, envoie 5 requêtes, lance `npm run demo:reset`, puis le relance avec `REDIS_DB=0` | règles par défaut, statistiques / journal / historique / compteurs vides ; avec `REDIS_DB=0` : **refus, code 2**, base 0 inchangée (⚠ efface l'historique des tests) |
| `python3 tests/donnees_dashboard.py` | Réinitialise les statistiques **de test** (le réel n'est pas touché), envoie 7 requêtes marquées `test`, lit `/admin/stats`, `/admin/logs`, `/admin/timeline` (1/5/15 min) et `/admin/history` | total = 7, journal = 7, `since` inchangé (`HSETNX`), 60 barres dont la somme = 7, historique trié |
| `python3 tests/frontiere.py` | Rafale juste avant puis juste après la fin de la fenêtre, fixe et glissante en parallèle (≈ 62 s) | fixe : **59 acceptées en ~6 s** (≈ 2 × 30) ; glissante : **30** (= limite) |
| `bash tests/panne_demo.sh` | Rafale avec coupure de Redis (voir § 11) | 0 erreur ; requêtes en Fail-Open pendant la panne ; reprise automatique |

Options :

```bash
BASE_URL=http://localhost:3100 python3 tests/normal.py   # cibler un autre serveur
python3 tests/burst.py --workers 20                        # 20 requêtes simultanées
python3 tests/burst.py --delay 0.1                         # envoi lent (≈ 10 s), pour le test de panne
```

Dans `burst.py`, la séquence affichée (`.` = 200, `x` = 429, `o` = Fail-Open, `E` = erreur) montre
quelques `x` intercalés : les requêtes parallèles arrivent dans le désordre, mais le total reste
exactement 30 / 70, preuve de l'atomicité de `INCR`.

`multi_clients.py` et `frontiere.py` simulent plusieurs IP avec `X-Forwarded-For` : ils nécessitent
`TRUST_PROXY=loopback` dans `.env` (puis redémarrer le serveur). Sinon ils s'arrêtent avec
« TEST IGNORÉ » (code de sortie 3), et le dashboard affiche la raison.
`proxy.py` lance ses propres serveurs temporaires (ports 3101 à 3103) : il fonctionne quel que soit
le `.env`.
`frontiere.py` bascule l'algorithme actif pendant le test puis remet celui d'origine.

**Depuis le dashboard**, les mêmes scripts se lancent par les boutons de la zone « Scénarios de test ».
Le serveur ajoute `SHIELD_JSON=1` : le script affiche alors une dernière ligne `@@SHIELD_JSON@@ {...}`
(codes de chaque requête, temps moyen, vérifications, verdict) que le dashboard transforme en grille.
En ligne de commande, la sortie est inchangée.

---

## 11. Test de panne (Fail-Open)

Objectif : prouver que l'API reste disponible si Redis tombe, et que la limitation reprend seule.

**Version automatique** (sans sudo, ne touche ni au Redis principal ni au serveur de dev) :

```bash
bash tests/panne_demo.sh
```

Lance un Redis temporaire (port 6390) et un serveur (port 3100), exécute `burst.py --delay 0.1`,
coupe Redis à t = 3 s et le relance à t = 6 s. Résultat attendu :

```
Séquence  : ..........................ooooooooooooooooooooooooooooooooooooooooo..............................xxx
Erreurs (autres codes)  : 0
██ VERDICT : CONFORME ██ (mode Fail-Open)
```

**Version manuelle** (panne réelle du service) :

```bash
npm start                                   # terminal 1 (+ dashboard ouvert)
python3 tests/burst.py --delay 0.1          # terminal 2
sudo service redis-server stop              # terminal 3, ~3 s après : bannière rouge, logs FAIL-OPEN
sudo service redis-server start             # ~3 s après : "[Redis] Connecté ... (base 1)", bannière disparaît
```

Procédure détaillée, résultats commentés et effet de la persistance RDB :
[`docs/test-panne.md`](docs/test-panne.md).

---

## 12. Dépannage

| Symptôme | Cause / solution |
|---|---|
| `[Redis] Erreur de connexion : connect ECONNREFUSED 127.0.0.1:6379` | Redis n'est pas démarré : `sudo service redis-server start` |
| `Impossible de démarrer sur le port 3000 : EADDRINUSE` | Un autre serveur tourne déjà (souvent un `npm run dev` oublié) : Ctrl+C, ou changer `PORT` |
| `NOAUTH Authentication required` / `WRONGPASS` | Redis a un mot de passe : renseigner `REDIS_PASSWORD` dans `.env` |
| `REDIS_DB invalide` au démarrage | `REDIS_DB` doit être un entier (ex. `1`) |
| `redis-cli GET ...` renvoie `(nil)` alors que le dashboard affiche des données | Oubli de `-n 1` : on interroge la base 0 |
| `ensurepip is not available` à la création du venv | `sudo apt install python3-venv` (ou `python3.14-venv`) |
| `ModuleNotFoundError: No module named 'requests'` | Activer le venv (`source .venv/bin/activate`) ou `sudo apt install python3-requests` |
| Un test échoue juste après un autre | Chaque script remet les compteurs à zéro ; vérifier qu'une règle n'a pas été modifiée (`npm run init-redis`, ou `npm run demo:reset` pour tout remettre à zéro) |
| Modification du `.env` sans effet | `node --watch` ne surveille pas `.env` : redémarrer le serveur (Ctrl+C puis `npm run dev`) |

---

## 13. Structure du projet

```
redis-shield/
├── src/
│   ├── server.js                          point d'entrée Express (static, /admin, /api, erreurs)
│   ├── redisClient.js                     connexion ioredis unique (base REDIS_DB, fail-fast, reconnexion)
│   ├── middleware/
│   │   ├── rateLimiter.js                 fenêtre fixe (INCR/EXPIRE/TTL) + Fail-Open + IP/route
│   │   └── slidingWindowLimiter.js        fenêtre glissante (Sorted Set) — bonus
│   ├── routes/
│   │   ├── apiRoutes.js                   API protégée (données fictives, validation)
│   │   └── adminRoutes.js                 health, stats, clients, reset, rules, algorithm, logs, timeline, events, run
│   ├── services/
│   │   ├── metricsService.js              statistiques (MULTI/HINCRBY), stats par seconde, clients (SCAN + pipeline), reset
│   │   ├── rulesService.js                règles par route (Hash), HSETNX au démarrage, algorithme actif
│   │   ├── journalService.js              journal log:real / log:test (LPUSH/LTRIM) + trace des commandes (inspecteur)
│   │   ├── alertsService.js               PUBLISH / SUBSCRIBE alerts + flux Server-Sent Events
│   │   └── scenarioService.js             lancement des scripts Python (execFile, liste blanche, timeout)
│   └── utils/rateLimitResponse.js         headers X-RateLimit-* et réponse 429
├── public/
│   ├── index.html                         dashboard (structure + icônes SVG)
│   ├── style.css                          style classique (barre latérale, thème clair), responsive
│   └── dashboard.js                       polling, SSE, scénarios, Chart.js, rendu (textContent)
├── scripts/
│   ├── init_redis.js                      initialisation des règles par défaut
│   └── demo_reset.js                      remise à zéro avant une démo (npm run demo:reset)
├── tests/
│   ├── common.py                          fonctions partagées (couleurs, reset, verdict)
│   ├── normal.py  burst.py  reset.py  multi_clients.py  bruteforce.py  frontiere.py  proxy.py  donnees_dashboard.py  demo_reset.py
│   ├── panne_demo.sh                      test de panne automatique
│   └── requirements.txt
├── docs/
│   ├── redis-keys.md                      modèle de données Redis
│   ├── test-panne.md                      procédure et résultats du test de panne
│   ├── conformite.md                      checklist des exigences
│   ├── audit.md                           audit de sécurité et de conformité
│   ├── limites.md                         limites connues
│   ├── rapport-brouillon.md               brouillon du rapport technique
│   └── analyse/                           analyse technique complète (11 chapitres)
├── .env.example                           modèle de configuration (sans secret)
├── .gitignore                             exclut .env, node_modules, .venv
├── package.json / package-lock.json
└── README.md
```

## Licence

Projet pédagogique — données entièrement fictives.
