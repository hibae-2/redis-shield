// ============================================================
// init_redis.js — Initialisation de la base Redis
// ============================================================
// Usage :  npm run init-redis
// Écrit les règles par défaut dans le Hash rules:routes.
// Peut être relancé à tout moment pour revenir aux valeurs par défaut.

require('dotenv').config({ quiet: true });

const { redis, db } = require('../src/redisClient');
const { RULES_KEY, DEFAULT_RULES } = require('../src/services/rulesService');

/**
 * Attend que la connexion Redis soit prête (maximum 3 s).
 * Nécessaire car enableOfflineQueue: false => une commande envoyée
 * avant la connexion échouerait immédiatement.
 */
function waitForRedis(timeoutMs = 3000) {
  if (redis.status === 'ready') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Redis injoignable (vérifiez : sudo service redis-server start)')), timeoutMs);
    redis.once('ready', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function main() {
  await waitForRedis();

  // HSET avec plusieurs champs d'un coup : écrit les 3 règles en UNE commande.
  // Équivalent redis-cli : HSET rules:routes /api/products 30 /api/data 30 /api/login 5
  await redis.hset(RULES_KEY, DEFAULT_RULES);
  console.log(`[Init] Règles écrites dans ${RULES_KEY} (base Redis ${db}) :`);

  // Relecture pour vérifier ce qui est réellement stocké dans Redis
  const stored = await redis.hgetall(RULES_KEY);
  console.table(stored);
}

main()
  .then(() => {
    // QUIT ferme proprement la connexion (sinon le script ne se termine pas)
    return redis.quit();
  })
  .catch((err) => {
    console.error(`[Init] Échec : ${err.message}`);
    redis.disconnect(); // fermeture immédiate, sans attendre
    process.exitCode = 1;
  });
