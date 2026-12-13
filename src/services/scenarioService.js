// ============================================================
// scenarioService.js — Lancer les scénarios de test Python depuis le dashboard
// ============================================================
// POST /admin/run/:scenario exécute le script Python correspondant (dossier tests/)
// avec child_process.execFile :
//  - execFile (et non exec) : AUCUN shell n'est lancé, les arguments ne sont jamais
//    interprétés => pas d'injection de commande possible.
//  - le nom du scénario est cherché dans une LISTE BLANCHE (SCENARIOS) : impossible
//    de lancer un autre fichier.
//  - un seul scénario à la fois (sinon deux scripts remettraient à zéro les
//    compteurs l'un de l'autre et fausseraient les résultats).
//  - délai maximal (timeout) par scénario : le script est tué s'il le dépasse.
//
// Le script reçoit SHIELD_JSON=1 : il affiche alors une dernière ligne
// "@@SHIELD_JSON@@ {...}" (voir tests/common.py) que l'on renvoie au navigateur.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const TESTS_DIR = path.join(ROOT, 'tests');
// Python de l'environnement virtuel du projet (contient "requests"), sinon python3 du système
const VENV_PYTHON = path.join(ROOT, '.venv', 'bin', 'python');
const PYTHON = fs.existsSync(VENV_PYTHON) ? VENV_PYTHON : 'python3';
const MARKER = '@@SHIELD_JSON@@ ';

// Liste blanche : nom dans l'URL → script, description, délai maximal
const SCENARIOS = {
  normal: {
    script: 'normal.py',
    title: 'Usage normal',
    description: '20 requêtes à la suite sur /api/products : toutes acceptées, Remaining décroît de 29 à 10.',
    timeoutMs: 30000,
  },
  burst: {
    script: 'burst.py',
    title: 'Burst 100',
    description: '100 requêtes en parallèle (10 threads) : exactement 30 × 200 et 70 × 429 grâce à INCR atomique.',
    timeoutMs: 30000,
  },
  reset: {
    script: 'reset.py',
    title: 'Reset TTL',
    description: '35 requêtes, attente de 61 s sans rien faire, puis 1 requête : acceptée car Redis a supprimé la clé (TTL). ≈ 65 s.',
    timeoutMs: 100000,
  },
  multi: {
    script: 'multi_clients.py',
    title: 'Multi-clients',
    description: '3 IP simulées (X-Forwarded-For) en même temps : seule 10.0.0.1 (40 requêtes) est bloquée.',
    timeoutMs: 30000,
  },
  bruteforce: {
    script: 'bruteforce.py',
    title: 'Force brute /api/login',
    description: '8 mots de passe faux puis le bon : 5 × 401, puis 429 dès la 6e tentative, même avec le bon mot de passe.',
    timeoutMs: 30000,
  },
  frontiere: {
    script: 'frontiere.py',
    title: 'Frontière',
    description: 'Rafale juste avant et juste après la fin de la fenêtre : la fixe accepte ≈ 2 × la limite, la glissante non. ≈ 62 s.',
    timeoutMs: 120000,
  },
};

let running = null; // nom du scénario en cours, ou null
const lastResults = {}; // dernier résultat de chaque scénario (en mémoire)

/** Liste des scénarios pour le dashboard (sans les noms de fichiers). */
function listScenarios() {
  return {
    running,
    scenarios: Object.entries(SCENARIOS).map(([id, s]) => ({
      id,
      title: s.title,
      description: s.description,
      timeoutMs: s.timeoutMs,
      last: lastResults[id] || null,
    })),
  };
}

function isKnown(name) {
  return Object.hasOwn(SCENARIOS, name);
}

/**
 * Lance un scénario. Renvoie une promesse du résultat JSON.
 * Lève une erreur avec .status = 409 si un scénario tourne déjà.
 */
function runScenario(name, baseUrl) {
  if (running) {
    const err = new Error(`Le scénario "${running}" est déjà en cours`);
    err.status = 409;
    return Promise.reject(err);
  }
  const s = SCENARIOS[name];
  running = name;
  const startedAt = Date.now();

  return new Promise((resolve, reject) => {
    execFile(
      PYTHON,
      [path.join(TESTS_DIR, s.script)],
      {
        cwd: ROOT,
        timeout: s.timeoutMs, // tue le script (SIGTERM) s'il dépasse ce délai
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, BASE_URL: baseUrl, SHIELD_JSON: '1', PYTHONIOENCODING: 'utf-8' },
      },
      (error, stdout, stderr) => {
        running = null;
        const durationMs = Date.now() - startedAt;

        // Délai dépassé : execFile a tué le processus
        if (error && error.killed) {
          const err = new Error(`Délai dépassé (${s.timeoutMs / 1000} s) : scénario interrompu`);
          err.status = 504;
          return reject(err);
        }

        // Code de sortie 1 (NON CONFORME) n'est pas une panne : on lit quand même le résultat
        const line = stdout.split('\n').find((l) => l.startsWith(MARKER));
        if (!line) {
          const err = new Error(`Le script n'a pas produit de résultat (code ${error ? error.code : 0}) : ${(stderr || stdout).trim().slice(-300)}`);
          err.status = 500;
          return reject(err);
        }

        const parsed = JSON.parse(line.slice(MARKER.length));
        // Test ignoré (ex. TRUST_PROXY désactivé) : 412 Precondition Failed + la raison
        if (parsed.skipped) {
          const err = new Error(`Test ignoré : ${parsed.reason}`);
          err.status = 412;
          return reject(err);
        }

        const result = {
          scenario: name,
          title: s.title,
          finishedAt: Date.now(),
          durationMs,
          ...parsed,
        };
        result.verdict = result.conform ? 'CONFORME' : 'NON CONFORME';
        lastResults[name] = result;
        resolve(result);
      },
    );
  });
}

module.exports = { SCENARIOS, listScenarios, isKnown, runScenario };
