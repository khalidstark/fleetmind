#!/bin/bash
# Start FleetMind: MQTT broker (if installed), then the web server.
cd "$(dirname "$0")"
if [ -z "$PORT" ]; then   # first free port from 8790
  PORT=8790
  while nc -z 127.0.0.1 "$PORT" 2>/dev/null; do PORT=$((PORT + 1)); done
fi
if [ ! -d .venv ]; then
  python3 -m venv .venv && .venv/bin/pip install -q -r requirements.txt
fi
MOSQ="$(command -v mosquitto || ls /opt/homebrew/sbin/mosquitto /usr/local/sbin/mosquitto 2>/dev/null | head -1)"
if ! nc -z 127.0.0.1 1883 2>/dev/null && [ -n "$MOSQ" ]; then
  "$MOSQ" -p 1883 >/dev/null 2>&1 &
  BROKER=$!
  trap 'kill $BROKER 2>/dev/null' EXIT
  sleep 0.6
  echo "Mosquitto MQTT broker started on :1883"
fi
[ -f .env ] && set -a && . ./.env && set +a
echo "FleetMind control room: http://localhost:$PORT"
.venv/bin/python -m uvicorn fleetmind.server.app:app --host 127.0.0.1 --port "$PORT" --log-level warning
