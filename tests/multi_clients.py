"""
multi_clients.py — Plusieurs clients : chaque adresse IP a son propre compteur.

On simule 3 clients grâce au header X-Forwarded-For. Le serveur ne l'accepte que si
TRUST_PROXY=loopback dans .env (désactivé par défaut) ; sinon le test est IGNORÉ (code 3) :
  - 10.0.0.1 : client abusif, 40 requêtes → 30 × 200 + 10 × 429
  - 10.0.0.2 : client normal, 10 requêtes → 10 × 200
  - 10.0.0.3 : client normal, 10 requêtes → 10 × 200
Les 3 clients envoient EN MÊME TEMPS (ThreadPoolExecutor) : le blocage de
10.0.0.1 ne doit pas pénaliser les deux autres.

Usage : python3 tests/multi_clients.py
"""

from concurrent.futures import ThreadPoolExecutor

import requests

from common import (BASE_URL, TIMEOUT, C, title, info, check, check_server, require_trust_proxy,
                    get_limit, reset_counters, send, verdict)

ROUTE = "/api/products"
CLIENTS = {"10.0.0.1": 40, "10.0.0.2": 10, "10.0.0.3": 10}

title("TEST MULTI-CLIENTS — 3 adresses IP distinctes")
require_trust_proxy(check_server())
reset_counters()
limit = get_limit(ROUTE) or 30


def run_client(ip, count):
    """Envoie `count` requêtes en se faisant passer pour l'IP `ip`."""
    headers = {"X-Forwarded-For": ip}
    return ip, [send("GET", ROUTE, headers=headers) for _ in range(count)]


# Les 3 clients tournent en parallèle (1 thread par client)
with ThreadPoolExecutor(max_workers=len(CLIENTS)) as executor:
    results = dict(executor.map(lambda item: run_client(*item), CLIENTS.items()))

title("RÉCAPITULATIF")
print(f"  {'IP':<12} {'envoyées':>9} {'200':>6} {'429':>6}   attendu")
all_ok = True
for ip, count in CLIENTS.items():
    res = results[ip]
    ok = sum(1 for r in res if r["status"] == 200)
    blocked = sum(1 for r in res if r["status"] == 429)
    exp_ok = min(count, limit)
    exp_blocked = max(0, count - limit)
    good = ok == exp_ok and blocked == exp_blocked
    all_ok &= good
    mark = f"{C.GREEN}✔{C.RESET}" if good else f"{C.RED}✘{C.RESET}"
    print(f"  {ip:<12} {count:>9} {C.GREEN}{ok:>6}{C.RESET} {C.YELLOW}{blocked:>6}{C.RESET}   "
          f"{exp_ok} × 200 + {exp_blocked} × 429  {mark}")

# Vérification côté Redis via /admin/clients : une clé par IP
data = requests.get(f"{BASE_URL}/admin/clients", timeout=TIMEOUT).json()
ips_in_redis = {c["ip"] for c in data["clients"] if c["route"] == ROUTE}
info(f"IP suivies dans Redis pour {ROUTE} : {', '.join(sorted(ips_in_redis))}")

print()
c1 = check("Chaque IP obtient le bon nombre de 200 / 429", all_ok)
c2 = check("Les clients normaux ne sont jamais bloqués",
           all(r["status"] == 200 for ip in ("10.0.0.2", "10.0.0.3") for r in results[ip]))
c3 = check("Redis contient un compteur distinct par IP", set(CLIENTS) <= ips_in_redis)
verdict(c1 and c2 and c3)
