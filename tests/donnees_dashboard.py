"""
donnees_dashboard.py — Les chiffres du dashboard sont-ils exacts ?

Vérifie, en passant uniquement par l'API d'administration, sur le trafic de TEST :
  1. Réinitialiser les stats de test => test.total = 0 et "since" = une date ISO récente (stats:test)
  2. 7 requêtes marquées « test »    => test.total = 7, journal de test (log:test) = 7,
                                        et les statistiques RÉELLES (stats:real) n'ont pas bougé
  3. Graphique 1 / 5 / 15 min        => 60 barres, dont la somme (source=test) vaut 7 ; range=42 → 400
  4. Historique (Stream tests:runs)  => entrées triées de la plus récente à la plus ancienne

Ne touche JAMAIS aux statistiques réelles (reset avec scope=test uniquement).
Usage : python3 tests/donnees_dashboard.py
"""

from datetime import datetime, timezone

import requests

from common import BASE_URL, title, info, check, check_server, reset_counters, send, verdict

N = 7

title("TEST DONNÉES DU DASHBOARD — trafic de test séparé, graphique, historique")
check_server()
reset_counters()


def get(path):
    return requests.get(f"{BASE_URL}{path}", timeout=5)


def parse_iso(value):
    # "2026-12-13T19:41:22.154Z" → datetime (le "Z" = UTC)
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


# 1. Nouvelle session de statistiques DE TEST (le trafic réel est conservé)
real_before = get("/admin/stats").json()["real"]
reset = requests.post(f"{BASE_URL}/admin/reset?scope=test", timeout=5).json()
stats = get("/admin/stats").json()["test"]
info(f"Après réinitialisation : {stats}")
age = (datetime.now(timezone.utc) - parse_iso(stats["since"])).total_seconds() if stats.get("since") else 999
c1 = check("Statistiques de test à zéro et « since » = maintenant (ISO UTC)",
           stats["total"] == 0 and stats["since"] == reset["since"] and abs(age) < 5)

# 2. N requêtes (send() ajoute X-Traffic-Source: test) => test = N exactement, réel inchangé
for _ in range(N):
    send("GET", "/api/products")
all_stats = get("/admin/stats").json()
stats = all_stats["test"]
logs = get("/admin/logs?source=test").json()
info(f"Après {N} requêtes : test.total={stats['total']} test.allowed={stats['allowed']} journal test={logs['count']}")
info(f"Trafic réel avant / après : {real_before['total']} / {all_stats['real']['total']}")
c2 = check(f"stats:test total = {N} et allowed = {N}, stats:real inchangé",
           stats["total"] == N and stats["allowed"] == N and all_stats["real"]["total"] == real_before["total"])
c3 = check(f"Journal log:test = {N} entrées, toutes marquées « test »",
           logs["count"] == N and all(e["source"] == "test" for e in logs["entries"]))
c4 = check("Le « since » ne change pas pendant la session (HSETNX)", stats["since"] == reset["since"])

# 3. Graphique : 60 barres pour chaque plage, total = N
ok_ranges = True
for rng in (60, 300, 900):
    t = get(f"/admin/timeline?range={rng}&source=test").json()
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
