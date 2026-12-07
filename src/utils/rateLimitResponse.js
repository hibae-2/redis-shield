// ============================================================
// rateLimitResponse.js — Headers X-RateLimit-* et réponse 429
// ============================================================
// Fonctions partagées par les deux algorithmes (fenêtre fixe et
// fenêtre glissante) pour que le client reçoive toujours le même format.

/**
 * Ajoute les headers d'information sur la limite à la réponse HTTP.
 *  - X-RateLimit-Limit     : nombre max de requêtes autorisées dans la fenêtre
 *  - X-RateLimit-Remaining : requêtes encore autorisées (jamais négatif)
 *  - X-RateLimit-Reset     : nombre de secondes avant la remise à zéro du compteur
 */
function setRateLimitHeaders(res, { limit, remaining, resetSeconds }) {
  res.set('X-RateLimit-Limit', String(limit));
  res.set('X-RateLimit-Remaining', String(Math.max(0, remaining)));
  res.set('X-RateLimit-Reset', String(Math.max(0, resetSeconds)));
}

/**
 * Envoie la réponse "429 Too Many Requests".
 * Retry-After (header HTTP standard, RFC 9110) indique au client
 * combien de secondes attendre avant de réessayer.
 */
function sendTooManyRequests(res, { limit, retryAfter, route }) {
  // Au moins 1 seconde : "Retry-After: 0" n'aurait pas de sens pour un client bloqué
  const wait = Math.max(1, retryAfter);
  res.set('Retry-After', String(wait));
  return res.status(429).json({
    error: 'Too Many Requests',
    message: `Limite de ${limit} requêtes dépassée pour ${route}. Réessayez dans ${wait} s.`,
    retryAfter: wait,
  });
}

module.exports = { setRateLimitHeaders, sendTooManyRequests };
