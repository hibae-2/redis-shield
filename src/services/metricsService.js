// ============================================================
// metricsService.js — Statistiques et gestion des compteurs clients
// ============================================================
// Clés Redis utilisées :
//   stats:real / stats:test        (Hash)   total / allowed / blocked / since, séparés par SOURCE :
//                                           "test" = requête avec le header X-Traffic-Source: test
//                                           (scripts tests/*.py), "real" = toutes les autres.
//                                           Le total "Tout" n'est pas stocké : real + test, calculé ici.
//   ratelimit:ip:<ip>:<route>      (String)     compteurs de la fenêtre fixe (lecture/suppression)
//   slidingwindow:ip:<ip>:<route>  (Sorted Set) requêtes de la fenêtre glissante (lecture/suppression)
//   stats:sec:<seconde>            (Hash)   champs real:allowed, real:blocked, test:allowed, test:blocked
//                                           pendant UNE seconde (graphique, TTL 16 min)

const { redis } = require('../redisClient');
const { getAllRules, DEFAULT_LIMIT } = require('./rulesService');

// Sources de trafic et clé de statistiques de chacune
const SOURCES = ['real', 'test'];
const statsKey = (source) => `stats:${source}`; // stats:real, stats:test
const logKey = (source) => `log:${source}`; // log:real, log:test (journal, voir journalService.js)
// Ancienne clé (avant la séparation réel / test) : supprimée par les resets
const LEGACY_KEYS = ['stats:global', 'log:requests'];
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

/** Source d'une requête : "test" seulement si le header X-Traffic-Source vaut "test". */
function sourceOf(req) {
  return req.get('X-Traffic-Source') === 'test' ? 'test' : 'real';
}

/**
 * Enregistre une requête dans les statistiques de SA source ET dans la seconde en cours.
 * MULTI ... EXEC : les commandes sont envoyées ensemble et exécutées
 * d'un bloc (transaction) => "total" et "allowed/blocked" restent cohérents.
 * Renvoie la liste des commandes et de leurs réponses (pour l'inspecteur Redis).
 */
async function recordRequest(allowed, source = 'real') {
  const field = allowed ? 'allowed' : 'blocked';
  const key = statsKey(source); // stats:real ou stats:test
  const secKey = `${TIMELINE_PREFIX}${Math.floor(Date.now() / 1000)}`;
  const secField = `${source}:${field}`; // ex. "real:allowed"
  const results = await redis
    .multi()
    // HINCRBY : ajoute 1 à un champ du Hash (créé à 0 s'il n'existe pas). Atomique.
    .hincrby(key, 'total', 1)
    .hincrby(key, field, 1)
    // Compteur de la seconde courante (graphique), un champ par source
    .hincrby(secKey, secField, 1)
    // EXPIRE : la clé de cette seconde disparaît seule après 16 min (pas de nettoyage à coder)
    .expire(secKey, TIMELINE_TTL)
    // HSETNX : écrit "since" SEULEMENT s'il n'existe pas encore = début de la session
    // (1re requête après une réinitialisation, ou après une installation neuve)
    .hsetnx(key, 'since', nowIso())
    .exec();
  // exec() renvoie [[erreur, résultat], ...] dans l'ordre des commandes
  return [
    { cmd: `HINCRBY ${key} total 1`, result: results[0][1] },
    { cmd: `HINCRBY ${key} ${field} 1`, result: results[1][1] },
    { cmd: `HINCRBY ${secKey} ${secField} 1`, result: results[2][1] },
    { cmd: `EXPIRE ${secKey} ${TIMELINE_TTL}`, result: results[3][1] },
    { cmd: `HSETNX ${key} since <maintenant>`, result: results[4][1] },
  ];
}

/** Vérifie le paramètre ?source= : "real", "test" ou "all". Renvoie null si invalide. */
function parseSource(value, fallback = 'real') {
  if (value === undefined) return fallback;
  return ['real', 'test', 'all'].includes(value) ? value : null;
}

/**
 * Graphique : requêtes acceptées / bloquées sur les `range` dernières secondes (60, 300 ou 900),
 * regroupées en 60 barres. 1 min → 1 barre par seconde ; 5 min → 1 barre par 5 s ; 15 min → 15 s.
 * PIPELINE de HMGET : une commande par seconde, toutes envoyées en un seul aller-retour réseau.
 * HMGET <clé> allowed blocked → ["12", "3"] (ou [null, null] si la seconde n'a pas eu de requête).
 */
