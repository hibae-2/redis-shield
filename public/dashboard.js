// ============================================================
// dashboard.js — Logique du dashboard Redis Shield (JavaScript "vanilla", sans framework)
// ============================================================
// Le navigateur ne parle JAMAIS directement à Redis : il appelle les routes /admin
// du serveur Express, qui exécute les commandes Redis.
//
//  - Polling (toutes les 2 s, 1 s pendant un test) : health, stats, clients, règles,
//    journal (LRANGE log:requests), timeline (HMGET stats:sec:*).
//  - Temps réel : EventSource sur /admin/events (Server-Sent Events) ; le serveur y relaie
//    les messages Redis du canal "alerts" (PUBLISH à chaque 429 → SUBSCRIBE côté serveur).
//  - Scénarios : POST /admin/run/:scenario lance un script Python et renvoie son résultat.
//
// SÉCURITÉ : toutes les données reçues sont affichées avec textContent (jamais innerHTML).
// L'IP vient du header X-Forwarded-For et l'URL est écrite par le client : avec innerHTML,
// une "IP" comme <img src=x onerror=alert(1)> exécuterait du code (faille XSS).

const POLL_MS = 2000;
const POLL_RUNNING_MS = 1000;

const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------
// Petits utilitaires d'affichage
// ------------------------------------------------------------

/**
 * Crée un élément : el('div', { className: 'x' }, ['texte', autreElement]).
 * Les chaînes deviennent des nœuds texte (aucune interprétation HTML).
 */
function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'dataset') Object.assign(node.dataset, value);
    else node[key] = value;
  }
  for (const child of [].concat(children)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

/** Icône du sprite SVG défini dans index.html. */
function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'icon');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

/** Badge d'un code HTTP : 200 vert, 429 rouge, autre orange (toujours avec le texte du code). */
function statusBadge(status) {
  const cls = status === 200 ? 'b200' : status === 429 ? 'b429' : 'bother';
  const ic = status === 200 ? 'check' : status === 429 ? 'block' : 'warn';
  return el('span', { className: `badge ${cls}` }, [icon(ic), status]);
}

const fmtTime = (ts) => new Date(ts).toLocaleTimeString('fr-FR');
const fmtNumber = (n) => Number(n).toLocaleString('fr-FR');

/**
 * Appelle une route /admin et renvoie { ok, status, data }.
 * Ne lève jamais d'exception : serveur injoignable => status 0.
 */
async function api(path, options = {}) {
  try {
    const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: { error: 'Serveur injoignable' } };
  }
}

/** Notification courte (bas à droite). type : "info" ou "alert". */
function toast(title, detail, type = 'info') {
  const node = el('div', { className: `toast ${type}` }, [
    icon(type === 'alert' ? 'bell' : 'check'),
    el('div', {}, [el('strong', {}, title), el('small', {}, detail)]),
  ]);
  $('toasts').append(node);
  removeLater(node, 4000);
  return node;
}

function removeLater(node, ms) {
  clearTimeout(node._timer);
  node._timer = setTimeout(() => {
    node.classList.add('leaving');
    setTimeout(() => node.remove(), 300);
  }, ms);
}

// ------------------------------------------------------------
// 1. En-tête : statut Redis (PING) et algorithme
// ------------------------------------------------------------
let redisUp = true;

function renderHealth(health) {
  const pill = $('redis-pill');
  $('last-update').textContent = `Mis à jour ${fmtTime(Date.now())}`;

  if (health.status === 0) {
    redisUp = false;
    pill.className = 'pill down';
    $('redis-status').textContent = 'Serveur injoignable';
    setBanner('Serveur Redis Shield injoignable — vérifiez que « npm run dev » tourne.');
    return false;
  }
  if (!health.ok) {
    // 503 : le serveur tourne mais Redis ne répond pas au PING
    redisUp = false;
    pill.className = 'pill down';
    $('redis-status').textContent = 'Redis : hors ligne';
    setBanner('FAIL-OPEN — Redis est indisponible : les requêtes passent SANS limitation. Les données ci-dessous sont figées.');
    return false;
  }
  redisUp = true;
  setBanner('');
  pill.className = 'pill up';
  $('redis-status').textContent = `Redis : ${health.data.redis.reply} · ${health.data.redis.latencyMs} ms`;
  setAlgorithmButtons(health.data.algorithm);
  return true;
}

