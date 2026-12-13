"""
donnees_dashboard.py — Les chiffres du dashboard sont-ils exacts ?

Vérifie, en passant uniquement par l'API d'administration :
  1. Réinitialiser les statistiques => total = 0 et "since" = une date ISO récente (stats:global)
  2. 7 requêtes envoyées           => total = 7 exactement, et le journal (log:requests) en contient 7
  3. Graphique 1 / 5 / 15 min      => 60 barres, dont la somme vaut 7 ; range=42 refusé (400)
  4. Historique (Stream tests:runs) => GET /admin/history renvoie des entrées triées de la plus récente
     à la plus ancienne, avec des dates ISO

ATTENTION : ce test remet les statistiques de session à zéro (pas l'historique des tests).
Usage : python3 tests/donnees_dashboard.py
"""

from datetime import datetime, timezone

import requests

from common import BASE_URL, title, info, check, check_server, reset_counters, send, verdict

N = 7

title("TEST DONNÉES DU DASHBOARD — statistiques de session, graphique, historique")
check_server()
reset_counters()


def get(path):
    return requests.get(f"{BASE_URL}{path}", timeout=5)


def parse_iso(value):
    # "2026-12-13T19:41:22.154Z" → datetime (le "Z" = UTC)
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


# 1. Nouvelle session de statistiques
reset = requests.post(f"{BASE_URL}/admin/reset?scope=stats", timeout=5).json()
stats = get("/admin/stats").json()
info(f"Après réinitialisation : {stats}")
age = (datetime.now(timezone.utc) - parse_iso(stats["since"])).total_seconds() if stats.get("since") else 999
c1 = check("Statistiques à zéro et « since » = maintenant (ISO UTC)",
           stats["total"] == 0 and stats["since"] == reset["since"] and abs(age) < 5)

# 2. N requêtes réelles => les compteurs et le journal doivent valoir exactement N
for _ in range(N):
    send("GET", "/api/products")
stats = get("/admin/stats").json()
logs = get("/admin/logs").json()
info(f"Après {N} requêtes : total={stats['total']} allowed={stats['allowed']} journal={logs['count']}")
c2 = check(f"stats:global total = {N} et allowed = {N}", stats["total"] == N and stats["allowed"] == N)
c3 = check(f"Journal log:requests = {N} entrées", logs["count"] == N)
c4 = check("Le « since » ne change pas pendant la session (HSETNX)", stats["since"] == reset["since"])

# 3. Graphique : 60 barres pour chaque plage, total = N
ok_ranges = True
for rng in (60, 300, 900):
    t = get(f"/admin/timeline?range={rng}").json()
    total = sum(p["allowed"] + p["blocked"] for p in t["points"])
    info(f"Graphique {rng // 60} min : {len(t['points'])} barres de {t['bucketSeconds']} s, {total} requête(s)")
    ok_ranges = ok_ranges and len(t["points"]) == 60 and total == N and t["bucketSeconds"] == rng // 60
c5 = check("Graphique 1 / 5 / 15 min : 60 barres, somme = nombre de requêtes", ok_ranges)
c6 = check("Plage invalide refusée (range=42 → 400)", get("/admin/timeline?range=42").status_code == 400)

# 4. Historique : Stream tests:runs lu par XREVRANGE
history = get("/admin/history").json()
dates = [parse_iso(r["at"]) for r in history["runs"]]
info(f"Historique : {history['count']} test(s) dans {history['key']}")
c7 = check("Historique trié du plus récent au plus ancien, dates ISO",
           history["key"] == "tests:runs" and dates == sorted(dates, reverse=True))

verdict(c1 and c2 and c3 and c4 and c5 and c6 and c7)
