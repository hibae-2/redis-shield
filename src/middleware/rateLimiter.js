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

const { redis } = require('../redisClient');
const { setRateLimitHeaders, sendTooManyRequests } = require('../utils/rateLimitResponse');

// Configuration lue dans .env (valeurs par défaut si absentes)
const DEFAULT_LIMIT = Number(process.env.RATE_LIMIT_DEFAULT) || 30; // requêtes max par fenêtre
const WINDOW_SECONDS = Number(process.env.RATE_LIMIT_WINDOW) || 60; // durée de la fenêtre

/**
 * Normalise l'adresse IP du client.
 * Node écoute en IPv6 : une IP IPv4 arrive sous la forme "::ffff:127.0.0.1"
 * et le localhost IPv6 vaut "::1". On les ramène à "127.0.0.1" pour que le
 * même client ait toujours la même clé Redis (et des clés lisibles).
 */
function getClientIp(req) {
  let ip = req.ip || 'unknown';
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

// Le middleware Express : (req, res, next)
// Il est "async" car les commandes Redis renvoient des promesses.
async function fixedWindowLimiter(req, res, next) {
  const ip = getClientIp(req);
  const route = getRouteKey(req);
  const key = `ratelimit:ip:${ip}:${route}`;
  const limit = DEFAULT_LIMIT; // étape 5 : la limite sera lue dans le Hash rules:routes

  // ---- 1) INCR : incrémente le compteur de 1 et renvoie la nouvelle valeur ----
  // Si la clé n'existe pas, Redis la crée à 0 puis l'incrémente => 1.
  // INCR est ATOMIQUE : même avec 100 requêtes simultanées, aucune n'est perdue
  // (Redis exécute les commandes une par une, sur un seul thread).
  const count = await redis.incr(key);

  // ---- 2) EXPIRE : seulement à la 1re requête de la fenêtre ----
  // On fixe la durée de vie de la clé à 60 s. On ne le refait PAS ensuite,
  // sinon chaque requête repousserait la fin de la fenêtre (elle ne finirait jamais).
  if (count === 1) {
    await redis.expire(key, WINDOW_SECONDS);
  }

  // ---- 3) TTL : temps restant (en secondes) avant que Redis supprime la clé ----
  // Renvoie -1 si la clé existe SANS expiration, -2 si elle n'existe pas.
  let ttl = await redis.ttl(key);

  // Filet de sécurité : INCR et EXPIRE sont deux commandes séparées.
  // Si le serveur plantait entre les deux, la clé resterait sans TTL
  // et le client serait bloqué POUR TOUJOURS. On corrige ce cas ici.
  if (ttl === -1) {
    await redis.expire(key, WINDOW_SECONDS);
    ttl = WINDOW_SECONDS;
  }

  // Headers informatifs, envoyés sur TOUTES les réponses (200 comme 429)
  setRateLimitHeaders(res, {
    limit,
    remaining: limit - count,
    resetSeconds: ttl,
  });

  // ---- 4) Décision : limite dépassée => 429, l'API n'est jamais appelée ----
  if (count > limit) {
    return sendTooManyRequests(res, { limit, retryAfter: ttl, route });
  }

  // Sinon on laisse passer la requête vers la route de l'API
  next();
}

module.exports = { fixedWindowLimiter, getClientIp, getRouteKey };