function setBanner(text) {
  $('banner-text').textContent = text;
  $('banner').classList.toggle('visible', Boolean(text));
}

function setAlgorithmButtons(algorithm) {
  document.querySelectorAll('.segmented button').forEach((b) => {
    b.classList.toggle('active', b.dataset.algo === algorithm);
  });
  // Commandes Redis affichées dans le nœud "Redis" du parcours
  $('flow-redis-cmds').textContent = algorithm === 'sliding'
    ? 'ZREMRANGEBYSCORE · ZADD · ZCARD'
    : 'INCR · EXPIRE · TTL';
}

/** PUT /admin/algorithm */
async function changeAlgorithm(algorithm) {
  const res = await api('/admin/algorithm', { method: 'PUT', body: JSON.stringify({ algorithm }) });
  if (res.ok) {
    setAlgorithmButtons(algorithm);
    toast('Algorithme modifié', algorithm === 'sliding' ? 'Fenêtre glissante (Sorted Set)' : 'Fenêtre fixe (String + TTL)');
  } else {
    toast('Erreur', res.data.error || `HTTP ${res.status}`, 'alert');
  }
}

// ------------------------------------------------------------
// 2. Parcours d'une requête
// ------------------------------------------------------------

/** Allume brièvement un ou plusieurs nœuds du parcours. */
function flash(names, ms = 600) {
  for (const name of names) {
    const node = document.querySelector(`.node[data-node="${name}"]`);
    if (!node) continue;
    node.classList.add('lit');
    clearTimeout(node._timer);
    node._timer = setTimeout(() => node.classList.remove('lit'), ms);
  }
}

function setFlowRunning(running, caption) {
  $('flow').classList.toggle('running', running);
  $('flow-caption').textContent = caption;
}

// ------------------------------------------------------------
// 3. Cartes (stats:global)
// ------------------------------------------------------------
function renderStats(stats) {
  $('stat-total').textContent = fmtNumber(stats.total);
  $('stat-allowed').textContent = fmtNumber(stats.allowed);
  $('stat-blocked').textContent = fmtNumber(stats.blocked);
  $('stat-rate').textContent = `${String(stats.blockedRate).replace('.', ',')} %`;
}

// ------------------------------------------------------------
// 4. Scénarios de test
// ------------------------------------------------------------
const SCENARIO_ICONS = {
  normal: 'walk', burst: 'zap', reset: 'clock', multi: 'users', bruteforce: 'lock', frontiere: 'split',
};
let scenarios = [];
let runningScenario = null;
let runStartedAt = 0;

async function loadScenarios() {
  const res = await api('/admin/scenarios');
  if (!res.ok) return;
  scenarios = res.data.scenarios;
  runningScenario = res.data.running;
  renderScenarios();
  // Résultat Frontière déjà connu (ex. page rechargée) => carte de comparaison
  const frontier = scenarios.find((s) => s.id === 'frontiere');
  renderCompare(frontier && frontier.last);
}

function renderScenarios() {
  const container = $('scenarios');
  container.replaceChildren();
  for (const s of scenarios) {
    const isRunning = runningScenario === s.id;
    const button = el('button', {
      type: 'button',
      className: 'btn',
      disabled: Boolean(runningScenario) || !redisUp,
    }, [icon('play'), isRunning ? 'En cours…' : 'Lancer']);
    button.addEventListener('click', () => runScenario(s.id));

    let tag = el('span', { className: 'tag' }, `≤ ${Math.round(s.timeoutMs / 1000)} s`);
    if (isRunning) {
      tag = el('span', { className: 'tag', id: 'run-timer' }, '0 s');
    } else if (s.last) {
      tag = el('span', { className: `tag ${s.last.conform ? 'pass' : 'fail'}` },
        `${s.last.verdict} · ${fmtTime(s.last.finishedAt)}`);
    }

    container.append(el('div', { className: `scenario${isRunning ? ' running' : ''}` }, [
      el('div', { className: 'scenario-head' }, [icon(SCENARIO_ICONS[s.id] || 'play'), el('strong', {}, s.title)]),
      el('p', {}, s.description),
      el('div', { className: 'scenario-foot' }, [tag, button]),
    ]));
  }
}