async function getTimeline(range = 60, source = 'real') {
  const bucketSeconds = range / 60;
  const now = Math.floor(Date.now() / 1000);
  const first = now - range + 1;
  // On lit les 4 champs ; la source choisie décide lesquels on additionne
  const fields = ['real:allowed', 'real:blocked', 'test:allowed', 'test:blocked'];
  const pipeline = redis.pipeline();
  for (let t = first; t <= now; t++) {
    pipeline.hmget(`${TIMELINE_PREFIX}${t}`, ...fields);
  }
  const results = await pipeline.exec();
  const useReal = source !== 'test';
  const useTest = source !== 'real';

  // Regroupement des secondes en 60 barres
  const points = [];
  for (let b = 0; b < 60; b++) {
    const start = first + b * bucketSeconds;
    let allowed = 0;
    let blocked = 0;
    for (let i = b * bucketSeconds; i < (b + 1) * bucketSeconds; i++) {
      const [ra, rb, ta, tb] = (results[i][1] || []).map((v) => Number(v) || 0);
      if (useReal) { allowed += ra || 0; blocked += rb || 0; }
      if (useTest) { allowed += ta || 0; blocked += tb || 0; }
    }
    // Début de la barre en ISO UTC : le dashboard l'affiche à l'heure du SERVEUR (formatHeure)
    points.push({ at: new Date(start * 1000).toISOString(), allowed, blocked });
  }
  return { range, source, bucketSeconds, points };
}

/** Met en forme { total, allowed, blocked, blockedRate, since } (nombres, taux arrondi à 0,1 %). */
function summarize(total, allowed, blocked, since) {
  return {
    total,
    allowed,
    blocked,
    blockedRate: total > 0 ? Math.round((blocked / total) * 1000) / 10 : 0,
    since, // début de la session (ISO UTC), null si aucune statistique
  };
}

/**
 * Lit les statistiques des deux sources et calcule « Tout ».
 * Pipeline : HGETALL stats:real + HGETALL stats:test en un aller-retour.
 * → { real: {...}, test: {...}, all: {...} }
 */
async function getStats() {
  const pipeline = redis.pipeline();
  for (const source of SOURCES) pipeline.hgetall(statsKey(source));
  const results = await pipeline.exec();
  const out = {};
  SOURCES.forEach((source, i) => {
    const raw = results[i][1] || {};
    out[source] = summarize(Number(raw.total) || 0, Number(raw.allowed) || 0, Number(raw.blocked) || 0, raw.since || null);
  });
  // « Tout » = somme ; "since" = la plus ancienne des deux dates (les chaînes ISO UTC se comparent
  // comme des dates, car elles ont toutes le même format)
  const sinces = SOURCES.map((s) => out[s].since).filter(Boolean).sort();
  out.all = summarize(
    out.real.total + out.test.total,
    out.real.allowed + out.test.allowed,
    out.real.blocked + out.test.blocked,
    sinces[0] || null,
  );
  return out;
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
 * Nouvelle session de statistiques pour UNE source ("real" ou "test") :
 *  - DEL stats:<source> log:<source>
 *  - graphique : SCAN stats:sec:* puis HDEL des 2 champs de cette source (l'autre source est gardée)
 *  - HSET stats:<source> since <maintenant>
 */
async function resetSource(source) {
  await redis.del(statsKey(source), logKey(source));
  const secKeys = await scanKeys(`${TIMELINE_PREFIX}*`);
  const pipeline = redis.pipeline();
  // HDEL : supprime des champs d'un Hash (la clé disparaît seule si elle n'a plus de champ)
  for (const k of secKeys) pipeline.hdel(k, `${source}:allowed`, `${source}:blocked`);
  await pipeline.exec();
  const since = nowIso();
  await redis.hset(statsKey(source), 'since', since);
  return since;
}

/**
 * Remise à zéro.
 *  scope = "counters" : compteurs clients uniquement (débloque les clients)
 *  scope = "real"     : statistiques, graphique et journal du trafic RÉEL uniquement
 *  scope = "test"     : statistiques, graphique et journal du trafic de TEST uniquement
 *  scope = "stats"    : les deux sources
 *  scope = "all"      : compteurs + les deux sources
 * Ni les règles (rules:routes) ni l'historique des tests (tests:runs) ne sont supprimés.
 */
async function reset(scope) {
  const result = { countersDeleted: 0, statsReset: [], since: null };
  if (scope === 'counters' || scope === 'all') {
    // Compteurs des deux algorithmes (String de la fenêtre fixe + Sorted Sets de la glissante)
    result.countersDeleted =
      (await deleteByPattern(COUNTER_PATTERN)) + (await deleteByPattern(SLIDING_PATTERN));
  }
  const sources = scope === 'stats' || scope === 'all' ? SOURCES : SOURCES.filter((s) => s === scope);
  for (const source of sources) {
    result.since = await resetSource(source);
    result.statsReset.push(source);
  }
  // Anciennes clés d'avant la séparation réel / test : plus utilisées
  if (sources.length === 2) await redis.del(...LEGACY_KEYS);
  return result;
}

module.exports = {
  SOURCES,
  LEGACY_KEYS,
  statsKey,
  logKey,
  sourceOf,
  parseSource,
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
