# Limites connues de Redis Shield — et ce qu'on ferait en production

Ce document liste honnêtement ce qui n'est pas parfait dans le prototype, pourquoi ce choix a été fait,
et comment on le traiterait dans un vrai déploiement. Il est complété au fil des étapes de correction
(voir `docs/audit.md`).

---

## 1. Identification du client par l'adresse IP (`X-Forwarded-For`)

### Le risque

Le rate limiting compte les requêtes **par adresse IP**. Deux sources possibles pour cette IP :

| Source | Qui la fixe ? | Falsifiable ? |
|---|---|---|
| Adresse de la connexion TCP (`req.socket.remoteAddress`) | le système, lors de la connexion | **non** (il faudrait recevoir les réponses) |
| Header HTTP `X-Forwarded-For` | **le client**, librement | **oui**, trivialement |

Si le serveur croyait toujours `X-Forwarded-For`, un attaquant enverrait une IP inventée à chaque
requête (`X-Forwarded-For: 1.2.3.4`, puis `1.2.3.5`…). Chaque requête aurait alors un **compteur
neuf** : la limite serait totalement contournée, et chaque fausse IP créerait une clé Redis de plus.

### Pourquoi ce header existe

Derrière un **reverse proxy** (Nginx, load balancer), toutes les connexions TCP viennent du proxy : sans
ce header, tous les clients partageraient **un seul compteur** (celui du proxy) et seraient bloqués
ensemble. Le proxy ajoute donc l'IP réelle du client à la **fin** de `X-Forwarded-For`. Avec
`trust proxy` configuré sur l'IP du proxy, Express prend la bonne valeur (la dernière ajoutée par un
proxy de confiance), et non celle écrite par le client au début de la liste.

### Ce que fait le projet

- `TRUST_PROXY` est **désactivé par défaut** (`false`) : l'IP utilisée est celle de la connexion TCP.
- `loopback` : header accepté seulement si la connexion vient de la machine elle-même (127.0.0.1 /
  ::1). Activé **uniquement pour les tests** qui simulent plusieurs clients (`multi_clients.py`,
  `frontiere.py`) ; ces tests s'arrêtent avec « TEST IGNORÉ » s'il est désactivé.
- `true` (faire confiance à tout le monde) est **refusé au démarrage**.
- Une valeur qui n'est pas une IP valide (`net.isIP`) est ignorée (protection anti-XSS du dashboard).
- Preuve : `tests/proxy.py` (31 fausses IP → la 31e requête est bloquée quand `TRUST_PROXY=false`).

### Ce qui reste imparfait

- Avec `loopback`, **tout programme local** peut choisir son IP. C'est acceptable sur la VM de
  développement, pas sur un serveur partagé.
- **NAT et réseaux partagés** : tous les utilisateurs d'une même box, d'une entreprise ou d'un réseau
  mobile (CGNAT) partagent une IP publique, donc un compteur. Une limite par IP peut bloquer des
  innocents. C'est une raison d'ajouter la limitation par **clé API** (point 4 de l'audit).
- **IPv6** : chaque abonné dispose en général d'un bloc /64, soit 2⁶⁴ adresses. Un compteur par
  adresse /128 se contourne en changeant d'adresse dans son bloc.

### En production

- `TRUST_PROXY` = **adresse exacte du ou des proxys** (ex. `10.0.0.5`), jamais `true`.
- Le proxy **écrase ou complète** `X-Forwarded-For` (Nginx :
  `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`) et le serveur Node n'est **pas
  joignable directement** (pare-feu), sinon on contourne le proxy.
- En IPv6, limiter par **préfixe /64** plutôt que par adresse.
- Combiner plusieurs dimensions : IP + clé API / compte utilisateur.

---

## 2. Séparation trafic réel / trafic de test (header `X-Traffic-Source`)

- Le classement « test » repose sur un header **écrit par le client** : n'importe qui peut envoyer
  `X-Traffic-Source: test`. Ses requêtes sortent alors des statistiques réelles (`stats:real`).
- **Ce n'est pas une faille de sécurité** : le header ne change **que** le classement dans les
  statistiques. Le compteur de rate limiting est le même (même IP, même route, même limite) : le
  client est bloqué exactement pareil.
- Conséquence possible : un attaquant pourrait masquer ses tentatives dans le dashboard « Réel ».
  Le filtre **Tout** les montre toujours.
- En production, on réserverait la marque « test » à des clients authentifiés (clé API de test, ou
  IP de la machine d'intégration continue) au lieu d'un header libre.

---

## Sections à compléter aux étapes suivantes

- Clé admin transmise dans l'URL pour le flux d'alertes (`/admin/events?key=…`) — point 1
- Utilisateur ACL Redis — point 3
- Plusieurs serveurs Node, Redis Cluster, Sentinel, persistance (RDB / AOF) — étape documentation
- Données personnelles dans le journal (IP), durée de conservation
- Persistance des règles modifiées après un crash
