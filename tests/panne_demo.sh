#!/usr/bin/env bash
# ============================================================
# panne_demo.sh — Test de panne AUTOMATIQUE, sans sudo et sans toucher au Redis principal
# ============================================================
# 1. lance un Redis TEMPORAIRE (port 6390, sans persistance)
# 2. lance Redis Shield (port 3100) connecté à ce Redis temporaire
# 3. lance burst.py --delay 0.1 (100 requêtes sur ~10 s)
# 4. coupe Redis à t=3 s (SHUTDOWN NOSAVE), le relance à t=6 s
# 5. affiche le résultat de burst.py et les logs du serveur, puis nettoie tout
#
# Usage (depuis la racine du projet) :  bash tests/panne_demo.sh

set -u
cd "$(dirname "$0")/.."

REDIS_TMP_PORT=6390
APP_PORT=3100
WORK=$(mktemp -d)            # dossier temporaire pour les logs
trap 'cleanup' EXIT          # nettoyage même si le script est interrompu (Ctrl+C)

cleanup() {
  [ -n "${APP_PID:-}" ] && kill "$APP_PID" 2>/dev/null
  redis-cli -p "$REDIS_TMP_PORT" SHUTDOWN NOSAVE >/dev/null 2>&1
  rm -rf "$WORK"
}

start_tmp_redis() {
  redis-server --port "$REDIS_TMP_PORT" --save '' --appendonly no \
    --daemonize yes --dir "$WORK" --logfile "$WORK/redis.log"
}

echo "== 1. Redis temporaire sur le port $REDIS_TMP_PORT"
start_tmp_redis; sleep 0.5
redis-cli -p "$REDIS_TMP_PORT" ping || { echo "Impossible de lancer redis-server"; exit 1; }

echo "== 2. Initialisation des règles + serveur Redis Shield sur le port $APP_PORT"
REDIS_PORT=$REDIS_TMP_PORT npm run -s init-redis > /dev/null
PORT=$APP_PORT REDIS_PORT=$REDIS_TMP_PORT node src/server.js > "$WORK/server.log" 2>&1 &
APP_PID=$!
sleep 1.5

echo "== 3. burst.py --delay 0.1 (≈ 10 s)"
BASE_URL=http://localhost:$APP_PORT python3 tests/burst.py --delay 0.1 > "$WORK/burst.log" 2>&1 &
BURST_PID=$!

sleep 3
echo "== 4. [t=3s] PANNE : arrêt brutal de Redis"
redis-cli -p "$REDIS_TMP_PORT" SHUTDOWN NOSAVE >/dev/null 2>&1
sleep 0.5
echo "   /admin/health → $(curl -s localhost:$APP_PORT/admin/health)"

sleep 2.5
echo "== 5. [t=6s] REPRISE : redémarrage de Redis"
start_tmp_redis

wait "$BURST_PID"
BURST_EXIT=$?

echo
echo "================ Résultat de burst.py ================"
cat "$WORK/burst.log"
echo "================ Logs du serveur ================"
grep -v "FAIL-OPEN" "$WORK/server.log"
echo "... + $(grep -c FAIL-OPEN "$WORK/server.log") ligne(s) [RateLimiter] FAIL-OPEN, par exemple :"
grep -m1 "FAIL-OPEN" "$WORK/server.log"

exit $BURST_EXIT
