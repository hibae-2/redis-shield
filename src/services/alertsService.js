// ============================================================
// alertsService.js — Alertes temps réel : Redis Pub/Sub → Server-Sent Events
// ============================================================
// Chemin d'une alerte :
//
//   middleware (429) ──PUBLISH alerts──▶ Redis ──message──▶ abonné (SUBSCRIBE alerts)
//                                                               │
//                                    navigateur ◀── SSE ────────┘  (GET /admin/events)
//
// - PUBLISH <canal> <message> : envoie un message à tous les clients abonnés au canal.
//   Redis ne STOCKE pas le message : s'il n'y a aucun abonné, il est perdu ("fire and forget").
//   Réponse : le nombre d'abonnés qui l'ont reçu.
// - SUBSCRIBE <canal> : la connexion passe en "mode abonné" ; elle ne peut plus envoyer
//   que des commandes (P)SUBSCRIBE / (P)UNSUBSCRIBE / PING. D'où une DEUXIÈME connexion
//   dédiée (redis.duplicate()), la connexion principale restant libre pour INCR, HGET…
// - Les canaux Pub/Sub ne dépendent PAS du numéro de base (SELECT) : ils sont communs
//   à toute l'instance Redis. Le canal "alerts" n'écrit aucune clé, ni en base 0 ni en base 1.
//
// Server-Sent Events (SSE) : une réponse HTTP qui reste ouverte, dans laquelle le serveur
// écrit des messages "event: …\ndata: …\n\n". Le navigateur les reçoit avec EventSource.

const { redis } = require('../redisClient');

const CHANNEL = 'alerts';

// Navigateurs connectés à GET /admin/events (objets "res" Express)
const sseClients = new Set();

// Connexion dédiée à l'abonnement (mêmes paramètres : hôte, mot de passe, base…).
// enableOfflineQueue: true => le SUBSCRIBE envoyé avant la connexion est mis en attente
// au lieu d'échouer. ioredis se réabonne tout seul après une coupure (autoResubscribe).
const subscriber = redis.duplicate({ enableOfflineQueue: true });

let subscriberErrorLogged = false;
subscriber.on('error', (err) => {
  if (!subscriberErrorLogged) {
    console.error(`[Pub/Sub] Erreur de connexion de l'abonné : ${err.message}`);
    subscriberErrorLogged = true;
  }
});
subscriber.on('ready', () => {
  subscriberErrorLogged = false;
});

// SUBSCRIBE alerts
subscriber
  .subscribe(CHANNEL)
  .then(() => console.log(`[Pub/Sub] Abonné au canal "${CHANNEL}" (SUBSCRIBE)`))
  .catch((err) => console.error(`[Pub/Sub] SUBSCRIBE impossible : ${err.message}`));

// Chaque message publié sur le canal est relayé à tous les navigateurs connectés
subscriber.on('message', (channel, message) => {
  if (channel !== CHANNEL) return;
  broadcast('alert', message);
});

/**
 * PUBLISH alerts <json> — appelé quand une requête reçoit un 429.
 * Renvoie le nombre d'abonnés qui ont reçu le message.
 */
async function publishAlert(alert) {
  return redis.publish(CHANNEL, JSON.stringify(alert));
}

/** Écrit un événement SSE à tous les navigateurs connectés. */
function broadcast(event, data) {
  for (const res of sseClients) {
    res.write(`event: ${event}\ndata: ${data}\n\n`);
  }
}

/**
 * GET /admin/events — ouvre le flux SSE pour un navigateur.
 */
function sseHandler(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream', // type MIME des Server-Sent Events
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  // "retry" : le navigateur se reconnecte tout seul après 3 s si le flux est coupé
  res.write('retry: 3000\n\n');
  res.write(`event: hello\ndata: ${JSON.stringify({ channel: CHANNEL })}\n\n`);
  sseClients.add(res);

  // Commentaire SSE (": …") toutes les 20 s : garde la connexion ouverte
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 20000);

  // Onglet fermé : on oublie ce client
  req.on('close', () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
  });
}

module.exports = { CHANNEL, publishAlert, sseHandler, subscriber };