/** POST /admin/run/:scenario — attend la fin du script Python et affiche le résultat. */
async function runScenario(id) {
  const s = scenarios.find((x) => x.id === id);
  runningScenario = id;
  runStartedAt = Date.now();
  renderScenarios();
  flash(['button'], 1500);
  setFlowRunning(true, `${s.title} : le script Python envoie ses requêtes…`);
  $('scenario-status').textContent = `« ${s.title} » en cours — les autres boutons sont désactivés`;
  schedulePoll(0); // passe au polling rapide tout de suite

  const res = await api(`/admin/run/${encodeURIComponent(id)}`, { method: 'POST' });

  runningScenario = null;
  setFlowRunning(false, 'Test terminé');
  $('scenario-status').textContent = 'Un scénario à la fois — chaque script remet les compteurs à zéro';
  if (res.ok) {
    renderResult(res.data);
    if (id === 'frontiere') renderCompare(res.data);
    toast(`${s.title} : ${res.data.verdict}`, `${res.data.ok} × 200 · ${res.data.blocked} × 429 · ${res.data.avgMs} ms en moyenne`);
    $('result-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } else {
    toast(`${s.title} : échec`, res.data.error || `HTTP ${res.status}`, 'alert');
  }
  await loadScenarios();
  refresh();
}

/** Compteur de secondes affiché sur le scénario en cours. */
setInterval(() => {
  const timer = $('run-timer');
  if (timer && runningScenario) timer.textContent = `${Math.floor((Date.now() - runStartedAt) / 1000)} s`;
}, 500);

// ------------------------------------------------------------
// 5. Résultat du test : grille, barre de synthèse, verdict
// ------------------------------------------------------------
function statusClass(status) {
  if (status === 200) return 's200';
  if (status === 429) return 's429';
  if (status === null) return 'serr';
  return 'sother';
}

function renderResult(r) {
  $('result-empty').hidden = true;
  $('result').hidden = false;

  const verdict = $('verdict');
  verdict.hidden = false;
  verdict.className = `verdict ${r.conform ? 'pass' : 'fail'}`;
  verdict.replaceChildren(icon(r.conform ? 'check' : 'block'), r.verdict);

  const others = r.total - r.ok - r.blocked;
  $('result-meta').replaceChildren(...[
    el('span', {}, ['Scénario : ', el('b', {}, r.title)]),
    el('span', {}, ['Requêtes : ', el('b', {}, r.total)]),
    el('span', {}, ['200 : ', el('b', {}, r.ok)]),
    el('span', {}, ['429 : ', el('b', {}, r.blocked)]),
    others > 0 ? el('span', {}, ['Autres : ', el('b', {}, Object.entries(r.counts)
      .filter(([code]) => code !== '200' && code !== '429')
      .map(([code, n]) => `${n} × ${code}`).join(', '))]) : null,
    el('span', {}, ['Temps moyen : ', el('b', {}, `${r.avgMs} ms`)]),
    el('span', {}, ['Durée : ', el('b', {}, `${(r.durationMs / 1000).toFixed(1)} s`)]),
  ].filter(Boolean)); // retire l'élément "Autres" quand il est absent (null)

  // Barre de synthèse : largeur proportionnelle à chaque catégorie
  const errors = r.requests.filter((q) => q.status === null).length;
  const parts = [
    ['s200', r.ok, '200'],
    ['s429', r.blocked, '429'],
    ['sother', others - errors, 'autres'],
    ['serr', errors, 'erreurs'],
  ];
  $('summary-bar').replaceChildren(...parts.filter(([, n]) => n > 0).map(([cls, n, label]) =>
    el('div', { className: cls, style: `flex:${n}`, title: `${n} × ${label}` }, `${n} × ${label}`)));

  // Grille : un carré par requête, regroupée par IP (multi-clients) ou par étiquette (frontière)
  const grid = $('request-grid');
  grid.replaceChildren();
  const keyOf = (q) => q.tag || q.ip;
  const groups = new Set(r.requests.map(keyOf));
  const grouped = groups.size > 1;
  for (const group of groups) {
    if (grouped) {
      const label = r.requests.find((q) => keyOf(q) === group).tag ? `Fenêtre ${group}` : `Client ${group}`;
      grid.append(el('div', { className: 'group-label' }, label));
    }
    r.requests.filter((q) => keyOf(q) === group).forEach((q, i) => {
      grid.append(el('span', {
        className: `sq ${statusClass(q.status)}${q.failOpen ? ' failopen' : ''}`,
        title: `#${i + 1} — ${q.status ?? 'erreur'} — ${q.ms} ms — ${q.ip}${q.failOpen ? ' (Fail-Open)' : ''}`,
      }));
    });
  }

  $('result-checks').replaceChildren(...r.checks.map((c) =>
    el('li', { className: c.ok ? 'yes' : 'no' }, [icon(c.ok ? 'check' : 'block'), c.label])));

  // Parcours : on affiche le bilan sur les nœuds 200 / 429
  $('flow-ok').textContent = `${r.ok} requête(s)`;
  $('flow-ko').textContent = `${r.blocked} requête(s)`;
  flash(r.blocked > 0 ? ['ok', 'ko'] : ['ok'], 2500);
}

// ------------------------------------------------------------
// 6 + 9. Journal (List log:requests) et inspecteur Redis
// ------------------------------------------------------------
let journal = [];
let selectedTs = null; // entrée affichée dans l'inspecteur (null = la plus récente)
let lastSeenTs = 0;

/** Famille de commande => couleur dans l'inspecteur */
function commandKind(name) {
  if (name.startsWith('Z')) return 'k-zset';
  if (name.startsWith('H')) return 'k-hash';
  if (name === 'PUBLISH') return 'k-pubsub';
  if (name.startsWith('L')) return 'k-list';
  return 'k-string';
}

function renderJournal(entries) {
  journal = entries;
  $('journal-count').textContent = entries.length;

  // Nouvelles entrées depuis le dernier polling => on anime le parcours
  const firstLoad = lastSeenTs === 0;
  const fresh = firstLoad ? [] : entries.filter((e) => e.ts > lastSeenTs);
  if (fresh.length > 0) {
    const nodes = ['middleware', 'redis'];
    if (fresh.some((e) => e.status === 429)) nodes.push('ko');
    if (fresh.some((e) => e.status !== 429)) nodes.push('ok');
    flash(nodes, 900);
  }
  if (entries.length) lastSeenTs = Math.max(lastSeenTs, entries[0].ts);

  const body = $('journal-body');
  body.replaceChildren();
  if (entries.length === 0) {
    body.append(el('tr', {}, el('td', { colSpan: 7, className: 'empty' }, 'Journal vide (LRANGE log:requests 0 49 → liste vide)')));
  }
  for (const e of entries) {
    const tr = el('tr', {
      className: `${e.ts === selectedTs ? 'selected' : ''}${fresh.includes(e) ? ' fresh' : ''}`,
    }, [
      el('td', {}, fmtTime(e.ts)),
      el('td', { className: 'mono' }, `${e.method} ${e.path}`),
      el('td', { className: 'mono' }, e.ip),
      el('td', {}, statusBadge(e.status)),
      el('td', {}, `${e.count} / ${e.limit}`),
      el('td', {}, e.algorithm === 'sliding' ? 'glissante' : 'fixe'),
      el('td', {}, `${e.ms} ms`),
    ]);
    tr.addEventListener('click', () => selectEntry(e.ts));
    body.append(tr);
  }
  renderInspector();
}

function selectEntry(ts) {
  selectedTs = ts;
  renderInspector();
  document.querySelectorAll('#journal-body tr').forEach((tr, i) => {
    tr.classList.toggle('selected', journal[i] && journal[i].ts === ts);
  });
}

function renderInspector() {
  // Liste : les 12 dernières requêtes
  const list = $('inspector-list');
  list.replaceChildren();
  const recent = journal.slice(0, 12);
  const current = journal.find((e) => e.ts === selectedTs) || journal[0];
  for (const e of recent) {
    const li = el('li', { className: e === current ? 'selected' : '' }, [
      statusBadge(e.status),
      el('span', { className: 'route' }, e.route),
      el('span', { className: 'muted' }, fmtTime(e.ts).slice(3)),
    ]);
    li.addEventListener('click', () => selectEntry(e.ts));
    list.append(li);
  }

  const detail = $('inspector-detail');
  detail.replaceChildren();
  if (!current) {
    detail.append(el('div', { className: 'empty' }, 'Aucune requête pour l\'instant : lancez un scénario.'));
    return;
  }
  detail.append(el('div', { className: 'detail-head' }, [
    statusBadge(current.status),
    el('span', { className: 'mono' }, `${current.method} ${current.path}`),
    el('span', { className: 'muted small' }, `IP ${current.ip} · ${current.algorithm === 'sliding' ? 'fenêtre glissante' : 'fenêtre fixe'} · ${current.ms} ms`),
  ]));
  for (const c of current.trace) {
    const [name, ...args] = c.cmd.split(' ');
    detail.append(el('div', { className: `cmd ${commandKind(name)}` }, [
      el('div', {}, [el('span', { className: 'name' }, name), ' ', el('span', { className: 'args' }, args.join(' '))]),
      el('span', { className: 'res' }, `→ ${c.result}`),
    ]));
  }
  // Commandes du journal lui-même (exécutées APRÈS l'écriture de cette entrée)
  detail.append(el('div', { className: 'cmd note k-list' }, [
    el('div', {}, [el('span', { className: 'name' }, 'LPUSH'), ' ', el('span', { className: 'args' }, 'log:requests <cette entrée> · LTRIM log:requests 0 49')]),
    el('span', { className: 'res' }, 'journal'),
  ]));
}

// ------------------------------------------------------------
// 7. Clients suivis : barre de quota + compte à rebours du TTL
// ------------------------------------------------------------
let clientsFetchedAt = Date.now();

function renderClients(clients) {
  clientsFetchedAt = Date.now();
  $('clients-count').textContent = clients.length;
  const container = $('clients');
  container.replaceChildren();
  if (clients.length === 0) {
    container.append(el('div', { className: 'empty' }, 'Aucun client actif : les clés ont expiré (TTL) ou ont été supprimées.'));
    return;
  }
  for (const c of clients) {
    const used = Math.min(c.count, c.limit);
    const pct = Math.round((used / c.limit) * 100);
    const level = c.blocked ? 'full' : pct >= 80 ? 'high' : '';
    container.append(el('div', { className: `client${c.blocked ? ' blocked' : ''}` }, [
      el('div', { className: 'client-id' }, [
        el('span', { className: 'ip' }, c.ip),
        el('span', { className: 'route' }, `${c.route} · ${c.algorithm === 'sliding' ? 'glissante' : 'fixe'}`),
      ]),
      el('div', { className: 'client-right' }, [
        el('span', { className: 'ttl', title: 'Temps avant suppression de la clé par Redis (TTL)' },
          [icon('clock'), el('span', { dataset: { ttl: c.ttl } }, `${c.ttl} s`)]),
        el('span', { className: `state ${c.blocked ? 'ko' : 'ok'}` }, c.blocked ? 'BLOQUÉ' : 'OK'),
      ]),
      el('div', { className: 'quota' }, [
        el('div', { className: 'quota-track' }, el('div', { className: `quota-fill ${level}`, style: `width:${pct}%` })),
        el('span', { className: 'quota-text' }, `${c.count} / ${c.limit}`),
      ]),
    ]));
  }
}

/** Compte à rebours : on décompte localement entre deux pollings (le TTL réel vient de Redis). */
setInterval(() => {
  const elapsed = Math.floor((Date.now() - clientsFetchedAt) / 1000);
  document.querySelectorAll('[data-ttl]').forEach((span) => {
    span.textContent = `${Math.max(0, Number(span.dataset.ttl) - elapsed)} s`;
  });
}, 250);

// ------------------------------------------------------------
// 8. Graphique temps réel (Chart.js) : acceptées vs bloquées par seconde
// ------------------------------------------------------------
let chart = null;

/** Motif hachuré pour les 429 (2e codage en plus de la couleur, lisible par les daltoniens). */
function hatchPattern(color) {
  const c = document.createElement('canvas');
  c.width = 8;
  c.height = 8;
  const ctx = c.getContext('2d');
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, 8, 8);
  ctx.strokeStyle = 'rgba(0,0,0,.35)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(0, 8); ctx.lineTo(8, 0);
  ctx.moveTo(-2, 2); ctx.lineTo(2, -2);
  ctx.moveTo(6, 10); ctx.lineTo(10, 6);
  ctx.stroke();
  return ctx.createPattern(c, 'repeat');
}

