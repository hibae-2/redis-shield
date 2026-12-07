"""
bruteforce.py — Attaque par force brute sur /api/login.

Un attaquant essaie une liste de mots de passe fictifs pour le compte "demo".
Règle : /api/login limité à 5 tentatives / minute (rules:routes).
Attendu :
  - tentatives 1 à 5 → 401 (mot de passe faux, mais la requête atteint l'API)
  - tentative 6 et suivantes → 429 (bloqué AVANT même de vérifier le mot de passe)
  - même le BON mot de passe est refusé en 429 une fois le client bloqué

Usage : python3 tests/bruteforce.py
"""

from common import env, C, title, info, check, check_server, get_limit, reset_counters, send, color_status, verdict

ROUTE = "/api/login"
USERNAME = "demo"
# Dictionnaire de mots de passe fictifs (tous faux)
PASSWORDS = ["123456", "password", "azerty", "admin", "qwerty", "letmein", "soleil", "motdepasse"]
# Le "bon" mot de passe, lu dans .env (jamais écrit en dur) ; utilisé pour la tentative finale
REAL_PASSWORD = env("DEMO_PASSWORD")

title(f"TEST BRUTE FORCE — {ROUTE}")
check_server()
reset_counters()
limit = get_limit(ROUTE) or 5
info(f"Limite de {ROUTE} : {limit} tentatives / fenêtre")

attempts = []
for i, pwd in enumerate(PASSWORDS, start=1):
    res = send("POST", ROUTE, json={"username": USERNAME, "password": pwd})
    attempts.append(res)
    extra = f"Retry-After = {res['retry_after']} s" if res["status"] == 429 else ""
    print(f"  Tentative {i:2d}  mot de passe = {pwd:<11} → {color_status(res['status'])}  {extra}")

# Dernière tentative avec le bon mot de passe (si fourni via DEMO_PASSWORD)
final = None
if REAL_PASSWORD:
    final = send("POST", ROUTE, json={"username": USERNAME, "password": REAL_PASSWORD})
    print(f"  Tentative {len(PASSWORDS) + 1:2d}  {C.BOLD}BON mot de passe{C.RESET}  → {color_status(final['status'])}")
else:
    info("DEMO_PASSWORD non défini : tentative avec le bon mot de passe ignorée")

title("RÉCAPITULATIF")
first_429 = next((i for i, r in enumerate(attempts, start=1) if r["status"] == 429), None)
print(f"  Première tentative bloquée : n° {first_429}")
c1 = check(f"Tentatives 1 à {limit} : 401 (identifiants incorrects)",
           all(r["status"] == 401 for r in attempts[:limit]))
c2 = check(f"Bloqué à la tentative n° {limit + 1} (429)", first_429 == limit + 1)
c3 = check("Toutes les tentatives suivantes sont bloquées",
           all(r["status"] == 429 for r in attempts[limit:]))
conform = c1 and c2 and c3
if final is not None:
    conform &= check("Même le bon mot de passe est refusé (429) pendant le blocage", final["status"] == 429)
verdict(conform)
