// ============================================================
// slidingWindowLimiter.js — Limitation "fenêtre glissante" (BONUS)
// ============================================================
// Problème de la fenêtre fixe : 30 requêtes à 0:59 + 30 à 1:01 = 60 requêtes
// en 2 secondes, car le compteur est remis à zéro d'un coup.
//
// Fenêtre glissante : on garde l'HORODATAGE de chaque requête et on compte
// celles des 60 DERNIÈRES secondes, quel que soit le moment. Aucun "pic"
// possible au changement de fenêtre.
//
// Structure Redis : un Sorted Set (ensemble trié) par couple (IP, route)
//   clé    : slidingwindow:ip:<ip>:<route>
//   membre : identifiant unique de la requête   ("1733594461123-k3f9xa")
//   score  : horodatage en millisecondes         (1733594461123)
// Redis trie les membres par score => on peut supprimer "tout ce qui est
// plus vieux que 60 s" en une seule commande (ZREMRANGEBYSCORE).

const { redis, isRedisReady } = require('../redisClient');
const { setRateLimitHeaders, sendTooManyRequests } = require('../utils/rateLimitResponse');
const { getLimitForRoute } = require('../services/rulesService');
const { recordRequest } = require('../services/metricsService');
const { trace } = require('../services/journalService');
// Fonctions communes aux deux algorithmes (définies dans le middleware fenêtre fixe)
const { getClientIp, getRouteKey, failOpen } = require('./rateLimiter');

const WINDOW_SECONDS = Number(process.env.RATE_LIMIT_WINDOW) || 60;
const WINDOW_MS = WINDOW_SECONDS * 1000;

async function slidingWindowLimiter(req, res, next) {
  const ip = getClientIp(req);
  const route = getRouteKey(req);
  const key = `slidingwindow:ip:${ip}:${route}`;

  if (!isRedisReady()) {
    return failOpen(req, res, next, route, `statut ${redis.status}`);
  }

  let limit;
  let count;
  let oldestScore;
  const now = Date.now(); // horodatage actuel en millisecondes
  const windowStart = now - WINDOW_MS; // début de la fenêtre : il y a 60 s

  // Membre UNIQUE : un Sorted Set n'accepte pas deux fois le même membre.
  // Deux requêtes dans la même milliseconde auraient le même "now" => on ajoute un suffixe aléatoire.
  const member = `${now}-${Math.random().toString(36).slice(2, 8)}`;

  try {
    // HGET rules:routes <route> : limite de la route (comme en fenêtre fixe)
    limit = await getLimitForRoute(route);
    trace(res, `HGET rules:routes ${route}`, limit);

    // MULTI ... EXEC : les 5 commandes s'exécutent d'un bloc, sans qu'une
    // autre requête puisse s'intercaler (pas de comptage faussé en cas de rafale).
    const results = await redis
      .multi()
      // 1) ZREMRANGEBYSCORE : supprime les requêtes plus vieilles que 60 s (score <= windowStart)
      .zremrangebyscore(key, 0, windowStart)
      // 2) ZADD : enregistre la requête actuelle (score = maintenant)
      .zadd(key, now, member)
      // 3) ZCARD : nombre de membres = nombre de requêtes dans les 60 dernières secondes
      .zcard(key)
      // 4) ZRANGE 0 0 WITHSCORES : la requête la PLUS ANCIENNE encore dans la fenêtre
      //    (sert à calculer dans combien de temps une place se libère)
      .zrange(key, 0, 0, 'WITHSCORES')
      // 5) PEXPIRE : la clé disparaît si le client ne revient pas pendant 60 s
      //    (sinon les Sorted Sets des clients inactifs resteraient en mémoire)
      .pexpire(key, WINDOW_MS)
      .exec();

    // exec() renvoie [[erreur, résultat], ...] dans l'ordre des commandes
    count = results[2][1]; // résultat de ZCARD
    const oldest = results[3][1]; // ["membre", "score"]
    oldestScore = oldest.length === 2 ? Number(oldest[1]) : now;

    // Inspecteur : les 5 commandes du MULTI et leurs réponses
    trace(res, `ZREMRANGEBYSCORE ${key} 0 ${windowStart}`, results[0][1]);
    trace(res, `ZADD ${key} ${now} ${member}`, results[1][1]);
    trace(res, `ZCARD ${key}`, results[2][1]);
    trace(res, `ZRANGE ${key} 0 0 WITHSCORES`, results[3][1]);
    trace(res, `PEXPIRE ${key} ${WINDOW_MS}`, results[4][1]);

    // Requête refusée : on la RETIRE du Sorted Set (ZREM).
    // Ainsi seules les requêtes ACCEPTÉES comptent : un client bloqué
    // retrouve une place dès que sa plus ancienne requête sort de la fenêtre.
    if (count > limit) {
      trace(res, `ZREM ${key} ${member}`, await redis.zrem(key, member));
    }

    // Statistiques de la source (MULTI + HINCRBY stats:real ou stats:test)
    // Source du trafic (réel / test) décidée par startTracking() d'après X-Traffic-Source
    const source = res.locals.shield ? res.locals.shield.source : 'real';
    for (const c of await recordRequest(count <= limit, source)) trace(res, c.cmd, c.result);
  } catch (err) {
    return failOpen(req, res, next, route, err.message);
  }

  // Temps avant qu'une place se libère = quand la plus ancienne requête aura 60 s
  const resetSeconds = Math.max(1, Math.ceil((oldestScore + WINDOW_MS - now) / 1000));

  setRateLimitHeaders(res, {
    limit,
    remaining: limit - count,
    resetSeconds,
  });
  res.set('X-RateLimit-Algorithm', 'sliding');
  Object.assign(res.locals.shield || {}, { ip, route, algorithm: 'sliding', count, limit, resetSeconds });

  if (count > limit) {
    return sendTooManyRequests(res, { limit, retryAfter: resetSeconds, route });
  }
  next();
}

module.exports = { slidingWindowLimiter };
