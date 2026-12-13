// ============================================================
// rateLimiter.js — Middleware de limitation "fenêtre fixe" (Fixed Window)
// ============================================================
// Principe : pour chaque couple (IP, route), Redis garde un compteur.
//  - 1re requête  : INCR crée le compteur à 1, EXPIRE lui donne une durée de vie de 60 s
//  - requêtes suivantes : INCR ajoute 1
//  - au-delà de la limite : on répond 429 sans appeler l'API
//  - après 60 s : Redis SUPPRIME la clé tout seul (TTL) => le compteur repart de 0
//
// Clé Redis : ratelimit:ip:<ip>:<route>   (type String, contient un entier)
// Exemple   : ratelimit:ip:127.0.0.1:/api/products  →  "12"
//
// Mode FAIL-OPEN : si Redis est indisponible, on laisse passer la requête
// (avec un avertissement console) au lieu de bloquer toute l'API.

const net = require('net'); // module Node intégré : net.isIP() valide une adresse IP
const { redis, isRedisReady } = require('../redisClient');
const { setRateLimitHeaders, sendTooManyRequests } = require('../utils/rateLimitResponse');
const { getLimitForRoute } = require('../services/rulesService');
const { recordRequest } = require('../services/metricsService');
// trace(res, commande, réponse) : note chaque commande Redis pour l'inspecteur du dashboard
const { trace } = require('../services/journalService');

// Durée de la fenêtre lue dans .env (la LIMITE, elle, est lue dans Redis : rules:routes)
const WINDOW_SECONDS = Number(process.env.RATE_LIMIT_WINDOW) || 60; // durée de la fenêtre

/**
 * Normalise l'adresse IP du client.
 * Node écoute en IPv6 : une IP IPv4 arrive sous la forme "::ffff:127.0.0.1"
 * et le localhost IPv6 vaut "::1". On les ramène à "127.0.0.1" pour que le
 * même client ait toujours la même clé Redis (et des clés lisibles).
 */
function getClientIp(req) {
  let ip = req.ip || 'unknown';
  // Validation : req.ip peut venir du header X-Forwarded-For, écrit librement par le client.
  // Si ce n'est pas une vraie adresse IP (ex. "<script>..."), on l'ignore et on prend
  // l'adresse réelle de la connexion TCP (impossible à falsifier).
  if (net.isIP(ip) === 0) {
    ip = req.socket.remoteAddress || 'unknown';
  }
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '::1') ip = '127.0.0.1';
  return ip;
}

/**
 * Détermine la "route" utilisée dans la clé : /api + premier segment.
 * /api/products, /api/products/2 et /api/products?category=audio
 * partagent donc le MÊME compteur "/api/products".
 * Sinon un attaquant contournerait la limite en variant l'id (/products/1, /products/2...).
 */
function getRouteKey(req) {
  // req.baseUrl = "/api" (préfixe de montage), req.path = "/products/2"
  const firstSegment = req.path.split('/')[1] || '';
  return `${req.baseUrl}/${firstSegment}`;
}

/**
 * FAIL-OPEN : laisse passer la requête quand Redis ne répond pas.
 * - avertissement dans la console (pour que l'administrateur soit prévenu)
 * - header X-RateLimit-Status: fail-open (pour que les tests puissent le détecter)
 */
function failOpen(req, res, next, route, reason) {
  // Pas d'entrée de journal pour une requête Fail-Open (Redis est justement indisponible)
  if (res.locals.shield) res.locals.shield.failOpen = true;
  console.warn(`[RateLimiter] FAIL-OPEN : Redis indisponible (${reason}) → ${req.method} ${route} autorisée sans limitation`);
  res.set('X-RateLimit-Status', 'fail-open');
  next();
}

// Le middleware Express : (req, res, next)
// Il est "async" car les commandes Redis renvoient des promesses.
async function fixedWindowLimiter(req, res, next) {
  const ip = getClientIp(req);
  const route = getRouteKey(req);
  const key = `ratelimit:ip:${ip}:${route}`;

  // Vérification rapide : si ioredis sait déjà que la connexion est coupée,
  // inutile d'envoyer des commandes, on passe directement en Fail-Open.
  if (!isRedisReady()) {
    return failOpen(req, res, next, route, `statut ${redis.status}`);
  }

  let limit;
  let count;
  let ttl;

  // try/catch : toute erreur Redis (connexion coupée pendant la requête,
  // délai dépassé...) est attrapée ici au lieu de produire une erreur 500.
  try {
    // ---- 0) HGET rules:routes <route> : limite de CETTE route, lue à chaque requête ----
    // Relire à chaque fois permet de changer une règle sans redémarrer le serveur.
    limit = await getLimitForRoute(route);
    trace(res, `HGET rules:routes ${route}`, limit);

    // ---- 1) INCR : incrémente le compteur de 1 et renvoie la nouvelle valeur ----
    // Si la clé n'existe pas, Redis la crée à 0 puis l'incrémente => 1.
    // INCR est ATOMIQUE : même avec 100 requêtes simultanées, aucune n'est perdue
    // (Redis exécute les commandes une par une, sur un seul thread).
    count = await redis.incr(key);
    trace(res, `INCR ${key}`, count);

    // ---- 2) EXPIRE : seulement à la 1re requête de la fenêtre ----
    // On fixe la durée de vie de la clé à 60 s. On ne le refait PAS ensuite,
    // sinon chaque requête repousserait la fin de la fenêtre (elle ne finirait jamais).
    if (count === 1) {
      trace(res, `EXPIRE ${key} ${WINDOW_SECONDS}`, await redis.expire(key, WINDOW_SECONDS));
    }

    // ---- 3) TTL : temps restant (en secondes) avant que Redis supprime la clé ----
    // Renvoie -1 si la clé existe SANS expiration, -2 si elle n'existe pas.
    ttl = await redis.ttl(key);
    trace(res, `TTL ${key}`, ttl);

    // Filet de sécurité : INCR et EXPIRE sont deux commandes séparées.
    // Si le serveur plantait entre les deux, la clé resterait sans TTL
    // et le client serait bloqué POUR TOUJOURS. On corrige ce cas ici.
    if (ttl === -1) {
      await redis.expire(key, WINDOW_SECONDS);
      ttl = WINDOW_SECONDS;
    }

    // ---- 4) Statistiques : MULTI + HINCRBY stats:real|stats:test total / allowed|blocked ----
    // Source du trafic (réel / test) décidée par startTracking() d'après X-Traffic-Source
    const source = res.locals.shield ? res.locals.shield.source : 'real';
    for (const c of await recordRequest(count <= limit, source)) trace(res, c.cmd, c.result);
  } catch (err) {
    return failOpen(req, res, next, route, err.message);
  }

  // Headers informatifs, envoyés sur TOUTES les réponses (200 comme 429)
  setRateLimitHeaders(res, {
    limit,
    remaining: limit - count,
    resetSeconds: ttl,
  });
  res.set('X-RateLimit-Algorithm', 'fixed');

  // Informations reprises par le journal (log:real ou log:test) à la fin de la réponse
  Object.assign(res.locals.shield || {}, { ip, route, algorithm: 'fixed', count, limit, resetSeconds: ttl });

  // ---- 5) Décision : limite dépassée => 429, l'API n'est jamais appelée ----
  if (count > limit) {
    return sendTooManyRequests(res, { limit, retryAfter: ttl, route });
  }

  // Sinon on laisse passer la requête vers la route de l'API
  next();
}

module.exports = { fixedWindowLimiter, getClientIp, getRouteKey, failOpen };
