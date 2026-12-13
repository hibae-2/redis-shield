"""
proxy.py — Le header X-Forwarded-For ne doit PAS permettre de contourner la limite.

Ce test lance lui-même des serveurs Redis Shield temporaires (ports 3101 et 3102,
même Redis, base 1) avec différentes valeurs de TRUST_PROXY :

  1) TRUST_PROXY=false (valeur par défaut)
     31 requêtes, chacune avec une FAUSSE IP différente (10.9.0.1, 10.9.0.2…).
     Attendu : le header est ignoré, tout compte pour 127.0.0.1 → la 31e est bloquée (429).
  2) TRUST_PROXY=loopback
     Même envoi. Attendu : chaque fausse IP a son propre compteur → 31 × 200.
     (C'est pourquoi on ne l'active que pour les tests multi-clients.)
  3) TRUST_PROXY=true
     Attendu : le serveur REFUSE de démarrer (sinon n'importe qui choisirait son IP).

Usage : python3 tests/proxy.py      (durée ~10 s, ne touche pas au serveur du port 3000)
"""

import os
import subprocess
import time

import requests

import common
from common import C, title, info, check, reset_counters, get_limit, send, verdict

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
ROUTE = "/api/products"


def start_server(port, trust_proxy):
    """Lance `node src/server.js` avec un PORT et un TRUST_PROXY donnés (les autres réglages viennent du .env)."""
    env = {**os.environ, "PORT": str(port), "TRUST_PROXY": trust_proxy}
    return subprocess.Popen(["node", "src/server.js"], cwd=ROOT, env=env,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)


def wait_ready(port, timeout=6):
    """Attend que /admin/health réponde 200 (serveur démarré ET Redis connecté)."""
    end = time.time() + timeout
    while time.time() < end:
        try:
            if requests.get(f"http://127.0.0.1:{port}/admin/health", timeout=1).status_code == 200:
                return True
        except requests.exceptions.RequestException:
            pass
        time.sleep(0.2)
    return False


def spoof_run(port):
    """Envoie limite + 1 requêtes, chacune avec une fausse IP différente. Renvoie (codes, IP vues par Redis)."""
    common.BASE_URL = f"http://127.0.0.1:{port}"  # les fonctions de common.py visent ce serveur
    reset_counters()
    limit = get_limit(ROUTE) or 30
    statuses = [send("GET", ROUTE, headers={"X-Forwarded-For": f"10.9.0.{i}"})["status"]
                for i in range(1, limit + 2)]
    clients = requests.get(f"{common.BASE_URL}/admin/clients", timeout=5).json()["clients"]
    ips = {c["ip"] for c in clients if c["route"] == ROUTE}
    reset_counters()  # nettoyage : supprime les compteurs créés par le test
    return limit, statuses, ips


title("TEST PROXY — X-Forwarded-For ne doit pas contourner la limite")
results = {}
for port, value in ((3101, "false"), (3102, "loopback")):
    proc = start_server(port, value)
    try:
        if not wait_ready(port):
            print(f"{C.RED}Le serveur temporaire (port {port}) n'a pas démarré. Redis est-il lancé ?{C.RESET}")
            raise SystemExit(2)
        limit, statuses, ips = spoof_run(port)
        results[value] = (limit, statuses, ips)
        info(f"TRUST_PROXY={value:<8} → {statuses.count(200)} × 200, {statuses.count(429)} × 429 ; "
             f"IP enregistrées dans Redis : {', '.join(sorted(ips)) if len(ips) <= 3 else f'{len(ips)} IP différentes'}")
    finally:
        proc.terminate()
        proc.wait(timeout=5)

# Cas 3 : TRUST_PROXY=true doit empêcher le démarrage
proc = start_server(3103, "true")
try:
    output, _ = proc.communicate(timeout=6)
    refused = proc.returncode != 0
except subprocess.TimeoutExpired:
    proc.kill()
    output, refused = "", False
info(f"TRUST_PROXY=true     → {'démarrage refusé' if refused else 'le serveur a démarré !'}")

title("RÉCAPITULATIF")
limit, st_false, ips_false = results["false"]
_, st_loop, ips_loop = results["loopback"]
c1 = check(f"false : fausses IP ignorées, la requête n° {limit + 1} est bloquée (429)",
           st_false[:limit].count(200) == limit and st_false[limit] == 429)
c2 = check("false : un seul compteur dans Redis, pour 127.0.0.1", ips_false == {"127.0.0.1"})
c3 = check(f"loopback : chaque fausse IP a son compteur ({limit + 1} × 200)", st_loop.count(200) == limit + 1)
c4 = check("true : le serveur refuse de démarrer, avec un message explicite",
           refused and "TRUST_PROXY=true est refusé" in output)
verdict(c1 and c2 and c3 and c4)