function initChart() {
  if (typeof Chart === 'undefined') {
    $('chart').hidden = true;
    $('chart-fallback').hidden = false;
    return;
  }
  Chart.defaults.color = '#6c757d';
  Chart.defaults.font.family = 'system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif';
  const labels = Array.from({ length: 60 }, (_, i) => (i === 59 ? 'maintenant' : `-${59 - i} s`));
  chart = new Chart($('chart'), {
    type: 'bar',
    data: {
      labels,
      datasets: [
        { label: 'Acceptées (200)', data: new Array(60).fill(0), backgroundColor: '#198754', borderRadius: 2, borderSkipped: 'start' },
        { label: 'Bloquées (429)', data: new Array(60).fill(0), backgroundColor: hatchPattern('#dc3545'), borderRadius: 2, borderSkipped: 'start' },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { position: 'top', align: 'start', labels: { boxWidth: 12, boxHeight: 12 } },
        tooltip: { callbacks: { footer: (items) => `Total : ${items.reduce((s, i) => s + i.parsed.y, 0)} req/s` } },
      },
      scales: {
        x: { stacked: true, grid: { display: false }, ticks: { maxTicksLimit: 7, maxRotation: 0 } },
        y: { stacked: true, beginAtZero: true, grid: { color: 'rgba(0,0,0,.07)' }, ticks: { precision: 0 }, title: { display: true, text: 'requêtes / s' } },
      },
      datasets: { bar: { categoryPercentage: 0.9, barPercentage: 0.9 } },
    },
  });
}

