// ============================================================
// server.js — Point d'entrée de l'application Redis Shield
// ============================================================

// 1) Charger les variables du fichier .env dans process.env.
//    DOIT être fait en premier, avant de charger redisClient (qui lit process.env).
//    quiet: true => évite le message d'information affiché par dotenv.
require('dotenv').config({ quiet: true });

const path = require('path');
const express = require('express');
const apiRoutes = require('./routes/apiRoutes');
const adminRoutes = require('./routes/adminRoutes');
const { fixedWindowLimiter } = require('./middleware/rateLimiter');
const { slidingWindowLimiter } = require('./middleware/slidingWindowLimiter');
const { getAlgorithm, ensureDefaultRules } = require('./services/rulesService');
const { redis } = require('./redisClient');
// Journal des requêtes (Lists log:real / log:test) et inspecteur des commandes Redis
const { startTracking } = require('./services/journalService');

// À chaque connexion ET reconnexion à Redis ("ready") : on recrée les règles
// par défaut manquantes (HSETNX), sans toucher à celles déjà modifiées.
// Utile si Redis a redémarré en perdant ses données.
redis.on('ready', async () => {
  try {
    const restored = await ensureDefaultRules();
    if (restored.length > 0) {
      console.log(`[Règles] Règles par défaut recréées (HSETNX) : ${restored.join(', ')}`);
    }
  } catch (err) {
    console.warn(`[Règles] Impossible de vérifier les règles par défaut : ${err.message}`);
  }
});

// Aiguillage : à chaque requête, on choisit l'algorithme actif
// ("fixed" ou "sliding", modifiable à chaud par PUT /admin/algorithm).
function rateLimiter(req, res, next) {
  // Prépare la trace de la requête ; l'entrée du journal est écrite quand la réponse est envoyée
  startTracking(req, res);
  if (getAlgorithm() === 'sliding') {
    return slidingWindowLimiter(req, res, next);
  }
  return fixedWindowLimiter(req, res, next);
}

const app = express();
const PORT = Number(process.env.PORT) || 3000;

// "trust proxy" : faut-il croire le header X-Forwarded-For pour connaître l'IP du client ?
// Ce header est écrit LIBREMENT par le client : le croire sans raison permettrait à un attaquant
// de changer d'IP à chaque requête et d'obtenir un compteur neuf à chaque fois (limite contournée).
// Il n'est utile que derrière un proxy (Nginx…), où toutes les connexions viennent du proxy.
//
// Valeurs acceptées (variable TRUST_PROXY du .env) :
//  - absente, vide ou "false" : JAMAIS (valeur par défaut) → req.ip = IP réelle de la connexion TCP
//  - "loopback" : seulement si la connexion vient de 127.0.0.1 / ::1 (proxy local, tests multi-clients)
//  - une liste d'IP de proxys, ex. "10.0.0.5" ou "10.0.0.5,10.0.0.6"
//  - "true" est REFUSÉ : il ferait confiance à n'importe qui.
function parseTrustProxy(value) {
  const v = (value || '').trim();
  if (v === '' || v === 'false') return false;
  if (v === 'true') {
    throw new Error('TRUST_PROXY=true est refusé : tout client pourrait choisir son IP. Utilisez false, loopback ou l\'IP du proxy.');
  }
  return v; // "loopback" ou liste d'IP : Express sait les interpréter
}
app.set('trust proxy', parseTrustProxy(process.env.TRUST_PROXY));

// 2) Middleware qui lit le corps des requêtes JSON (utile pour /api/login et /admin/rules).
//    Après ce middleware, le JSON envoyé par le client est disponible dans req.body.
app.use(express.json());

// Dashboard : express.static sert les fichiers du dossier public/ tels quels.
// GET / renvoie public/index.html, GET /dashboard.js renvoie public/dashboard.js.
// path.join(__dirname, ...) : chemin absolu, fonctionne quel que soit le dossier de lancement.
app.use(express.static(path.join(__dirname, '..', 'public')));

// 3) Routes d'administration (stats, clients, reset, rules, health).
//    Montées sous /admin, donc PAS soumises au rate limiter.
app.use('/admin', adminRoutes);

// API protégée : toutes les routes de apiRoutes.js sont préfixées par /api
// (router.get('/products') devient GET /api/products).
// Ordre important : Express exécute les middlewares de gauche à droite.
// rateLimiter passe EN PREMIER : s'il répond 429, apiRoutes n'est jamais appelé.
app.use('/api', rateLimiter, apiRoutes);

// 4) Route inconnue => 404 en JSON (au lieu de la page HTML par défaut d'Express).
app.use((req, res) => {
  res.status(404).json({ error: 'Route introuvable', path: req.originalUrl });
});

// 5) Gestionnaire d'erreurs global : attrape toute exception non gérée dans une route.
//    Express le reconnaît comme gestionnaire d'erreurs parce qu'il a 4 paramètres (err, req, res, next).
//    Exemple : JSON mal formé envoyé par le client => err.type === 'entity.parse.failed'.
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'JSON invalide dans le corps de la requête' });
  }
  console.error('[Serveur] Erreur inattendue :', err);
  res.status(500).json({ error: 'Erreur interne du serveur' });
});

// 6) Démarrage du serveur HTTP.
//    Le serveur démarre même si Redis est arrêté : ioredis se reconnectera tout seul.
//    Express 5 passe l'éventuelle erreur de démarrage au callback (ex. port déjà utilisé).
app.listen(PORT, (err) => {
  if (err) {
    // EADDRINUSE : un autre programme (souvent un autre "npm run dev") écoute déjà sur ce port
    console.error(`[Serveur] Impossible de démarrer sur le port ${PORT} : ${err.code || err.message}`);
    if (err.code === 'EADDRINUSE') {
      console.error('[Serveur] Un autre serveur tourne déjà. Arrêtez-le (Ctrl+C) ou changez PORT dans .env.');
    }
    process.exit(1);
  }
  console.log(`[Serveur] Redis Shield démarré sur http://localhost:${PORT}`);
});
