"""
demo_reset.py — Vérifie « npm run demo:reset ».

  1. On « salit » la base 1 : une route ajoutée, une limite modifiée, quelques requêtes.
  2. npm run demo:reset doit tout remettre à zéro (vérifié par l'API d'administration) :
     compteurs, statistiques, journal, historique vides, règles par défaut.
  3. Avec REDIS_DB=0, le script doit REFUSER (code de sortie 2) sans toucher à la base 0.

ATTENTION : ce test efface aussi l'historique des tests (tests:runs), comme le vrai reset.
Usage : python3 tests/demo_reset.py
"""

import os
import subprocess

import requests

from common import BASE_URL, title, info, check, check_server, send, verdict

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_RULES = {"/api/products": 30, "/api/data": 30, "/api/login": 5}

title("TEST npm run demo:reset — remise à zéro avant une démo")
check_server()


def get(path):
    return requests.get(f"{BASE_URL}{path}", timeout=5).json()


def put_rule(route, limit):
    requests.put(f"{BASE_URL}/admin/rules", json={"route": route, "limit": limit}, timeout=5)


def run_reset(extra_env=None):
    env = {**os.environ, **(extra_env or {})}
    return subprocess.run(["npm", "run", "-s", "demo:reset"], cwd=ROOT, env=env,
                          capture_output=True, text=True, timeout=30)


def dbsize(db):
    out = subprocess.run(["redis-cli", "-n", str(db), "DBSIZE"], capture_output=True, text=True)
    return int(out.stdout.strip() or -1)


# 1. On salit la base
put_rule("/api/test-reset", 7)
put_rule("/api/login", 3)
for _ in range(5):
    send("GET", "/api/products")
# /admin/stats renvoie { real, test, all } : « all » = trafic réel + trafic de test
info(f"Avant : règles={get('/admin/rules')['rules']}  total={get('/admin/stats')['all']['total']}  "
     f"clients={get('/admin/clients')['count']}")

# 2. Reset
res = run_reset()
print(res.stdout.strip()[-600:])
c1 = check("npm run demo:reset se termine avec le code 0", res.returncode == 0)

rules = {k: int(v) for k, v in get("/admin/rules")["rules"].items()}
stats = get("/admin/stats")["all"]  # somme des deux sources (stats:real + stats:test)
info(f"Après : règles={rules}  stats={stats}")
c2 = check("Règles par défaut (route ajoutée retirée, /api/login revenue à 5)", rules == DEFAULT_RULES)
c3 = check("Statistiques vides (total = 0, pas de « since »)", stats["total"] == 0 and stats["since"] is None)
c4 = check("Journaux (réel + test), historique et compteurs vides",
           get("/admin/logs?source=all")["count"] == 0 and get("/admin/history")["count"] == 0
           and get("/admin/clients")["count"] == 0)

# 3. Mauvaise base => refus
size0 = dbsize(0)
bad = run_reset({"REDIS_DB": "0"})
info(f"Avec REDIS_DB=0 : code {bad.returncode} — {bad.stderr.strip().splitlines()[0] if bad.stderr.strip() else ''}")
c5 = check("REDIS_DB=0 → refusé (code 2), base 0 inchangée", bad.returncode == 2 and dbsize(0) == size0)

verdict(c1 and c2 and c3 and c4 and c5)
