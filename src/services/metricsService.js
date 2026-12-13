// ============================================================
// metricsService.js — Statistiques et gestion des compteurs clients
// ============================================================
// Clés Redis utilisées :
//   stats:global                 (Hash)   total / allowed / blocked
//   ratelimit:ip:<ip>:<route>      (String)     compteurs de la fenêtre fixe (lecture/suppression)
//   slidingwindow:ip:<ip>:<route>  (Sorted Set) requêtes de la fenêtre glissante (lecture/suppression)
//   stats:global                 champ "since" : début de la session de statistiques (ISO 8601, UTC)
//   stats:sec:<seconde>          (Hash)   allowed / blocked pendant UNE seconde (graphique, TTL 16 min)

const { redis } = require('../redisClient');
const { getAllRules, DEFAULT_LIMIT } = require('./rulesService');

const STATS_KEY = 'stats:global';
// Préfixes des clés des deux algorithmes
const COUNTER_PREFIX = 'ratelimit:ip:'; // fenêtre fixe  (String)
const SLIDING_PREFIX = 'slidingwindow:ip:'; // fenêtre glissante (Sorted Set)
const COUNTER_PATTERN = `${COUNTER_PREFIX}*`;
const SLIDING_PATTERN = `${SLIDING_PREFIX}*`;
const WINDOW_MS = (Number(process.env.RATE_LIMIT_WINDOW) || 60) * 1000;

// Statistiques par seconde pour le graphique temps réel :
// une petite clé Hash par seconde, ex. stats:sec:1796673430 → { allowed: 12, blocked: 3 }
const TIMELINE_PREFIX = 'stats:sec:';
// TTL de 16 min : le graphique peut afficher jusqu'à 15 min ; la minute de marge évite qu'une
// seconde disparaisse pendant qu'on la lit.
const TIMELINE_TTL = 960;
// Plages proposées par le graphique (en secondes) : 1 min, 5 min, 15 min
const TIMELINE_RANGES = [60, 300, 900];

/** Heure actuelle au format ISO 8601 en UTC, ex. "2026-12-13T19:37:23.512Z" (le "Z" = fuseau UTC). */
const nowIso = () => new Date().toISOString();

/**
 * Enregistre une requête dans les statistiques globales ET dans la seconde en cours.
 * MULTI ... EXEC : les commandes sont envoyées ensemble et exécutées
 * d'un bloc (transaction) => "total" et "allowed/blocked" restent cohérents.
 * Renvoie la liste des commandes et de leurs réponses (pour l'inspecteur Redis).
 */
async function recordRequest(allowed) {
  const field = allowed ? 'allowed' : 'blocked';
  const secKey = `${TIMELINE_PREFIX}${Math.floor(Date.now() / 1000)}`;
  const results = await redis
    .multi()
    // HINCRBY : ajoute 1 à un champ du Hash (créé à 0 s'il n'existe pas). Atomique.
    .hincrby(STATS_KEY, 'total', 1)
    .hincrby(STATS_KEY, field, 1)
    // Compteur de la seconde courante (graphique "requêtes par seconde")
    .hincrby(secKey, field, 1)
    // EXPIRE : la clé de cette seconde disparaît seule après 16 min (pas de nettoyage à coder)
    .expire(secKey, TIMELINE_TTL)
    // HSETNX : écrit "since" SEULEMENT s'il n'existe pas encore = début de la session
    // (1re requête après une réinitialisation, ou après une installation neuve)
    .hsetnx(STATS_KEY, 'since', nowIso())
    .exec();
  // exec() renvoie [[erreur, résultat], ...] dans l'ordre des commandes
  return [
    { cmd: `HINCRBY ${STATS_KEY} total 1`, result: results[0][1] },
    { cmd: `HINCRBY ${STATS_KEY} ${field} 1`, result: results[1][1] },
    { cmd: `HINCRBY ${secKey} ${field} 1`, result: results[2][1] },
    { cmd: `EXPIRE ${secKey} ${TIMELINE_TTL}`, result: results[3][1] },
    { cmd: `HSETNX ${STATS_KEY} since <maintenant>`, result: results[4][1] },
  ];
}

