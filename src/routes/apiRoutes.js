// ============================================================
// apiRoutes.js — API REST "métier" à protéger
// ============================================================
// Ces routes représentent l'API qu'on veut protéger contre les abus.
// Elles ne parlent PAS à Redis : c'est le middleware de rate limiting
// (étape 3) qui se placera DEVANT elles et utilisera Redis.
// Toutes les données sont fictives.

const express = require('express');
const router = express.Router();

// ------------------------------------------------------------
// Données fictives (catalogue de produits)
// ------------------------------------------------------------
const PRODUCTS = [
  { id: 1, name: 'Clavier mécanique', category: 'informatique', price: 79.9 },
  { id: 2, name: 'Souris sans fil', category: 'informatique', price: 24.5 },
  { id: 3, name: 'Casque audio', category: 'audio', price: 59.0 },
  { id: 4, name: 'Enceinte Bluetooth', category: 'audio', price: 39.99 },
  { id: 5, name: 'Lampe de bureau', category: 'maison', price: 19.9 },
];
// Liste des catégories autorisées (sert à valider le paramètre ?category=)
const CATEGORIES = [...new Set(PRODUCTS.map((p) => p.category))];

// ------------------------------------------------------------
// GET /api/products  — liste des produits
// Paramètre optionnel : ?category=audio  (filtre)
// ------------------------------------------------------------
router.get('/products', (req, res) => {
  const { category } = req.query;

  // Pas de filtre : on renvoie tout le catalogue
  if (category === undefined) {
    return res.json({ count: PRODUCTS.length, products: PRODUCTS });
  }

  // Validation : la catégorie doit être une chaîne connue
  // (typeof vérifie qu'on n'a pas reçu ?category=a&category=b, qui donnerait un tableau)
  if (typeof category !== 'string' || !CATEGORIES.includes(category)) {
    return res.status(400).json({
      error: 'Catégorie invalide',
      allowed: CATEGORIES,
    });
  }

  const filtered = PRODUCTS.filter((p) => p.category === category);
  res.json({ count: filtered.length, products: filtered });
});

// ------------------------------------------------------------
// GET /api/products/:id  — un produit précis
// ------------------------------------------------------------
router.get('/products/:id', (req, res) => {
  // Validation : l'id doit être un entier positif (ex. "abc" ou "-3" => 400)
  if (!/^\d+$/.test(req.params.id)) {
    return res.status(400).json({ error: "L'identifiant doit être un entier positif" });
  }

  const id = Number(req.params.id);
  const product = PRODUCTS.find((p) => p.id === id);

  // Produit inexistant => 404
  if (!product) {
    return res.status(404).json({ error: `Produit ${id} introuvable` });
  }
  res.json(product);
});

// ------------------------------------------------------------
// GET /api/data  — données fictives (ex. mesures d'un capteur)
// ------------------------------------------------------------
router.get('/data', (req, res) => {
  res.json({
    source: 'capteur-demo',
    generatedAt: new Date().toISOString(),
    // Valeurs aléatoires : chaque appel renvoie des données différentes
    temperature: Number((18 + Math.random() * 6).toFixed(1)),
    humidity: Math.round(40 + Math.random() * 20),
  });
});

// ------------------------------------------------------------
// POST /api/login  — authentification (compte de démonstration)
// Corps attendu (JSON) : { "username": "...", "password": "..." }
// 400 = requête mal formée / champs manquants
// 401 = identifiants incorrects
// 200 = connexion réussie
// ------------------------------------------------------------
router.post('/login', (req, res) => {
  // Si aucun corps JSON n'est envoyé, req.body vaut undefined en Express 5
  // => on remplace par un objet vide pour éviter un plantage.
  const { username, password } = req.body || {};

  // Validation des entrées : les deux champs doivent être des chaînes non vides
  const champsManquants = [];
  if (typeof username !== 'string' || username.trim() === '') champsManquants.push('username');
  if (typeof password !== 'string' || password === '') champsManquants.push('password');

  if (champsManquants.length > 0) {
    return res.status(400).json({ error: 'Champs manquants ou invalides', fields: champsManquants });
  }

  // Limite de longueur : refuse les valeurs anormalement longues
  if (username.length > 50 || password.length > 100) {
    return res.status(400).json({ error: 'Champs trop longs' });
  }

  // Identifiants de démonstration lus dans .env (jamais écrits dans le code)
  const demoUser = process.env.DEMO_USERNAME;
  const demoPass = process.env.DEMO_PASSWORD;

  // Si le .env n'est pas configuré, c'est une erreur côté serveur (500)
  if (!demoUser || !demoPass) {
    console.error('[Login] DEMO_USERNAME / DEMO_PASSWORD absents du fichier .env');
    return res.status(500).json({ error: 'Authentification non configurée sur le serveur' });
  }

  // Mauvais identifiants => 401. Message volontairement vague :
  // on ne dit pas si c'est le nom OU le mot de passe qui est faux.
  if (username.trim() !== demoUser || password !== demoPass) {
    return res.status(401).json({ error: 'Identifiants incorrects' });
  }

  res.json({ message: 'Connexion réussie', user: demoUser });
});

module.exports = router;
