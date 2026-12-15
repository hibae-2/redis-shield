// ============================================================
// adminRoutes.js — Routes d'administration (utilisées par le dashboard)
// ============================================================
//  GET  /admin/health   état de Redis (PING + latence)
//  GET  /admin/stats    statistiques par source : { real, test, all } (stats:real + stats:test)
//  GET  /admin/clients  compteurs actifs par IP et route (SCAN + GET + TTL)
//  POST /admin/reset    remise à zéro (SCAN + DEL)       ?scope=all|counters|stats|real|test
//  GET  /admin/rules    règles par route (HGETALL rules:routes)
//  PUT  /admin/rules    modifier une règle (HSET)         body: { "route": "/api/login", "limit": 5 }
//  GET  /admin/algorithm  algorithme actif (fixed | sliding)
//  PUT  /admin/algorithm  changer d'algorithme à chaud      body: { "algorithm": "sliding" }
//  GET  /admin/events   flux SSE des alertes (Redis SUBSCRIBE alerts → navigateur)
//  GET  /admin/logs     journal des 50 dernières requêtes (?source=real|test|all ; LRANGE log:<source> 0 49)
//  GET  /admin/timeline requêtes acceptées / bloquées par seconde (pipeline HMGET stats:sec:*)
//  GET  /admin/scenarios  liste des scénarios de test + dernier résultat
//  POST /admin/run/:scenario  lance un script Python de tests/ et renvoie son résultat JSON
//
// Ces routes ne passent PAS par le rate limiter (elles ne sont pas sous /api).

const os = require('os');
const express = require('express');
const { redis, isRedisReady } = require('../redisClient');
const { getClientIp } = require('../middleware/rateLimiter');
const metrics = require('../services/metricsService');
const rules = require('../services/rulesService');
const journal = require('../services/journalService');
const { sseHandler } = require('../services/alertsService');
const scenarios = require('../services/scenarioService');

const router = express.Router();

// ------------------------------------------------------------
// GET /admin/health — toujours disponible, même si Redis est en panne
// ------------------------------------------------------------
router.get('/health', async (req, res) => {
  const start = Date.now();
  try {
    // PING : Redis répond "PONG" s'il fonctionne. On mesure le temps de réponse.
    const pong = await redis.ping();
    res.json({
      status: 'ok',
      redis: { connected: true, reply: pong, latencyMs: Date.now() - start },
      algorithm: rules.getAlgorithm(),
      // X-Forwarded-For est-il pris en compte ? (utilisé par les tests multi-clients et frontière)
      trustProxy: req.app.get('trust proxy') !== false,
      // Heure du SERVEUR en ISO 8601 UTC : le dashboard affiche toutes les heures à partir du serveur
      serverTime: new Date().toISOString(),
      // Décalage du fuseau du SERVEUR par rapport à UTC, en minutes (0 pour Etc/UTC, 60 pour UTC+1).
      // getTimezoneOffset() renvoie l'inverse (UTC − heure locale), d'où le signe "-".
      // Le dashboard l'utilise pour afficher l'heure du serveur, quel que soit le fuseau du navigateur.
      utcOffsetMinutes: -new Date().getTimezoneOffset(),
      // IP de celui qui appelle, telle que le limiteur la voit (même fonction que le middleware)
      yourIp: getClientIp(req),
      // Adresses IPv4 de la VM sur le réseau (hors 127.0.0.1) et port du serveur : le dashboard
      // s'en sert pour proposer l'URL http://<IP de la VM>:<port>/api/products (vraie IP du client)
      serverIps: Object.values(os.networkInterfaces()).flat()
        .filter((a) => a && a.family === 'IPv4' && !a.internal)
        .map((a) => a.address),
      port: req.socket.localPort,
    });
  } catch (err) {
    // 503 Service Unavailable : le serveur tourne mais une dépendance est en panne
    res.status(503).json({
      status: 'degraded',
      redis: { connected: false, state: redis.status, error: err.message },
      mode: 'fail-open',
    });
  }
});

