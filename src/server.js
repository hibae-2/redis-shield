// ============================================================
// server.js — Point d'entrée de l'application Redis Shield
// ============================================================

// 1) Charger les variables du fichier .env dans process.env.
//    DOIT être fait en premier, avant de charger redisClient (qui lit process.env).
//    quiet: true => évite le message d'information affiché par dotenv.
require('dotenv').config({ quiet: true });

const express = require('express');
const apiRoutes = require('./routes/apiRoutes');
const adminRoutes = require('./routes/adminRoutes');
const { fixedWindowLimiter } = require('./middleware/rateLimiter');

const app = express();
const PORT = Number(process.env.PORT) || 3000;

// 2) Middleware qui lit le corps des requêtes JSON (utile pour /api/login et /admin/rules).
//    Après ce middleware, le JSON envoyé par le client est disponible dans req.body.
app.use(express.json());

// 3) Routes d'administration (stats, clients, reset, rules, health).
//    Montées sous /admin, donc PAS soumises au rate limiter.
app.use('/admin', adminRoutes);

// API protégée : toutes les routes de apiRoutes.js sont préfixées par /api
// (router.get('/products') devient GET /api/products).
// Ordre important : Express exécute les middlewares de gauche à droite.
// fixedWindowLimiter passe EN PREMIER : s'il répond 429, apiRoutes n'est jamais appelé.
app.use('/api', fixedWindowLimiter, apiRoutes);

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
app.listen(PORT, () => {
  console.log(`[Serveur] Redis Shield démarré sur http://localhost:${PORT}`);
});