function renderTimeline(points) {
  if (!chart) return;
  chart.data.datasets[0].data = points.map((p) => p.allowed);
  chart.data.datasets[1].data = points.map((p) => p.blocked);
  chart.update('none');
}

// ------------------------------------------------------------
// 10. Alertes temps réel : EventSource (SSE) ← SUBSCRIBE alerts côté serveur
// ------------------------------------------------------------
const alertToasts = new Map(); // "ip|route" → toast déjà affiché (regroupement des rafales)

function startAlerts() {
  const source = new EventSource('/admin/events');
  source.addEventListener('alert', (event) => {
    const a = JSON.parse(event.data);
    flash(['redis', 'ko'], 700);
    // Une rafale (burst : 70 × 429) ne doit pas afficher 70 toasts : on regroupe par IP + route
    const key = `${a.ip}|${a.route}`;
    const existing = alertToasts.get(key);
    if (existing && existing.isConnected) {
      existing._count += 1;
      existing.querySelector('.times').textContent = `× ${existing._count}`;
      existing.querySelector('small').textContent = `compteur ${a.count} / ${a.limit} · réessayer dans ${a.retryAfter} s`;
      removeLater(existing, 5000);
      return;
    }
    const node = el('div', { className: 'toast' }, [
      icon('bell'),
      el('div', {}, [
        el('strong', {}, `429 — ${a.ip} sur ${a.route}`),
        el('small', {}, `compteur ${a.count} / ${a.limit} · réessayer dans ${a.retryAfter} s`),
      ]),
      el('span', { className: 'times' }, '× 1'),
    ]);
    node._count = 1;
    alertToasts.set(key, node);
    // Au plus 4 toasts à l'écran
    const box = $('toasts');
    box.append(node);
    while (box.children.length > 4) box.firstElementChild.remove();
    removeLater(node, 5000);
  });
  // EventSource se reconnecte tout seul en cas de coupure (champ "retry" envoyé par le serveur)
}

