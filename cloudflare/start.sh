#!/bin/sh
# Container entry point: start the MQTT broker on localhost, then the control room on $PORT.
# If the broker cannot start, FleetMind falls back to its in-memory bus by itself.
mosquitto -p 1883 >/dev/null 2>&1 &
sleep 0.5
exec python -m uvicorn fleetmind.server.app:app --host 0.0.0.0 --port "${PORT:-8080}" --log-level warning