// ------------------------------------------------------------
// GET / PUT /admin/algorithm — n'utilise pas Redis (valeur en mémoire),
// donc placé AVANT la garde : on peut changer d'algorithme même pendant une panne.
// ------------------------------------------------------------
router.get('/algorithm', (req, res) => {
  res.json({ algorithm: rules.getAlgorithm(), available: rules.ALGORITHMS });
});

router.put('/algorithm', (req, res) => {
  const { algorithm } = req.body || {};
  // Validation : setAlgorithm renvoie false si la valeur n'est pas "fixed" ou "sliding"
  if (typeof algorithm !== 'string' || !rules.setAlgorithm(algorithm)) {
    return res.status(400).json({ error: 'Algorithme invalide', allowed: rules.ALGORITHMS });
  }
  console.log(`[Admin] Algorithme actif : ${algorithm}`);
  res.json({ message: 'Algorithme modifié', algorithm });
});

// ------------------------------------------------------------
// GET /admin/events — Server-Sent Events. Placé AVANT la garde : le navigateur reste
// connecté pendant une panne de Redis et recevra de nouveau les alertes à la reprise.
// ------------------------------------------------------------
router.get('/events', sseHandler);

// GET /admin/scenarios — liste + dernier résultat (lu dans le Stream tests:runs si Redis répond)
router.get('/scenarios', async (req, res) => {
  res.json(await scenarios.listScenarios());
});

// ------------------------------------------------------------
// Garde : les routes suivantes ont besoin de Redis.
// S'il est déconnecté, on répond tout de suite 503 avec un message clair.
// ------------------------------------------------------------
router.use((req, res, next) => {
  if (!isRedisReady()) {
    return res.status(503).json({ error: 'Redis indisponible', state: redis.status });
  }
  next();
});

// ------------------------------------------------------------
// GET /admin/stats
// ------------------------------------------------------------
router.get('/stats', async (req, res) => {
  res.json(await metrics.getStats());
});

// ------------------------------------------------------------
// GET /admin/clients
// ------------------------------------------------------------
router.get('/clients', async (req, res) => {
  const clients = await metrics.listClients();
  res.json({ count: clients.length, clients });
});

// ------------------------------------------------------------
// GET /admin/logs — journal (List Redis), la requête la plus récente en premier
// ------------------------------------------------------------
router.get('/logs', async (req, res) => {
  // ?source=real|test|all (par défaut : real, le trafic réel)
  const source = metrics.parseSource(req.query.source);
  if (!source) return res.status(400).json({ error: 'Paramètre source invalide', allowed: ['real', 'test', 'all'] });
  const entries = await journal.getJournal(source);
  res.json({ source, max: journal.LOG_SIZE, count: entries.length, entries });
});

// ------------------------------------------------------------
// GET /admin/timeline — 60 dernières secondes, pour le graphique Chart.js
// ------------------------------------------------------------
router.get('/timeline', async (req, res) => {
  // ?range=60|300|900 (secondes) ; par défaut 60. Toute autre valeur => 400
  const range = req.query.range === undefined ? 60 : Number(req.query.range);
  if (!metrics.TIMELINE_RANGES.includes(range)) {
    return res.status(400).json({ error: 'Paramètre range invalide', allowed: metrics.TIMELINE_RANGES });
  }
  const source = metrics.parseSource(req.query.source);
  if (!source) return res.status(400).json({ error: 'Paramètre source invalide', allowed: ['real', 'test', 'all'] });
  res.json(await metrics.getTimeline(range, source));
});

// ------------------------------------------------------------
// GET /admin/history — historique des tests (XREVRANGE tests:runs + - COUNT 50)
// ------------------------------------------------------------
router.get('/history', async (req, res) => {
  const runs = await scenarios.getHistory(50);
  res.json({ key: scenarios.HISTORY_KEY, count: runs.length, runs });
});

