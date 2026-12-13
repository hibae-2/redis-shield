// ============================================================
// demo_reset.js — Remise à zéro complète AVANT une démonstration
// ============================================================
// Usage :  npm run demo:reset
//
// Remet la base Redis Shield (base 1) dans l'état d'une installation neuve :
//   - règles par défaut dans rules:routes (les routes ajoutées à la main sont retirées) ;
//   - statistiques (stats:real, stats:test), graphique (stats:sec:*), journaux (log:real, log:test) vidés ;
//   - historique des tests (Stream tests:runs) vidé ;
//   - tous les compteurs des clients supprimés (ratelimit:* et slidingwindow:*).
//
// Sécurités :
//   - refuse de tourner si la base configurée (REDIS_DB) n'est pas la base 1 ;
//   - jamais KEYS ni FLUSHDB : SCAN (non bloquant) + DEL, uniquement sur les préfixes du projet.
//     FLUSHDB viderait TOUTE la base, y compris des clés qui ne seraient pas à nous.
//
// Le serveur peut rester allumé pendant le reset. Seul l'algorithme choisi dans le dashboard
// (gardé en mémoire par le serveur, pas dans Redis) n'est pas touché.

require('dotenv').config({ quiet: true });

const EXPECTED_DB = 1;

const { redis, db } = require('../src/redisClient');
const { RULES_KEY, DEFAULT_RULES } = require('../src/services/rulesService');
// metricsService ne charge pas alertsService (qui ouvrirait une connexion SUBSCRIBE et
// empêcherait le script de se terminer) : on y prend aussi les noms des clés du journal.
const { SOURCES, LEGACY_KEYS, statsKey, logKey, TIMELINE_PREFIX, scanKeys } = require('../src/services/metricsService');
const { HISTORY_KEY } = require('../src/services/scenarioService');

// ---- Sécurité n°1 : la bonne base, sinon on s'arrête AVANT toute commande ----
if (db !== EXPECTED_DB) {
  console.error(`[Reset démo] REFUSÉ : la base configurée est ${db} (REDIS_DB), pas ${EXPECTED_DB}.`);
  console.error('             Ce script ne supprime des clés que dans la base de Redis Shield.');
  redis.disconnect();
  process.exit(2);
}

/** Attend que la connexion soit prête (enableOfflineQueue: false => pas de commande avant). */
function waitForRedis(timeoutMs = 3000) {
  if (redis.status === 'ready') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Redis injoignable (vérifiez : sudo systemctl status redis-server)')), timeoutMs);
    redis.once('ready', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** SCAN MATCH <motif> puis DEL par paquets de 100. Renvoie le nombre de clés supprimées. */
async function deletePattern(pattern) {
  const keys = await scanKeys(pattern); // SCAN : parcours par petits lots, Redis reste disponible
  let deleted = 0;
  for (let i = 0; i < keys.length; i += 100) {
    deleted += await redis.del(...keys.slice(i, i + 100)); // DEL k1 k2 … : renvoie le nombre supprimé
  }
  return deleted;
}

async function main() {
  await waitForRedis();
  const summary = [];

  // ---- 1. Compteurs des clients (les deux algorithmes) ----
  summary.push({ quoi: 'Compteurs fenêtre fixe', 'clé / motif': 'ratelimit:*', supprimées: await deletePattern('ratelimit:*') });
  summary.push({ quoi: 'Compteurs fenêtre glissante', 'clé / motif': 'slidingwindow:*', supprimées: await deletePattern('slidingwindow:*') });

  // ---- 2. Graphique : une clé par seconde ----
  summary.push({ quoi: 'Graphique (1 clé / seconde)', 'clé / motif': `${TIMELINE_PREFIX}*`, supprimées: await deletePattern(`${TIMELINE_PREFIX}*`) });

  // ---- 3. Clés uniques : statistiques, journal, historique ----
  // XLEN / LLEN avant suppression : pour afficher ce qui est effacé (nombre d'entrées)
  const keys = [];
  for (const source of SOURCES) {
    const label = source === 'real' ? 'réel' : 'test';
    keys.push([`Statistiques (${label})`, statsKey(source), '']);
    keys.push([`Journal ${label} (List)`, logKey(source), ` (${await redis.llen(logKey(source))} entrées)`]);
  }
  keys.push(['Historique des tests (Stream)', HISTORY_KEY, ` (${await redis.xlen(HISTORY_KEY)} entrées)`]);
  // Anciennes clés d'avant la séparation réel / test (stats:global, log:requests)
  for (const k of LEGACY_KEYS) keys.push(['Ancienne clé', k, '']);
  for (const [quoi, key, detail] of keys) {
    const n = await redis.del(key); // 1 si la clé existait, 0 sinon
    summary.push({ quoi: quoi + (n ? detail : ''), 'clé / motif': key, supprimées: n });
  }

  // ---- 4. Règles par défaut ----
  // MULTI : DEL puis HSET s'exécutent d'un bloc. Le serveur ne peut pas lire rules:routes "vide"
  // entre les deux (il appliquerait alors la limite par défaut du .env à /api/login).
  const before = await redis.hgetall(RULES_KEY);
  await redis.multi()
    .del(RULES_KEY) // enlève aussi les routes ajoutées depuis le dashboard
    .hset(RULES_KEY, DEFAULT_RULES) // HSET rules:routes /api/products 30 /api/data 30 /api/login 5
    .exec();
  const after = await redis.hgetall(RULES_KEY);
  const changed = JSON.stringify(before) !== JSON.stringify(after);
  summary.push({ quoi: `Règles par défaut${changed ? ' (modifiées → rétablies)' : ' (déjà par défaut)'}`, 'clé / motif': RULES_KEY, supprimées: '—' });

  // ---- Résumé ----
  console.log(`\n[Reset démo] Base Redis ${db} remise à zéro :`);
  console.table(summary);
  console.log('[Reset démo] Règles actuelles (HGETALL rules:routes) :');
  console.table(after);
  // DBSIZE : nombre de clés restant dans la base 1 (il ne doit rester que rules:routes)
  console.log(`[Reset démo] Clés restantes dans la base ${db} (DBSIZE) : ${await redis.dbsize()}`);
}

main()
  .then(() => redis.quit())
  .catch((err) => {
    console.error(`[Reset démo] Échec : ${err.message}`);
    redis.disconnect();
    process.exitCode = 1;
  });
