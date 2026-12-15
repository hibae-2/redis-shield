// ============================================================
// redisClient.js — Connexion unique à Redis (partagée par tout le projet)
// ============================================================
// On crée UNE seule connexion ioredis et on l'exporte.
// Tous les fichiers qui font require('./redisClient') réutilisent la même :
// pas de nouvelle connexion à chaque requête HTTP (ce serait très lent).

const Redis = require('ioredis');

// Lecture de la configuration depuis les variables d'environnement (.env).
// Valeurs par défaut si une variable n'est pas définie.
const host = process.env.REDIS_HOST || '127.0.0.1';
const port = Number(process.env.REDIS_PORT) || 6379;
// Mot de passe : utilisé seulement s'il est renseigné (chaîne vide => pas de mot de passe)
const password = process.env.REDIS_PASSWORD || undefined;

// Numéro de base Redis (0 à 15 par défaut). Redis Shield utilise sa propre base
// (1) pour ne jamais mélanger ses clés avec celles d'autres projets (base 0).
// Validation : un entier positif, sinon on arrête tout de suite avec un message clair
// (mieux vaut refuser de démarrer que d'écrire dans la mauvaise base).
// Base par défaut = 1 (la base du projet), JAMAIS 0 : si REDIS_DB est absent ou vide
// (fichier .env oublié…), on ne risque pas d'écrire dans la base 0 d'un autre projet.
const DEFAULT_DB = '1';
const dbMissing = (process.env.REDIS_DB ?? '').trim() === '';
const dbRaw = dbMissing ? DEFAULT_DB : process.env.REDIS_DB.trim();
if (dbMissing) {
  console.warn(`[Redis] REDIS_DB absent du .env : base ${DEFAULT_DB} utilisée par défaut (jamais la base 0).`);
}
if (!/^\d+$/.test(dbRaw)) {
  throw new Error(`REDIS_DB invalide ("${dbRaw}") : un entier est attendu, ex. REDIS_DB=1`);
}
const db = Number(dbRaw);

const redis = new Redis({
  host,
  port,
  password,

  // SELECT <db> : ioredis envoie cette commande automatiquement à chaque
  // (re)connexion, donc même après une panne on reste dans la bonne base.
  db,

  // Si Redis ne répond pas, on ne réessaie la commande qu'UNE fois puis on
  // renvoie une erreur. Sans ça, ioredis réessaie 20 fois et la requête HTTP
  // resterait bloquée longtemps => impossible de faire du Fail-Open (étape 4).
  maxRetriesPerRequest: 1,

  // Quand Redis est déconnecté, ioredis met par défaut les commandes en file
  // d'attente jusqu'à la reconnexion. On désactive ça : une commande envoyée
  // pendant une panne échoue IMMÉDIATEMENT, et le middleware peut réagir tout de suite.
  enableOfflineQueue: false,

  // Si Redis est connecté mais ne répond pas (serveur saturé, réseau lent),
  // une commande échoue au bout de 500 ms au lieu d'attendre indéfiniment.
  // Ainsi le Fail-Open ne ralentit jamais une requête de plus d'une demi-seconde.
  commandTimeout: 500,

  // Stratégie de reconnexion : ioredis réessaie de se connecter en boucle.
  // "times" = numéro de la tentative. On attend 200 ms, 400 ms… plafonné à 2 s.
  // Ainsi, quand on relance Redis, l'application se reconnecte toute seule.
  retryStrategy(times) {
    return Math.min(times * 200, 2000);
  },
});

// ---- Événements de connexion (pour savoir dans la console ce qui se passe) ----

// Pour ne pas afficher la même erreur toutes les 2 s pendant une panne,
// on mémorise si on a déjà signalé l'erreur.
let errorAlreadyLogged = false;

// "ready" : la connexion est établie et Redis accepte les commandes.
redis.on('ready', () => {
  errorAlreadyLogged = false;
  console.log(`[Redis] Connecté à ${host}:${port} (base ${db})`);
});

// "error" : il FAUT écouter cet événement, sinon Node affiche
// "Unhandled error event" à chaque tentative de reconnexion.
redis.on('error', (err) => {
  if (!errorAlreadyLogged) {
    console.error(`[Redis] Erreur de connexion : ${err.message}`);
    errorAlreadyLogged = true;
  }
});

// "reconnecting" : ioredis tente de se reconnecter (après une coupure).
redis.on('reconnecting', (delay) => {
  if (!errorAlreadyLogged) {
    console.warn(`[Redis] Reconnexion dans ${delay} ms...`);
  }
});

// Petite fonction utilitaire : Redis est-il utilisable en ce moment ?
// redis.status vaut "ready" quand tout va bien (sinon "connecting", "reconnecting", "end"...).
function isRedisReady() {
  return redis.status === 'ready';
}

module.exports = { redis, isRedisReady, db };
