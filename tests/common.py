"""
common.py — Fonctions partagées par tous les scripts de test Redis Shield.

Chaque script : 1) vérifie que le serveur répond, 2) remet les compteurs à zéro,
3) envoie ses requêtes, 4) affiche un récapitulatif coloré et un verdict
CONFORME / NON CONFORME (code de sortie 0 ou 1).
"""

import json
import os
import sys
import time

import requests

def env(name, default=None):
    """
    Lit une variable : d'abord l'environnement, sinon le fichier .env du projet.
    (Équivalent minimal de dotenv, pour ne pas ajouter de dépendance.)
    """
    if name in os.environ:
        return os.environ[name]
    env_path = os.path.join(os.path.dirname(__file__), "..", ".env")
    try:
        with open(env_path, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    key, value = line.split("=", 1)
                    if key.strip() == name:
                        return value.strip()
    except FileNotFoundError:
        pass
    return default


# ------------------------------------------------------------------
# Mode "dashboard" : quand le serveur lance un scénario (POST /admin/run/:scenario),
# il définit SHIELD_JSON=1. Le script affiche alors, en plus de son texte habituel,
# une dernière ligne "@@SHIELD_JSON@@ {...}" que le serveur lit pour construire la grille.
# ------------------------------------------------------------------
JSON_MODE = os.environ.get("SHIELD_JSON") == "1"
RESULTS = []   # chaque requête envoyée par send() : code HTTP, durée, IP simulée, étiquette
CHECKS = []    # chaque vérification ✔ / ✘ affichée par check()
EXTRA = {}     # données propres à un scénario (ex. comparaison fixe / glissante)

# URL du serveur (modifiable : BASE_URL=http://localhost:3100 python3 tests/normal.py)
BASE_URL = os.environ.get("BASE_URL", "http://localhost:3000")
TIMEOUT = 5  # secondes max par requête HTTP


# ------------------------------------------------------------------
# Couleurs ANSI pour le terminal
# ------------------------------------------------------------------
class C:
    GREEN = "\033[92m"
    RED = "\033[91m"
    YELLOW = "\033[93m"
    CYAN = "\033[96m"
    GREY = "\033[90m"
    BOLD = "\033[1m"
    RESET = "\033[0m"


def title(text):
    print(f"\n{C.BOLD}{C.CYAN}{'=' * 62}\n  {text}\n{'=' * 62}{C.RESET}")


def info(text):
    print(f"{C.CYAN}[i]{C.RESET} {text}")


def warn(text):
    print(f"{C.YELLOW}[!]{C.RESET} {text}")


def color_status(code):
    """Colore un code HTTP : vert = 2xx, jaune = 429, rouge = autre."""
    if code is None:
        return f"{C.RED}ERR{C.RESET}"
    if 200 <= code < 300:
        return f"{C.GREEN}{code}{C.RESET}"
    if code == 429:
        return f"{C.YELLOW}{code}{C.RESET}"
    return f"{C.RED}{code}{C.RESET}"


def check(label, condition):
    """Affiche une ligne de vérification ✔ / ✘ et renvoie le booléen."""
    mark = f"{C.GREEN}✔{C.RESET}" if condition else f"{C.RED}✘{C.RESET}"
    print(f"  {mark} {label}")
    CHECKS.append({"label": label, "ok": bool(condition)})
    return condition


# ------------------------------------------------------------------
# Préparation : serveur joignable, règles, remise à zéro
# ------------------------------------------------------------------
def check_server():
    """Vérifie que le serveur tourne. Arrête le script sinon (code 2)."""
    try:
        r = requests.get(f"{BASE_URL}/admin/health", timeout=TIMEOUT)
    except requests.exceptions.ConnectionError:
        print(f"{C.RED}Serveur injoignable sur {BASE_URL}. Lancez-le avec : npm start{C.RESET}")
        sys.exit(2)
    health = r.json()
    if r.status_code == 200:
        info(f"Serveur OK — Redis connecté — algorithme : {health.get('algorithm')}")
    else:
        warn("Redis est INDISPONIBLE : le serveur est en mode Fail-Open")
    return health


def skip(reason):
    """
    Test IMPOSSIBLE dans la configuration actuelle (ce n'est pas un échec) :
    message clair et code de sortie 3 (0 = conforme, 1 = non conforme, 2 = serveur injoignable).
    """
    print(f"\n{C.BOLD}{C.YELLOW}  ██ TEST IGNORÉ ██{C.RESET} {reason}\n")
    if JSON_MODE:
        print("@@SHIELD_JSON@@ " + json.dumps({"skipped": True, "reason": reason}))
    sys.exit(3)


def require_trust_proxy(health):
    """
    Les tests qui simulent plusieurs IP envoient le header X-Forwarded-For.
    Le serveur ne le prend en compte que si TRUST_PROXY=loopback (désactivé par défaut).
    Sans cela, toutes les requêtes compteraient pour 127.0.0.1 : on arrête proprement.
    """
    if not health.get("trustProxy"):
        skip("X-Forwarded-For est ignoré par le serveur. Mettez TRUST_PROXY=loopback dans .env, "
             "redémarrez le serveur, puis relancez ce test.")


def get_limit(route):
    """Lit la limite actuelle d'une route via GET /admin/rules (rules:routes dans Redis)."""
    try:
        data = requests.get(f"{BASE_URL}/admin/rules", timeout=TIMEOUT).json()
        return data["rules"].get(route, data["defaultLimit"])
    except (requests.exceptions.RequestException, ValueError, KeyError):
        return None


def reset_counters():
    """POST /admin/reset?scope=counters : supprime les compteurs (SCAN + DEL), garde les stats."""
    try:
        r = requests.post(f"{BASE_URL}/admin/reset", params={"scope": "counters"}, timeout=TIMEOUT)
        if r.status_code == 200:
            info(f"Compteurs remis à zéro ({r.json()['countersDeleted']} clé(s) supprimée(s))")
            return True
    except requests.exceptions.RequestException:
        pass
    warn("Impossible de remettre les compteurs à zéro (Redis indisponible ?)")
    return False


# ------------------------------------------------------------------
# Envoi d'une requête avec mesure du temps
# ------------------------------------------------------------------
def send(method, path, headers=None, json=None, tag=None):
    """
    Envoie une requête et renvoie un dictionnaire :
    status, durée (ms), headers utiles. status = None en cas d'erreur réseau.
    tag : étiquette facultative (ex. "fixe" / "glissante") reprise dans le résultat JSON.
    La requête est aussi mémorisée dans RESULTS (list.append est sûr entre threads).
    """
    ip = (headers or {}).get("X-Forwarded-For", "127.0.0.1")
    res = _send(method, path, headers, json)
    RESULTS.append({"status": res["status"], "ms": round(res["ms"], 1), "ip": ip,
                    "failOpen": res["fail_open"], "tag": tag})
    return res


# Toutes les requêtes des scripts de test portent ce header : le serveur les compte dans
# stats:test / log:test, et les statistiques du trafic RÉEL (stats:real) restent propres.
TEST_HEADERS = {"X-Traffic-Source": "test"}


def _send(method, path, headers=None, json=None):
    start = time.perf_counter()
    try:
        # {**TEST_HEADERS, **headers} : on ajoute le marquage aux headers propres au test (X-Forwarded-For…)
        r = requests.request(method, f"{BASE_URL}{path}", headers={**TEST_HEADERS, **(headers or {})},
                             json=json, timeout=TIMEOUT)
        elapsed = (time.perf_counter() - start) * 1000
        return {
            "status": r.status_code,
            "ms": elapsed,
            "remaining": r.headers.get("X-RateLimit-Remaining"),
            "reset": r.headers.get("X-RateLimit-Reset"),
            "retry_after": r.headers.get("Retry-After"),
            "fail_open": r.headers.get("X-RateLimit-Status") == "fail-open",
        }
    except requests.exceptions.RequestException as e:
        elapsed = (time.perf_counter() - start) * 1000
        return {"status": None, "ms": elapsed, "error": str(e), "fail_open": False,
                "remaining": None, "reset": None, "retry_after": None}


# ------------------------------------------------------------------
# Verdict final
# ------------------------------------------------------------------
def json_summary(conform):
    """Résumé lu par le serveur en mode dashboard (nombre de 200 / 429, temps moyen, verdict...)."""
    statuses = [r["status"] for r in RESULTS]
    counts = {}
    for s in statuses:
        key = str(s) if s is not None else "erreur"
        counts[key] = counts.get(key, 0) + 1
    times = [r["ms"] for r in RESULTS]
    return {
        "conform": bool(conform),
        "total": len(RESULTS),
        "ok": statuses.count(200),
        "blocked": statuses.count(429),
        "counts": counts,
        "avgMs": round(sum(times) / len(times), 1) if times else 0,
        "requests": RESULTS,
        "checks": CHECKS,
        "extra": EXTRA,
    }


def verdict(conform, note=""):
    """Affiche CONFORME / NON CONFORME et termine le script (code 0 ou 1)."""
    if JSON_MODE:
        print("@@SHIELD_JSON@@ " + json.dumps(json_summary(conform)))
    if conform:
        print(f"\n{C.BOLD}{C.GREEN}  ██ VERDICT : CONFORME ██{C.RESET} {note}\n")
        sys.exit(0)
    print(f"\n{C.BOLD}{C.RED}  ██ VERDICT : NON CONFORME ██{C.RESET} {note}\n")
    sys.exit(1)
