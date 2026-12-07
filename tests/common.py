"""
common.py — Fonctions partagées par tous les scripts de test Redis Shield.

Chaque script : 1) vérifie que le serveur répond, 2) remet les compteurs à zéro,
3) envoie ses requêtes, 4) affiche un récapitulatif coloré et un verdict
CONFORME / NON CONFORME (code de sortie 0 ou 1).
"""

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
def send(method, path, headers=None, json=None):
    """
    Envoie une requête et renvoie un dictionnaire :
    status, durée (ms), headers utiles. status = None en cas d'erreur réseau.
    """
    start = time.perf_counter()
    try:
        r = requests.request(method, f"{BASE_URL}{path}", headers=headers, json=json, timeout=TIMEOUT)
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
def verdict(conform, note=""):
    """Affiche CONFORME / NON CONFORME et termine le script (code 0 ou 1)."""
    if conform:
        print(f"\n{C.BOLD}{C.GREEN}  ██ VERDICT : CONFORME ██{C.RESET} {note}\n")
        sys.exit(0)
    print(f"\n{C.BOLD}{C.RED}  ██ VERDICT : NON CONFORME ██{C.RESET} {note}\n")
    sys.exit(1)
