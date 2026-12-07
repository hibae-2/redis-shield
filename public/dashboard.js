// ============================================================
// dashboard.js — Logique du dashboard (JavaScript "vanilla", sans framework)
// ============================================================
// Toutes les 2 secondes (polling), on interroge les routes /admin du serveur
// et on met à jour la page. Aucune connexion directe à Redis depuis le navigateur :
// le navigateur parle au serveur Express, qui parle à Redis.

const POLL_INTERVAL_MS = 2000;

// Raccourci : document.getElementById
const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------
// Appels HTTP
// ------------------------------------------------------------

/**
 * Appelle une route /admin et renvoie { ok, status, data }.
 * Ne lève jamais d'exception : en cas de serveur injoignable, status = 0.
 */
async function api(path, options = {}) {
  try {
    const res = await fetch(path, {
      headers: { 'Content-Type': 'application/json' },
      ...options,
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, data: { error: 'Serveur injoignable' } };
  }
}

// ------------------------------------------------------------
// Affichage
// ------------------------------------------------------------

/** Affiche ou cache la bannière rouge. */
function setBanner(text) {
  const banner = $('banner');
  banner.textContent = text || '';
  banner.classList.toggle('visible', Boolean(text));
}

/** Message de confirmation / d'erreur sous la section algorithme. */
function showMessage(text, type) {
  const msg = $('message');
  msg.textContent = text;
  msg.className = type; // "success" ou "error"
  setTimeout(() => { msg.textContent = ''; }, 4000);
}

/**
 * Crée une cellule <td>.
 * IMPORTANT : on utilise textContent (jamais innerHTML) pour les données reçues.
 * L'IP vient du header X-Forwarded-For, que n'importe qui peut écrire : avec innerHTML,
 * une "IP" comme <img src=x onerror=alert(1)> exécuterait du code dans le dashboard (faille XSS).
 */
function cell(text, className) {
  const td = document.createElement('td');
  td.textContent = text;
  if (className) td.className = className;
  return td;
}

function renderStats(stats) {
  $('stat-total').textContent = stats.total;
  $('stat-allowed').textContent = stats.allowed;
  $('stat-blocked').textContent = stats.blocked;
  $('stat-rate').textContent = `${stats.blockedRate} %`;
}

function renderClients(clients) {
  const body = $('clients-body');
  body.replaceChildren(); // vide le tableau
  $('clients-count').textContent = `(${clients.length})`;

  if (clients.length === 0) {
    const tr = document.createElement('tr');
    const td = cell('Aucun client actif (compteurs expirés ou remis à zéro)', 'empty');
    td.colSpan = 8;
    tr.append(td);
    body.append(tr);
    return;
  }

  for (const c of clients) {
    const tr = document.createElement('tr');
    if (c.blocked) tr.className = 'blocked';

    const state = document.createElement('td');
    const badge = document.createElement('span');
    badge.className = c.blocked ? 'badge ko' : 'badge ok';
    badge.textContent = c.blocked ? 'BLOQUÉ' : 'OK';
    state.append(badge);

    tr.append(
      cell(c.ip),
      cell(c.route),
      cell(c.algorithm === 'sliding' ? 'glissante' : 'fixe'),
      cell(c.count, 'num'),
      cell(c.limit, 'num'),
      cell(c.remaining, 'num'),
      cell(c.ttl, 'num'),
      state,
    );
    body.append(tr);
  }
}

/**
 * Tableau des règles. Particularité : le polling ne doit pas effacer ce que
 * l'utilisateur est en train de taper. On ne recrée donc le tableau que si
 * les règles ont changé ET qu'aucun champ n'est en cours d'édition.
 */
let lastRulesJson = '';
function renderRules(rules) {
  const json = JSON.stringify(rules);
  const editing = document.activeElement && document.activeElement.closest('#rules-body');
  if (json === lastRulesJson || editing) return;
  lastRulesJson = json;

  const body = $('rules-body');
  body.replaceChildren();
  for (const [route, limit] of Object.entries(rules)) {
    const tr = document.createElement('tr');

    const input = document.createElement('input');
    input.type = 'number';
    input.min = 1;
    input.max = 10000;
    input.value = limit;

    const btn = document.createElement('button');
    btn.textContent = 'Enregistrer';
    btn.addEventListener('click', () => saveRule(route, input.value));

    const tdInput = document.createElement('td');
    tdInput.append(input);
    const tdBtn = document.createElement('td');
    tdBtn.append(btn);

    tr.append(cell(route), tdInput, tdBtn);
    body.append(tr);
  }
}

// ------------------------------------------------------------
// Actions de l'utilisateur
// ------------------------------------------------------------

/** PUT /admin/rules → HSET rules:routes <route> <limite> côté serveur */
async function saveRule(route, value) {
  const limit = Number(value);
  // Validation côté navigateur (confort) ; le serveur revalide de toute façon (sécurité)
  if (!Number.isInteger(limit) || limit < 1 || limit > 10000) {
    showMessage('La limite doit être un entier entre 1 et 10000', 'error');
    return;
  }
  const res = await api('/admin/rules', { method: 'PUT', body: JSON.stringify({ route, limit }) });
  if (res.ok) {
    showMessage(`Règle enregistrée : ${route} = ${limit}`, 'success');
    lastRulesJson = ''; // force le rafraîchissement du tableau
    refresh();
  } else {
    showMessage(`Erreur : ${res.data.error || res.status}`, 'error');
  }
}

/** POST /admin/reset?scope=all → SCAN + DEL des compteurs et DEL stats:global */
async function resetAll() {
  if (!confirm('Remettre à zéro tous les compteurs et les statistiques ?')) return;
  const res = await api('/admin/reset?scope=all', { method: 'POST' });
  if (res.ok) {
    showMessage(`Reset effectué : ${res.data.countersDeleted} compteur(s) supprimé(s)`, 'success');
    refresh();
  } else {
    showMessage(`Erreur : ${res.data.error || res.status}`, 'error');
  }
}

/** PUT /admin/algorithm */
async function changeAlgorithm() {
  const algorithm = $('algorithm').value;
  const res = await api('/admin/algorithm', { method: 'PUT', body: JSON.stringify({ algorithm }) });
  if (res.ok) {
    showMessage(`Algorithme actif : ${algorithm}`, 'success');
  } else {
    showMessage(`Erreur : ${res.data.error || res.status}`, 'error');
  }
}

// ------------------------------------------------------------
// Rafraîchissement (polling)
// ------------------------------------------------------------
async function refresh() {
  // 1) Santé de Redis (GET /admin/health → PING)
  const health = await api('/admin/health');
  $('last-update').textContent = new Date().toLocaleTimeString('fr-FR');

  if (health.status === 0) {
    setBanner('⛔ Serveur Redis Shield injoignable — vérifiez que "npm start" tourne.');
    $('redis-status').textContent = 'inconnu';
    return;
  }
  if (!health.ok) {
    // 503 : le serveur tourne mais Redis est hors ligne
    setBanner('⚠️ Redis est HORS LIGNE — mode Fail-Open : les requêtes passent SANS limitation. Données ci-dessous figées.');
    $('redis-status').textContent = 'hors ligne';
    return; // stats / clients / règles indisponibles sans Redis
  }
  setBanner('');
  $('redis-status').textContent = `connecté (${health.data.redis.latencyMs} ms)`;

  // Synchronise la liste déroulante si l'algorithme a changé ailleurs (sauf pendant un choix)
  if (document.activeElement !== $('algorithm')) {
    $('algorithm').value = health.data.algorithm;
  }

  // 2) Les 3 appels en parallèle (Promise.all)
  const [stats, clients, rules] = await Promise.all([
    api('/admin/stats'),
    api('/admin/clients'),
    api('/admin/rules'),
  ]);
  if (stats.ok) renderStats(stats.data);
  if (clients.ok) renderClients(clients.data.clients);
  if (rules.ok) renderRules(rules.data.rules);
}

// ------------------------------------------------------------
// Démarrage
// ------------------------------------------------------------
$('btn-reset').addEventListener('click', resetAll);
$('btn-algorithm').addEventListener('click', changeAlgorithm);
$('btn-add-rule').addEventListener('click', () => {
  saveRule($('new-route').value.trim(), $('new-limit').value);
});

refresh(); // premier affichage immédiat
setInterval(refresh, POLL_INTERVAL_MS); // puis toutes les 2 s