/**
 * Graphique : requêtes acceptées / bloquées sur les `range` dernières secondes (60, 300 ou 900),
 * regroupées en 60 barres. 1 min → 1 barre par seconde ; 5 min → 1 barre par 5 s ; 15 min → 15 s.
 * PIPELINE de HMGET : une commande par seconde, toutes envoyées en un seul aller-retour réseau.
 * HMGET <clé> allowed blocked → ["12", "3"] (ou [null, null] si la seconde n'a pas eu de requête).
 */
async function getTimeline(range = 60) {
  const bucketSeconds = range / 60;
  const now = Math.floor(Date.now() / 1000);
  const first = now - range + 1;
  const pipeline = redis.pipeline();
  for (let t = first; t <= now; t++) {
    pipeline.hmget(`${TIMELINE_PREFIX}${t}`, 'allowed', 'blocked');
  }
  const results = await pipeline.exec();

  // Regroupement des secondes en 60 barres
  const points = [];
  for (let b = 0; b < 60; b++) {
    const start = first + b * bucketSeconds;
    let allowed = 0;
    let blocked = 0;
    for (let i = b * bucketSeconds; i < (b + 1) * bucketSeconds; i++) {
      const [a, k] = results[i][1] || [null, null];
      allowed += Number(a) || 0;
      blocked += Number(k) || 0;
    }
    // Début de la barre en ISO UTC : le navigateur l'affiche à son heure locale
    points.push({ at: new Date(start * 1000).toISOString(), allowed, blocked });
  }
  return { range, bucketSeconds, points };
}

/**
 * Lit les statistiques globales.
 * HGETALL stats:global → { total: "120", allowed: "90", blocked: "30" }
 */
async function getStats() {
  // HGETALL stats:global → { total, allowed, blocked, since }
  const raw = await redis.hgetall(STATS_KEY);
  const total = Number(raw.total) || 0;
  const allowed = Number(raw.allowed) || 0;
  const blocked = Number(raw.blocked) || 0;
  return {
    total,
    allowed,
    blocked,
    // Pourcentage de requêtes bloquées (arrondi à 0,1 près)
    blockedRate: total > 0 ? Math.round((blocked / total) * 1000) / 10 : 0,
    // Début de la session (ISO UTC), null si aucune statistique
    since: raw.since || null,
  };
}

/**
 * Parcourt TOUTES les clés qui correspondent à un motif, avec SCAN.
 * SCAN renvoie les clés par petits paquets grâce à un "curseur" :
 *  - on commence avec le curseur "0"
 *  - Redis renvoie [nouveauCurseur, [clés...]]
 *  - on recommence avec le nouveau curseur jusqu'à ce qu'il revienne à "0"
 * Contrairement à KEYS, SCAN ne bloque jamais Redis longtemps.
 */
async function scanKeys(pattern) {
  const keys = [];
  let cursor = '0';
  do {
    // MATCH : filtre sur le motif ; COUNT : nombre approximatif de clés examinées par appel
    const [nextCursor, batch] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
    keys.push(...batch);
    cursor = nextCursor;
  } while (cursor !== '0');
  // SCAN peut renvoyer une même clé deux fois : on supprime les doublons
  return [...new Set(keys)];
}

/**
 * Découpe une clé "ratelimit:ip:127.0.0.1:/api/products"
 * en { ip: "127.0.0.1", route: "/api/products" }.
 * On cherche ":/" car la route commence toujours par "/"
 * (une IPv6 contient des ":" mais jamais ":/").
 */
function parseCounterKey(key, prefix) {
  const rest = key.slice(prefix.length); // "127.0.0.1:/api/products"
  const sep = rest.indexOf(':/');
  if (sep === -1) return null; // clé au format inattendu : ignorée
  return { ip: rest.slice(0, sep), route: rest.slice(sep + 1) };
}

/**
 * Liste les clients actuellement suivis : IP, route, compteur, restant, TTL.
 * Regroupe les clés des DEUX algorithmes (fenêtre fixe et glissante).
 */
