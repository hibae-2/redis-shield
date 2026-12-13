"""
frontiere.py — Effet de frontière : fenêtre fixe contre fenêtre glissante.

Le défaut connu de la fenêtre fixe : un client peut envoyer `limite` requêtes juste
AVANT la fin de la fenêtre, puis `limite` requêtes juste APRÈS (le compteur repart
de 0 d'un coup). Il obtient ainsi presque 2 × la limite en quelques secondes.
La fenêtre glissante compte les 60 DERNIÈRES secondes à tout instant : impossible.

Les deux algorithmes sont testés EN MÊME TEMPS sur /api/data, avec deux IP simulées
(X-Forwarded-For, accepté seulement si TRUST_PROXY=loopback) pour avoir des compteurs séparés :
  - 10.0.9.1 → fenêtre fixe       (clé ratelimit:ip:10.0.9.1:/api/data)
  - 10.0.9.2 → fenêtre glissante  (clé slidingwindow:ip:10.0.9.2:/api/data)
L'algorithme actif est basculé (PUT /admin/algorithm) avant chaque paquet, puis
remis à sa valeur d'origine à la fin.

Déroulement (limite L = 30, fenêtre 60 s) :
  t = 0 s    1 requête par client          (démarre la fenêtre)
  t ≈ 57 s   L - 1 requêtes par client     (juste avant la fin de la fenêtre fixe)
  t ≈ 61 s   L requêtes par client         (juste après)
Attendu sur les ~4 dernières secondes : fixe ≈ 2L - 1 acceptées, glissante = L.

Usage : python3 tests/frontiere.py      (durée ~62 s)
"""

import sys
import time

import requests

from common import (BASE_URL, TIMEOUT, EXTRA, C, title, info, warn, check, check_server,
                    require_trust_proxy, get_limit, reset_counters, send, verdict)

ROUTE = "/api/data"
CLIENTS = {"fixed": "10.0.9.1", "sliding": "10.0.9.2"}
LABELS = {"fixed": "fixe", "sliding": "glissante"}


def set_algorithm(name):
    """PUT /admin/algorithm : change l'algorithme actif du serveur."""
    requests.put(f"{BASE_URL}/admin/algorithm", json={"algorithm": name}, timeout=TIMEOUT)


def batch(algo, n):
    """Envoie n requêtes pour l'algorithme `algo` (avec l'IP qui lui est réservée)."""
    set_algorithm(algo)
    headers = {"X-Forwarded-For": CLIENTS[algo]}
    return [send("GET", ROUTE, headers=headers, tag=LABELS[algo]) for _ in range(n)]


def countdown(seconds, text):
    """Attente avec compte à rebours sur une seule ligne."""
    end = time.time() + seconds
    while (left := end - time.time()) > 0:
        sys.stdout.write(f"\r  {C.GREY}⏳ {text} : {left:4.1f} s{C.RESET}   ")
        sys.stdout.flush()
        time.sleep(min(0.5, left))
    print()


def accepted(results):
    return sum(1 for r in results if r["status"] == 200)


title(f"TEST FRONTIÈRE — fenêtre fixe vs glissante sur {ROUTE}")
require_trust_proxy(check_server())
original_algo = requests.get(f"{BASE_URL}/admin/algorithm", timeout=TIMEOUT).json()["algorithm"]
reset_counters()
limit = get_limit(ROUTE) or 30
info(f"Limite de {ROUTE} : {limit} — IP fixe {CLIENTS['fixed']}, IP glissante {CLIENTS['sliding']}")

try:
    # ---- Paquet 1 : une requête par client, démarre la fenêtre ----
    p1 = {algo: batch(algo, 1) for algo in CLIENTS}
    window = int(p1["fixed"][0]["reset"] or 60)
    info(f"Paquet 1 : 1 requête par client (fenêtre de {window} s démarrée)")

    # ---- Attente jusqu'à ~3 s avant la fin de la fenêtre fixe ----
    countdown(window - 3, "attente de la fin de la fenêtre fixe")

    # ---- Paquet 2 : limite - 1 requêtes, juste AVANT la frontière ----
    span_start = time.time()
    p2 = {algo: batch(algo, limit - 1) for algo in CLIENTS}
    info(f"Paquet 2 : {limit - 1} requêtes par client juste avant la frontière")

    # Le dernier X-RateLimit-Reset de la fenêtre fixe dit quand la clé expire
    ttl_left = int(p2["fixed"][-1]["reset"] or 3)
    countdown(ttl_left + 1, "passage de la frontière (expiration de la clé fixe)")

    # ---- Paquet 3 : limite requêtes, juste APRÈS la frontière ----
    p3 = {algo: batch(algo, limit) for algo in CLIENTS}
    span = time.time() - span_start
    info(f"Paquet 3 : {limit} requêtes par client juste après la frontière")
finally:
    # Toujours remettre l'algorithme d'origine, même si le test est interrompu
    set_algorithm(original_algo)
    info(f"Algorithme d'origine rétabli : {original_algo}")

# ---- Récapitulatif ----
title("RÉCAPITULATIF")
print(f"  Sur les {span:.1f} dernières secondes ({2 * limit - 1} requêtes envoyées par client) :")
summary = {}
for algo in CLIENTS:
    in_span = accepted(p2[algo]) + accepted(p3[algo])
    total = accepted(p1[algo]) + in_span
    summary[algo] = {"ip": CLIENTS[algo], "acceptedInSpan": in_span, "sentInSpan": 2 * limit - 1,
                     "acceptedTotal": total, "sentTotal": 2 * limit}
    color = C.RED if in_span > limit else C.GREEN
    print(f"  {LABELS[algo]:<10} : {color}{in_span:3d} acceptées{C.RESET} (limite {limit})")

EXTRA.update({"limit": limit, "window": window, "spanSeconds": round(span, 1), **summary})

c1 = check(f"Fenêtre fixe : plus de {limit} requêtes acceptées en {span:.0f} s (défaut démontré)",
           summary["fixed"]["acceptedInSpan"] > limit)
c2 = check(f"Fenêtre glissante : jamais plus de {limit} requêtes sur la même période",
           summary["sliding"]["acceptedInSpan"] <= limit)
if not c1:
    warn("La fenêtre fixe n'a pas laissé passer le pic : vérifier le minutage")
verdict(c1 and c2)