// ------------------------------------------------------------
// 11. Comparaison fenêtre fixe / glissante (résultat du scénario Frontière)
// ------------------------------------------------------------
function renderCompare(result) {
  const box = $('compare');
  box.replaceChildren();
  if (!result || !result.extra || !result.extra.fixed) {
    box.append(
      el('p', { className: 'empty' }, 'Lancez le scénario « Frontière » (≈ 62 s) pour comparer les deux algorithmes.'),
      el('p', { className: 'compare-note' }, 'Fenêtre fixe : le compteur repart de 0 d\'un coup à la fin de la fenêtre. Un client peut envoyer la limite juste avant ET juste après, soit presque 2 × la limite en quelques secondes. La fenêtre glissante compte toujours les 60 dernières secondes.'),
    );
    return;
  }
  const x = result.extra;
  const max = Math.max(x.fixed.sentInSpan, x.limit * 2);
  for (const [algo, label] of [['fixed', 'Fenêtre fixe'], ['sliding', 'Fenêtre glissante']]) {
    const d = x[algo];
    const over = d.acceptedInSpan > x.limit;
    box.append(el('div', { className: 'compare-row' }, [
      el('div', { className: 'label' }, [
        el('strong', {}, label),
        el('span', { className: over ? 'badge b429' : 'badge b200' }, [
          icon(over ? 'block' : 'check'),
          `${d.acceptedInSpan} acceptées / ${d.sentInSpan}`,
        ]),
      ]),
      el('div', { className: 'compare-track' }, [
        el('div', { className: `compare-fill ${algo}`, style: `width:${(d.acceptedInSpan / max) * 100}%` }),
        el('div', { className: 'compare-limit', style: `left:${(x.limit / max) * 100}%` }, el('span', {}, `limite ${x.limit}`)),
      ]),
    ]));
  }
  box.append(
    el('p', { className: 'compare-note' }, `Requêtes acceptées en ${x.spanSeconds} s, autour de la fin de la fenêtre de ${x.window} s. `
      + `La fenêtre fixe en laisse passer ${x.fixed.acceptedInSpan} (≈ 2 × ${x.limit}) ; la glissante reste à ${x.sliding.acceptedInSpan}.`),
    el('p', { className: 'compare-note' }, `Coût mémoire : 1 entier par client (fixe) contre jusqu'à ${x.limit} éléments de Sorted Set (glissante).`),
  );
}

