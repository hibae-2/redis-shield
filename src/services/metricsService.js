// ============================================================
// metricsService.js — Statistiques et gestion des compteurs clients
// ============================================================
// Clés Redis utilisées :
//   stats:global                 (Hash)   total / allowed / blocked
//   ratelimit:ip:<ip>:<route>    (String) compteurs de la fenêtre fixe (lecture/suppression)

const { redis } = require('../redisClient');
const { getAllRules, DEFAULT_LIMIT } = require('./rulesService');

const STATS_KEY = 'stats:global';
const COUNTER_PREFIX = 'ratelimit:ip:';
const COUNTER_PATTERN = `${COUNTER_PREFIX}*`;

/**
 * Enregistre une requête dans les statistiques globales.
 * MULTI ... EXEC : les deux HINCRBY sont envoyés ensemble et exécutés
 * d'un bloc (transaction) => "total" et "allowed/blocked" restent cohérents.
 */
async function recordRequest(allowed) {
  await redis
    .multi()
    // HINCRBY : ajoute 1 à un champ du Hash (créé à 0 s'il n'existe pas). Atomique.
    .hincrby(STATS_KEY, 'total', 1)
    .hincrby(STATS_KEY, allowed ? 'allowed' : 'blocked', 1)
    .exec();
}

/**
 * Lit les statistiques globales.
 * HGETALL stats:global → { total: "120", allowed: "90", blocked: "30" }
 */
async function getStats() {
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
function parseCounterKey(key) {
  const rest = key.slice(COUNTER_PREFIX.length); // "127.0.0.1:/api/products"
  const sep = rest.indexOf(':/');
  if (sep === -1) return null; // clé au format inattendu : ignorée
  return { ip: rest.slice(0, sep), route: rest.slice(sep + 1) };
}

/**
 * Liste les clients actuellement suivis : IP, route, compteur, restant, TTL.
 */
async function listClients() {
  const keys = await scanKeys(COUNTER_PATTERN);
  if (keys.length === 0) return [];

  // PIPELINE : on envoie tous les GET et TTL en UN SEUL aller-retour réseau
  // (au lieu de 2 allers-retours par clé). Contrairement à MULTI, ce n'est pas une transaction.
  const pipeline = redis.pipeline();
  for (const key of keys) {
    pipeline.get(key); // valeur du compteur
    pipeline.ttl(key); // secondes avant expiration
  }
  const results = await pipeline.exec(); // [[err, valeur], [err, valeur], ...]

  const rules = await getAllRules();
  const clients = [];

  keys.forEach((key, i) => {
    const parsed = parseCounterKey(key);
    const [, countRaw] = results[i * 2];
    const [, ttl] = results[i * 2 + 1];
    // La clé a pu expirer entre SCAN et GET : on l'ignore
    if (!parsed || countRaw === null) return;

    const count = Number(countRaw);
    const limit = rules[parsed.route] || DEFAULT_LIMIT;
    clients.push({
      ip: parsed.ip,
      route: parsed.route,
      count,
      limit,
      remaining: Math.max(0, limit - count),
      ttl,
      blocked: count > limit,
    });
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
 *  scope = "counters" : compteurs clients uniquement
 *  scope = "stats"    : statistiques globales uniquement
 *  scope = "all"      : les deux
 * Les règles (rules:routes) ne sont JAMAIS supprimées par un reset.
 */
async function reset(scope) {
  const result = { countersDeleted: 0, statsReset: false };
  if (scope === 'counters' || scope === 'all') {
    result.countersDeleted = await deleteByPattern(COUNTER_PATTERN);
  }
  if (scope === 'stats' || scope === 'all') {
    // DEL renvoie 1 si la clé existait, 0 sinon
    result.statsReset = (await redis.del(STATS_KEY)) === 1;
  }
  return result;
}

module.exports = {
  STATS_KEY,
  recordRequest,
  getStats,
  scanKeys,
  listClients,
  deleteByPattern,
  reset,
};
