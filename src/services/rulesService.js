// ============================================================
// rulesService.js — Règles de limitation par route (Hash Redis)
// ============================================================
// Les limites ne sont PAS écrites dans le code : elles sont stockées dans Redis,
// dans un Hash (un "dictionnaire" champ → valeur sous une seule clé) :
//
//   rules:routes
//     /api/products → "30"
//     /api/data     → "30"
//     /api/login    → "5"
//
// Le middleware relit la règle à CHAQUE requête (HGET) : modifier une limite
// avec redis-cli ou la route admin prend effet immédiatement, sans redémarrer.

const { redis } = require('../redisClient');

const RULES_KEY = 'rules:routes';
const DEFAULT_LIMIT = Number(process.env.RATE_LIMIT_DEFAULT) || 30;

// Bornes autorisées pour une limite (évite 0, des négatifs ou des valeurs absurdes)
const MIN_LIMIT = 1;
const MAX_LIMIT = 10000;

// Règles par défaut, utilisées par scripts/init_redis.js
const DEFAULT_RULES = {
  '/api/products': 30,
  '/api/data': 30,
  '/api/login': 5,
};

/**
 * Vérifie qu'une valeur est une limite valide (entier entre 1 et 10000).
 * Accepte un nombre (30) ou une chaîne de chiffres ("30").
 * Renvoie le nombre, ou null si la valeur est invalide.
 */
function parseLimit(value) {
  if (typeof value === 'number' && Number.isInteger(value)) {
    return value >= MIN_LIMIT && value <= MAX_LIMIT ? value : null;
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const n = Number(value);
    return n >= MIN_LIMIT && n <= MAX_LIMIT ? n : null;
  }
  return null;
}

/**
 * Renvoie la limite à appliquer pour une route.
 * HGET rules:routes <route>  → "30", ou null si la route n'a pas de règle.
 * Si aucune règle (ou une valeur corrompue) => limite par défaut du .env.
 */
async function getLimitForRoute(route) {
  // HGET : lit UN champ du Hash. Renvoie null si le champ n'existe pas.
  const value = await redis.hget(RULES_KEY, route);
  const limit = parseLimit(value);
  return limit === null ? DEFAULT_LIMIT : limit;
}

/**
 * Renvoie toutes les règles sous forme d'objet { route: limite }.
 * HGETALL rules:routes → { "/api/products": "30", ... } (valeurs en texte)
 */
async function getAllRules() {
  // HGETALL : lit TOUS les champs et valeurs du Hash en une seule commande.
  const raw = await redis.hgetall(RULES_KEY);
  const rules = {};
  for (const [route, value] of Object.entries(raw)) {
    rules[route] = Number(value); // conversion texte → nombre pour le JSON
  }
  return rules;
}

/**
 * Crée ou modifie la règle d'une route (utilisé par PUT /admin/rules, étape 6).
 * HSET rules:routes <route> <limite>
 */
async function setRule(route, limit) {
  // HSET : écrit un champ du Hash (le crée s'il n'existe pas, l'écrase sinon).
  await redis.hset(RULES_KEY, route, limit);
}

// ------------------------------------------------------------
// Algorithme actif : "fixed" (fenêtre fixe) ou "sliding" (fenêtre glissante)
// Valeur initiale : variable RATE_LIMIT_ALGORITHM du .env.
// Modifiable à chaud par PUT /admin/algorithm.
// Stocké EN MÉMOIRE (variable) : simple et sans coût, mais propre à ce processus
// et remis à la valeur du .env au redémarrage.
// ------------------------------------------------------------
const ALGORITHMS = ['fixed', 'sliding'];
let currentAlgorithm = ALGORITHMS.includes(process.env.RATE_LIMIT_ALGORITHM)
  ? process.env.RATE_LIMIT_ALGORITHM
  : 'fixed';

function getAlgorithm() {
  return currentAlgorithm;
}

function setAlgorithm(name) {
  if (!ALGORITHMS.includes(name)) return false;
  currentAlgorithm = name;
  return true;
}

module.exports = {
  ALGORITHMS,
  getAlgorithm,
  setAlgorithm,
  RULES_KEY,
  DEFAULT_RULES,
  DEFAULT_LIMIT,
  MIN_LIMIT,
  MAX_LIMIT,
  parseLimit,
  getLimitForRoute,
  getAllRules,
  setRule,
};