// ------------------------------------------------------------
// 12. Règles par route (Hash rules:routes) et Reset
// ------------------------------------------------------------
let lastRulesJson = '';

function renderRules(rules) {
  const json = JSON.stringify(rules);
  // Ne pas effacer un champ en cours de saisie
  const editing = document.activeElement && document.activeElement.closest('#rules');
  if (json === lastRulesJson || editing) return;
  lastRulesJson = json;

  const box = $('rules');
  box.replaceChildren();
  for (const [route, limit] of Object.entries(rules)) {
    const input = el('input', { type: 'number', min: 1, max: 10000, value: limit });
    input.setAttribute('aria-label', `Limite de ${route}`);
    const save = el('button', { type: 'button', className: 'btn ghost' }, 'HSET');
    save.addEventListener('click', () => saveRule(route, input.value));
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') saveRule(route, input.value); });
    box.append(el('div', { className: 'rule' }, [
      icon(route === '/api/login' ? 'lock' : 'layers'),
      el('code', {}, route),
      input,
      el('span', { className: 'muted small' }, '/ 60 s'),
      save,
    ]));
  }
}

/** PUT /admin/rules → HSET rules:routes <route> <limite> */
async function saveRule(route, value) {
  const limit = Number(value);
  // Validation côté navigateur (confort) ; le serveur revalide (sécurité)
  if (!Number.isInteger(limit) || limit < 1 || limit > 10000) {
    toast('Limite invalide', 'Entier entre 1 et 10000', 'alert');
    return;
  }
  const res = await api('/admin/rules', { method: 'PUT', body: JSON.stringify({ route, limit }) });
  if (res.ok) {
    toast('Règle enregistrée', `HSET rules:routes ${route} ${limit}`);
    lastRulesJson = '';
    document.activeElement.blur();
    refresh();
  } else {
    toast('Erreur', res.data.error || `HTTP ${res.status}`, 'alert');
  }
}

