"""
normal.py — Trafic normal : 20 requêtes, toutes doivent être acceptées.

Attendu : 20 × HTTP 200 (20 < limite de 30), X-RateLimit-Remaining qui descend de 29 à 10.
Usage : python3 tests/normal.py
"""

from common import C, title, info, check, check_server, get_limit, reset_counters, send, color_status, verdict

ROUTE = "/api/products"
N = 20

title(f"TEST NORMAL — {N} requêtes sur {ROUTE}")
check_server()
reset_counters()
limit = get_limit(ROUTE)
info(f"Limite actuelle de {ROUTE} : {limit} requêtes / fenêtre")

results = []
for i in range(1, N + 1):
    res = send("GET", ROUTE)
    results.append(res)
    print(f"  #{i:02d}  {color_status(res['status'])}  remaining={res['remaining']}  {res['ms']:.1f} ms")

# ---- Récapitulatif ----
ok = sum(1 for r in results if r["status"] == 200)
remainings = [int(r["remaining"]) for r in results if r["remaining"] is not None]
avg = sum(r["ms"] for r in results) / len(results)

title("RÉCAPITULATIF")
print(f"  Requêtes envoyées : {N}")
print(f"  {C.GREEN}Acceptées (200)   : {ok}{C.RESET}")
print(f"  Temps moyen       : {avg:.1f} ms")

c1 = check(f"{N} réponses 200 sur {N}", ok == N)
# Remaining doit diminuer de 1 à chaque requête : 29, 28, ..., 10
expected_remaining = [limit - i for i in range(1, N + 1)] if limit else []
c2 = check("X-RateLimit-Remaining décroît de 1 à chaque requête", remainings == expected_remaining)

verdict(c1 and c2)
