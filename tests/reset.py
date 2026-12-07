"""
reset.py — Réinitialisation automatique par TTL.

Scénario :
  1) 35 requêtes  → 30 × 200 puis 5 × 429 (client bloqué)
  2) attente de 61 s SANS rien faire (aucun reset manuel)
  3) nouvelle requête → 200 : Redis a supprimé la clé tout seul grâce au TTL (EXPIRE 60)

Usage : python3 tests/reset.py      (durée ~65 s)
"""

import sys
import time

from common import C, title, info, check, check_server, get_limit, reset_counters, send, color_status, verdict

ROUTE = "/api/products"
N = 35
WAIT = 61

title("TEST RESET — réinitialisation automatique par TTL")
check_server()
reset_counters()
limit = get_limit(ROUTE) or 30

# ---- Phase 1 : dépasser la limite ----
info(f"Phase 1 : {N} requêtes sur {ROUTE} (limite {limit})")
phase1 = [send("GET", ROUTE) for _ in range(N)]
ok1 = sum(1 for r in phase1 if r["status"] == 200)
blocked1 = sum(1 for r in phase1 if r["status"] == 429)
last = phase1[-1]
print(f"  → {C.GREEN}{ok1} × 200{C.RESET}, {C.YELLOW}{blocked1} × 429{C.RESET}  "
      f"(dernière : {color_status(last['status'])}, Retry-After = {last['retry_after']} s)")

# Vérification immédiate : toujours bloqué juste après
still = send("GET", ROUTE)
print(f"  Requête de contrôle immédiate : {color_status(still['status'])}")

# ---- Phase 2 : attente sans intervention ----
info(f"Phase 2 : attente de {WAIT} s (le TTL de la clé Redis expire)...")
for remaining in range(WAIT, 0, -1):
    # \r : réécrit la même ligne (compte à rebours)
    sys.stdout.write(f"\r  {C.GREY}⏳ {remaining:2d} s restantes{C.RESET}   ")
    sys.stdout.flush()
    time.sleep(1)
print()

# ---- Phase 3 : retour à la normale ----
after = send("GET", ROUTE)
info(f"Phase 3 : requête après attente → {color_status(after['status'])}, remaining = {after['remaining']}")

title("RÉCAPITULATIF")
c1 = check(f"Phase 1 : {limit} × 200 puis {N - limit} × 429", ok1 == limit and blocked1 == N - limit)
c2 = check("Toujours bloqué juste après (429)", still["status"] == 429)
c3 = check(f"Après {WAIT} s : requête acceptée (200)", after["status"] == 200)
c4 = check(f"Compteur reparti de zéro (remaining = {limit - 1})",
           after["remaining"] is not None and int(after["remaining"]) == limit - 1)
verdict(c1 and c2 and c3 and c4)