/** POST /admin/reset?scope=all → SCAN + DEL des compteurs, DEL stats:global et log:requests */
async function resetAll() {
  if (!confirm('Remettre à zéro les compteurs, les statistiques, le journal et le graphique ?\n(Les règles sont conservées.)')) return;
  const res = await api('/admin/reset?scope=all', { method: 'POST' });
  if (res.ok) {
    toast('Reset effectué', `${res.data.countersDeleted} compteur(s) supprimé(s) (SCAN + DEL)`);
    lastSeenTs = 0;
    selectedTs = null;
    refresh();
  } else {
    toast('Erreur', res.data.error || `HTTP ${res.status}`, 'alert');
  }
}

// ------------------------------------------------------------
// Rafraîchissement (polling)
// ------------------------------------------------------------
let pollTimer = null;

async function refresh() {
  const health = await api('/admin/health');
  if (!renderHealth(health)) {
    renderScenarios(); // boutons désactivés tant que Redis est hors ligne
    return;
  }
  const [stats, clients, rules, logs, timeline] = await Promise.all([
    api('/admin/stats'),
    api('/admin/clients'),
    api('/admin/rules'),
    api('/admin/logs'),
    api('/admin/timeline'),
  ]);
  if (stats.ok) renderStats(stats.data);
  if (clients.ok) renderClients(clients.data.clients);
  if (rules.ok) renderRules(rules.data.rules);
  if (logs.ok) renderJournal(logs.data.entries);
  if (timeline.ok) renderTimeline(timeline.data.points);
}

/** Boucle de polling : 1 s pendant un test, 2 s sinon. */
function schedulePoll(delay) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    const wasDown = !redisUp;
    await refresh();
    if (wasDown && redisUp) renderScenarios(); // Redis revenu : on réactive les boutons
    schedulePoll(runningScenario ? POLL_RUNNING_MS : POLL_MS);
  }, delay);
}

// ------------------------------------------------------------
// Barre latérale : menu mobile et lien actif selon la section visible
// ------------------------------------------------------------
function initSidebar() {
  const sidebar = $('sidebar');
  const links = [...document.querySelectorAll('.sidebar-nav a')];

  // Petit écran : le bouton ☰ ouvre / ferme le menu ; un clic sur un lien le referme
  $('menu-toggle').addEventListener('click', () => sidebar.classList.toggle('open'));
  links.forEach((a) => a.addEventListener('click', () => sidebar.classList.remove('open')));

  // IntersectionObserver : prévient quand une section entre dans la zone visible
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      links.forEach((a) => a.classList.toggle('active', a.getAttribute('href') === `#${entry.target.id}`));
    }
  }, { rootMargin: '-80px 0px -60% 0px' });
  links.forEach((a) => {
    const section = document.querySelector(a.getAttribute('href'));
    if (section) observer.observe(section);
  });
}

// ------------------------------------------------------------
// Démarrage
// ------------------------------------------------------------
document.querySelectorAll('.segmented button').forEach((b) => {
  b.addEventListener('click', () => changeAlgorithm(b.dataset.algo));
});
$('btn-reset').addEventListener('click', resetAll);
$('btn-add-rule').addEventListener('click', () => saveRule($('new-route').value.trim(), $('new-limit').value));

initSidebar();
initChart();
startAlerts();
loadScenarios();
schedulePoll(0);
