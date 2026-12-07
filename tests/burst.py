"""
burst.py — Rafale : 100 requêtes envoyées en parallèle sur /api/products.

Attendu : 30 × HTTP 200 puis 70 × HTTP 429 (limite 30 / minute), affichage du temps moyen.

Options :
  --workers N   nombre de requêtes simultanées (défaut : 10 threads)
  --delay S     envoie les requêtes UNE PAR UNE avec S secondes d'écart.
                Sert au test de panne (étape 10) : laisse le temps d'arrêter Redis
                pendant le test, ex. --delay 0.1 => 100 requêtes en ~10 s.

Usage : python3 tests/burst.py   |   python3 tests/burst.py --delay 0.1
"""

import argparse
import time
from concurrent.futures import ThreadPoolExecutor

from common import C, title, info, warn, check, check_server, get_limit, reset_counters, send, verdict

ROUTE = "/api/products"
N = 100

parser = argparse.ArgumentParser(description="Test de rafale Redis Shield")
parser.add_argument("--workers", type=int, default=10, help="requêtes simultanées (défaut 10)")
parser.add_argument("--delay", type=float, default=0.0, help="délai entre requêtes, mode séquentiel (défaut 0)")
args = parser.parse_args()

title(f"TEST BURST — {N} requêtes sur {ROUTE}")
check_server()
reset_counters()
limit = get_limit(ROUTE) or 30
info(f"Limite actuelle : {limit} — attendu : {limit} × 200 et {N - limit} × 429")

start = time.perf_counter()
if args.delay > 0:
    # Mode séquentiel lent (test de panne)
    info(f"Mode séquentiel : 1 requête toutes les {args.delay} s (~{N * args.delay:.0f} s au total)")
    results = []
    for i in range(N):
        results.append(send("GET", ROUTE))
        time.sleep(args.delay)
else:
    # Mode rafale : ThreadPoolExecutor envoie les requêtes en parallèle (args.workers threads).
    # executor.map renvoie les résultats dans l'ordre d'envoi.
    info(f"Mode rafale : {args.workers} requêtes simultanées")
    with ThreadPoolExecutor(max_workers=args.workers) as executor:
        results = list(executor.map(lambda _: send("GET", ROUTE), range(N)))
total_s = time.perf_counter() - start

# ---- Comptage ----
fail_open = sum(1 for r in results if r["fail_open"])
ok = sum(1 for r in results if r["status"] == 200 and not r["fail_open"])
blocked = sum(1 for r in results if r["status"] == 429)
errors = sum(1 for r in results if r["status"] not in (200, 429))
times = [r["ms"] for r in results]

# Séquence compacte des codes : "." = 200, "x" = 429, "o" = 200 en Fail-Open, "E" = erreur
symbols = "".join(
    f"{C.CYAN}o{C.RESET}" if r["fail_open"]
    else f"{C.GREEN}.{C.RESET}" if r["status"] == 200
    else f"{C.YELLOW}x{C.RESET}" if r["status"] == 429
    else f"{C.RED}E{C.RESET}"
    for r in results
)

title("RÉCAPITULATIF")
print(f"  Séquence  : {symbols}")
print(f"  {C.GREY}(. = 200   x = 429   o = 200 en Fail-Open   E = erreur){C.RESET}")
print(f"  Requêtes envoyées       : {N} en {total_s:.2f} s ({N / total_s:.0f} req/s)")
print(f"  {C.GREEN}Acceptées (200)         : {ok}{C.RESET}")
print(f"  {C.YELLOW}Bloquées (429)          : {blocked}{C.RESET}")
if fail_open:
    print(f"  {C.CYAN}Acceptées en Fail-Open  : {fail_open}{C.RESET}")
print(f"  {C.RED}Erreurs (autres codes)  : {errors}{C.RESET}")
print(f"  Temps de réponse        : moyen {sum(times) / N:.1f} ms — min {min(times):.1f} ms — max {max(times):.1f} ms")
retry = next((r["retry_after"] for r in results if r["status"] == 429), None)
if retry:
    print(f"  Retry-After (1er 429)   : {retry} s")

# ---- Verdict ----
if fail_open:
    # Test de panne : Redis a été coupé pendant le test.
    # Conforme si AUCUNE requête n'a échoué (l'API est restée disponible).
    warn(f"{fail_open} requête(s) servie(s) en Fail-Open : Redis était indisponible pendant le test")
    c1 = check("Aucune erreur pendant la panne (API toujours disponible)", errors == 0)
    c2 = check("Le Fail-Open a bien été déclenché", fail_open > 0)
    verdict(c1 and c2, "(mode Fail-Open)")
else:
    c1 = check(f"{limit} requêtes acceptées", ok == limit)
    c2 = check(f"{N - limit} requêtes bloquées en 429", blocked == N - limit)
    c3 = check("Aucune erreur", errors == 0)
    c4 = check("Header Retry-After présent sur les 429", retry is not None)
    verdict(c1 and c2 and c3 and c4)
