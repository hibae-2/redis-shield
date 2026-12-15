// ============================================================
// journalService.js — Journal des requêtes + inspecteur des commandes Redis
// ============================================================
// Deux idées :
//
// 1) INSPECTEUR : pendant qu'une requête traverse le middleware, on note chaque
//    commande Redis réellement exécutée et sa réponse (ex. "INCR ratelimit:ip:… → 12").
//    Cette "trace" est stockée dans res.locals.shield.trace.
//
// 2) JOURNAL : quand la réponse HTTP est envoyée (événement "finish"), on enregistre
//    un résumé de la requête (IP, route, code HTTP, compteur, trace…) dans une
//    LIST Redis par source de trafic, en gardant seulement les 50 plus récentes :
//
//      log:real   (List)   trafic réel  [entrée la plus récente, …, 50e entrée]
//      log:test   (List)   requêtes avec le header X-Traffic-Source: test
//
//    - LPUSH log:real <json> : ajoute l'entrée EN TÊTE de liste (index 0).
//    - LTRIM log:real 0 49   : coupe la liste pour ne garder que les index 0 à 49.
//    Deux listes séparées : effacer le trafic de test ne touche jamais au journal réel.
//    Les deux commandes sont envoyées dans un MULTI : la liste ne dépasse jamais 50.
//    C'est le motif classique "capped list" (liste plafonnée) de Redis.
//
//    Si la réponse est un 429, on publie aussi une alerte (PUBLISH alerts, voir alertsService.js).

const { redis, isRedisReady } = require('../redisClient');
const { publishAlert } = require('./alertsService');
const { logKey, sourceOf } = require('./metricsService');

const LOG_SIZE = 50;

/**
 * Ajoute une commande à la trace de la requête en cours.
 * cmd    : texte de la commande, ex. "INCR ratelimit:ip:127.0.0.1:/api/products"
 * result : réponse de Redis (nombre, texte, tableau…)
 */
function trace(res, cmd, result) {
  const shield = res.locals.shield;
  if (!shield) return;
  shield.trace.push({ cmd, result: formatResult(result) });
}

/** Rend un résultat Redis lisible et court pour l'affichage. */
function formatResult(value) {
  if (value === null || value === undefined) return '(nil)';
  if (Array.isArray(value)) return `[${value.map(formatResult).join(', ')}]`;
  const text = String(value);
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

/**
 * Prépare le suivi d'une requête /api (appelé par server.js AVANT le limiteur).
 * Quand la réponse est terminée ("finish"), on écrit l'entrée du journal.
 */
function startTracking(req, res) {
  res.locals.shield = {
    start: Date.now(),
    // "test" si X-Traffic-Source: test, sinon "real" (utilisé par les stats ET le journal)
    source: sourceOf(req),
    trace: [],
    ip: null,
    route: null,
    algorithm: null,
    count: null,
    limit: null,
    resetSeconds: null,
    failOpen: false,
  };
  // "finish" : Node a fini d'envoyer la réponse au client.
  // On travaille APRÈS la réponse : le journal n'ajoute aucun délai pour le client.
  res.on('finish', () => {
    writeEntry(req, res).catch(() => {
      // Erreur Redis pendant l'écriture du journal : on l'ignore (même logique que le Fail-Open :
      // le journal est un "plus", il ne doit jamais faire échouer l'API).
    });
  });
}

/** Construit l'entrée et l'enregistre dans Redis (PUBLISH si 429, puis LPUSH + LTRIM). */
async function writeEntry(req, res) {
  const s = res.locals.shield;
  // Pas d'IP = le limiteur n'a pas tourné ; Fail-Open = Redis indisponible : rien à journaliser
  if (!s || !s.ip || s.failOpen || !isRedisReady()) return;

  const entry = {
    // Identifiant unique (sert au dashboard à reconnaître les nouvelles lignes)
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    // Heure en ISO 8601 UTC ("Z") : le dashboard l'affiche à l'heure du SERVEUR (formatHeure)
    at: new Date().toISOString(),
    method: req.method,
    // URL tronquée : elle est écrite librement par le client
    path: req.originalUrl.slice(0, 80),
    ip: s.ip,
    source: s.source,
    route: s.route,
    status: res.statusCode,
    algorithm: s.algorithm,
    count: s.count,
    limit: s.limit,
    resetSeconds: s.resetSeconds,
    ms: Date.now() - s.start,
    trace: s.trace,
  };

  // 429 : alerte temps réel. PUBLISH renvoie le nombre d'abonnés qui ont reçu le message.
  if (res.statusCode === 429) {
    const alert = {
      at: entry.at,
      ip: entry.ip,
      route: entry.route,
      count: entry.count,
      limit: entry.limit,
      retryAfter: entry.resetSeconds,
      algorithm: entry.algorithm,
      source: entry.source,
    };
    const receivers = await publishAlert(alert);
    entry.trace.push({ cmd: 'PUBLISH alerts <alerte JSON>', result: String(receivers) });
  }

  // MULTI : LPUSH + LTRIM exécutés d'un bloc
  const key = logKey(entry.source); // log:real ou log:test
  await redis
    .multi()
    .lpush(key, JSON.stringify(entry))
    .ltrim(key, 0, LOG_SIZE - 1)
    .exec();
}

/** LRANGE <clé> 0 49 : les 50 entrées d'une liste, la plus récente en premier. */
async function readList(key, count) {
  const raw = await redis.lrange(key, 0, count - 1);
  const entries = [];
  for (const item of raw) {
    try {
      entries.push(JSON.parse(item));
    } catch {
      // élément mal formé (écrit à la main avec redis-cli ?) : ignoré
    }
  }
  return entries;
}

/**
 * Lit le journal d'une source ("real", "test") ou des deux ("all").
 * "all" : on lit les deux listes, on les fusionne par date (ISO UTC = triable comme du texte)
 * et on garde les 50 plus récentes.
 */
async function getJournal(source = 'real', count = LOG_SIZE) {
  if (source !== 'all') return readList(logKey(source), count);
  const [real, test] = await Promise.all([readList(logKey('real'), count), readList(logKey('test'), count)]);
  return [...real, ...test].sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, count);
}

module.exports = { LOG_SIZE, trace, startTracking, getJournal };
