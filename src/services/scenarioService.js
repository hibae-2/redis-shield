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
const { redis } = require('../redisClient');

// Historique des tests : un Redis STREAM (journal d'événements en ajout seul).
// Chaque entrée a un identifiant "<millisecondes>-<n°>" attribué par Redis = sa date exacte.
const HISTORY_KEY = 'tests:runs';
const HISTORY_MAX = 200;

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
    description: '3 IP SIMULÉES (10.0.0.1 à .3, header X-Forwarded-For) en même temps : seule 10.0.0.1 (40 requêtes) est bloquée.',
    simulatedIps: true,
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
    description: 'Rafale juste avant et juste après la fin de la fenêtre : la fixe accepte ≈ 2 × la limite, la glissante non. IP simulées 10.0.9.x. ≈ 62 s.',
    simulatedIps: true,
    timeoutMs: 120000,
  },
};

let running = null; // nom du scénario en cours, ou null

/**
 * Enregistre le résultat d'un scénario dans le Stream.
 * XADD tests:runs MAXLEN ~ 200 * champ valeur …
 *  - "*"        : Redis choisit l'identifiant = heure actuelle en ms + numéro de séquence
 *  - MAXLEN ~ 200 : garde environ les 200 dernières entrées ("~" = coupe par blocs entiers,
 *                   plus rapide qu'une coupe exacte ; la taille peut dépasser 200 de quelques unités)
 * Un Stream n'accepte que des chaînes : les nombres sont convertis, l'objet "extra" en JSON.
 */
async function saveRun(result) {
  const fields = [
    'scenario', result.scenario,
    'title', result.title,
    'total', result.total,
    'ok', result.ok,
    'blocked', result.blocked,
    'verdict', result.verdict,
    'duree_ms', result.durationMs,
    'avg_ms', result.avgMs,
  ];
  if (result.extra && Object.keys(result.extra).length > 0) {
    fields.push('extra', JSON.stringify(result.extra)); // ex. comparaison fixe / glissante
  }
  return redis.xadd(HISTORY_KEY, 'MAXLEN', '~', HISTORY_MAX, '*', ...fields);
}

/** Transforme une entrée de Stream [id, [champ, valeur, …]] en objet lisible. */
function parseRun([id, flat]) {
  const run = { id };
  for (let i = 0; i < flat.length; i += 2) run[flat[i]] = flat[i + 1];
  // La date vient de l'identifiant : "1797018732051-0" → 1797018732051 ms
  run.at = new Date(Number(id.split('-')[0])).toISOString();
  for (const n of ['total', 'ok', 'blocked', 'duree_ms']) run[n] = Number(run[n]);
  run.avg_ms = Number(run.avg_ms);
  run.extra = run.extra ? JSON.parse(run.extra) : null;
  return run;
}

/**
 * Les `count` derniers tests, du plus récent au plus ancien.
 * XREVRANGE tests:runs + - COUNT n : parcourt le Stream à l'envers ("+" = fin, "-" = début).
 */
async function getHistory(count = 50) {
  const entries = await redis.xrevrange(HISTORY_KEY, '+', '-', 'COUNT', count);
  return entries.map(parseRun);
}

/** Liste des scénarios pour le dashboard + dernier résultat de chacun (lu dans le Stream). */
async function listScenarios() {
  const history = await getHistory(HISTORY_MAX).catch(() => []); // Redis indisponible : pas d'historique
  return {
    running,
    scenarios: Object.entries(SCENARIOS).map(([id, s]) => ({
      id,
      title: s.title,
      description: s.description,
      timeoutMs: s.timeoutMs,
      simulatedIps: Boolean(s.simulatedIps),
      // XREVRANGE renvoie le plus récent d'abord : le premier trouvé est le dernier lancé
      last: history.find((run) => run.scenario === id) || null,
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
          finishedAt: new Date().toISOString(), // ISO 8601 UTC
          durationMs,
          ...parsed,
        };
        result.verdict = result.conform ? 'CONFORME' : 'NON CONFORME';
        // Historique dans Redis. Une erreur d'écriture ne doit pas faire perdre le résultat.
        saveRun(result)
          .then((id) => { result.historyId = id; })
          .catch((e) => console.warn(`[Scénarios] XADD ${HISTORY_KEY} impossible : ${e.message}`))
          .finally(() => resolve(result));
      },
    );
  });
}

module.exports = { SCENARIOS, HISTORY_KEY, listScenarios, isKnown, runScenario, getHistory };