async function listClients() {
  const fixedKeys = await scanKeys(COUNTER_PATTERN);
  const slidingKeys = await scanKeys(SLIDING_PATTERN);
  if (fixedKeys.length === 0 && slidingKeys.length === 0) return [];

  const windowStart = Date.now() - WINDOW_MS;

  // PIPELINE : on envoie toutes les commandes en UN SEUL aller-retour réseau
  // (au lieu de 2 allers-retours par clé). Contrairement à MULTI, ce n'est pas une transaction.
  const pipeline = redis.pipeline();
  for (const key of fixedKeys) {
    pipeline.get(key); // valeur du compteur
    pipeline.ttl(key); // secondes avant expiration
  }
  for (const key of slidingKeys) {
    // ZCOUNT : nombre de requêtes dont le score (horodatage) est dans les 60 dernières s.
    // On compte SANS supprimer (lecture seule, contrairement à ZREMRANGEBYSCORE).
    pipeline.zcount(key, windowStart, '+inf');
    pipeline.pttl(key); // millisecondes avant expiration
  }
  const results = await pipeline.exec(); // [[err, valeur], [err, valeur], ...]

  const rules = await getAllRules();
  const clients = [];

  // Fonction commune : ajoute un client à la liste
  function addClient(key, prefix, algorithm, count, ttl) {
    const parsed = parseCounterKey(key, prefix);
    if (!parsed || count === null || ttl === -2) return; // clé expirée entre SCAN et lecture (TTL -2)
    const limit = rules[parsed.route] || DEFAULT_LIMIT;
    clients.push({
      ip: parsed.ip,
      route: parsed.route,
      algorithm,
      count,
      limit,
      remaining: Math.max(0, limit - count),
      ttl,
      // en fenêtre glissante, les requêtes refusées sont retirées : count == limit signifie "plein"
      blocked: algorithm === 'fixed' ? count > limit : count >= limit,
    });
  }

  fixedKeys.forEach((key, i) => {
    const [, countRaw] = results[i * 2];
    const [, ttl] = results[i * 2 + 1];
    addClient(key, COUNTER_PREFIX, 'fixed', countRaw === null ? null : Number(countRaw), ttl);
  });

  const offset = fixedKeys.length * 2;
  slidingKeys.forEach((key, i) => {
    const [, count] = results[offset + i * 2];
    const [, pttl] = results[offset + i * 2 + 1];
    addClient(key, SLIDING_PREFIX, 'sliding', count, pttl < 0 ? pttl : Math.ceil(pttl / 1000));
  });

  // Tri : les clients les plus actifs en premier
  clients.sort((a, b) => b.count - a.count);
  return clients;
}

/**
 * Supprime les clés correspondant au motif, par paquets (SCAN + DEL).
 * Renvoie le nombre de clés supprimées.
 */
async function deleteByPattern(pattern) {
  const keys = await scanKeys(pattern);
  let deleted = 0;
  // DEL accepte plusieurs clés : on supprime par paquets de 100
  for (let i = 0; i < keys.length; i += 100) {
    deleted += await redis.del(...keys.slice(i, i + 100));
  }
  return deleted;
}

/**
 * Remise à zéro.
 *  scope = "counters" : compteurs clients uniquement (débloque les clients)
 *  scope = "stats"    : nouvelle session de statistiques : stats:global, graphique (stats:sec:*)
 *                       et journal (log:requests), puis "since" = maintenant
 *  scope = "all"      : les deux
 * Ni les règles (rules:routes) ni l'historique des tests (tests:runs) ne sont supprimés.
 * Les règles (rules:routes) ne sont JAMAIS supprimées par un reset.
 */
async function reset(scope) {
  const result = { countersDeleted: 0, statsReset: false, since: null };
  if (scope === 'counters' || scope === 'all') {
    // Compteurs des deux algorithmes (String de la fenêtre fixe + Sorted Sets de la glissante)
    result.countersDeleted =
      (await deleteByPattern(COUNTER_PATTERN)) + (await deleteByPattern(SLIDING_PATTERN));
  }
  if (scope === 'stats' || scope === 'all') {
    // DEL accepte plusieurs clés : statistiques globales + journal en une commande
    await redis.del(STATS_KEY, 'log:requests');
    await deleteByPattern(`${TIMELINE_PREFIX}*`); // les ~900 clés du graphique (SCAN + DEL)
    // HSET since : la nouvelle session commence maintenant
    result.since = nowIso();
    await redis.hset(STATS_KEY, 'since', result.since);
    result.statsReset = true;
  }
  return result;
}

module.exports = {
  STATS_KEY,
  TIMELINE_PREFIX,
  TIMELINE_RANGES,
  nowIso,
  recordRequest,
  getTimeline,
  getStats,
  scanKeys,
  listClients,
  deleteByPattern,
  reset,
};