// ------------------------------------------------------------
// POST /admin/run/:scenario — placé APRÈS la garde : sans Redis, les scénarios n'ont pas de sens
// ------------------------------------------------------------
router.post('/run/:scenario', async (req, res) => {
  const name = req.params.scenario;
  // Validation : seuls les noms de la liste blanche sont acceptés
  if (!scenarios.isKnown(name)) {
    return res.status(404).json({ error: 'Scénario inconnu', allowed: Object.keys(scenarios.SCENARIOS) });
  }
  // Le script interroge CE serveur, sur le port où il a reçu la requête (127.0.0.1 = loopback,
  // indispensable pour que X-Forwarded-For soit accepté par multi_clients.py et frontiere.py)
  const baseUrl = `http://127.0.0.1:${req.socket.localPort}`;
  console.log(`[Admin] Scénario lancé : ${name}`);
  try {
    const result = await scenarios.runScenario(name, baseUrl);
    console.log(`[Admin] Scénario ${name} terminé : ${result.verdict} (${result.ok} × 200, ${result.blocked} × 429)`);
    res.json(result);
  } catch (err) {
    console.warn(`[Admin] Scénario ${name} : ${err.message}`);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ------------------------------------------------------------
// POST /admin/reset?scope=all|counters|stats|real|test   (par défaut : all)
// ------------------------------------------------------------
const RESET_SCOPES = ['all', 'counters', 'stats', 'real', 'test'];

router.post('/reset', async (req, res) => {
  const scope = req.query.scope === undefined ? 'all' : req.query.scope;
  // Validation : scope doit être une des 5 valeurs autorisées (RESET_SCOPES)
  if (typeof scope !== 'string' || !RESET_SCOPES.includes(scope)) {
    return res.status(400).json({ error: 'Paramètre scope invalide', allowed: RESET_SCOPES });
  }
  const result = await metrics.reset(scope);
  console.log(`[Admin] Reset (${scope}) : ${result.countersDeleted} compteur(s) supprimé(s)`);
  res.json({ message: 'Réinitialisation effectuée', scope, ...result });
});

// ------------------------------------------------------------
// GET /admin/rules
// ------------------------------------------------------------
router.get('/rules', async (req, res) => {
  res.json({ defaultLimit: rules.DEFAULT_LIMIT, rules: await rules.getAllRules() });
});

// ------------------------------------------------------------
// PUT /admin/rules   body JSON : { "route": "/api/login", "limit": 5 }
// ------------------------------------------------------------
// Route acceptée : /api/ suivi d'un seul segment (lettres, chiffres, - ou _)
const ROUTE_REGEX = /^\/api\/[a-zA-Z0-9_-]+$/;

router.put('/rules', async (req, res) => {
  const { route, limit } = req.body || {};

  // Validation de la route
  if (typeof route !== 'string' || !ROUTE_REGEX.test(route)) {
    return res.status(400).json({
      error: 'Route invalide',
      expected: 'format /api/<nom>, ex. /api/login',
    });
  }

  // Validation de la limite (entier entre 1 et 10000)
  const parsedLimit = rules.parseLimit(limit);
  if (parsedLimit === null) {
    return res.status(400).json({
      error: 'Limite invalide',
      expected: `entier entre ${rules.MIN_LIMIT} et ${rules.MAX_LIMIT}`,
    });
  }

  // HSET rules:routes <route> <limite> — pris en compte dès la requête suivante
  await rules.setRule(route, parsedLimit);
  console.log(`[Admin] Règle modifiée : ${route} = ${parsedLimit}`);
  res.json({ message: 'Règle enregistrée', route, limit: parsedLimit, rules: await rules.getAllRules() });
});

// ------------------------------------------------------------
// Gestion des erreurs propre aux routes admin.
// Express 5 transmet automatiquement ici les erreurs des fonctions async.
// Une erreur Redis (coupure en pleine requête, délai dépassé) => 503.
// ------------------------------------------------------------
router.use((err, req, res, next) => {
  console.error(`[Admin] Erreur sur ${req.method} ${req.originalUrl} : ${err.message}`);
  res.status(503).json({ error: 'Redis indisponible ou erreur Redis', details: err.message });
});

module.exports = router;
