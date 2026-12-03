# FleetMind control room as one container: Mosquitto (the robots' message bus) + the FastAPI server.
# Cloudflare Containers runs it behind the Worker in cloudflare/worker.ts; it also runs anywhere with Docker:
#   docker build -t fleetmind . && docker run -p 8080:8080 --env-file .env fleetmind
FROM python:3.13-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends mosquitto \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY fleetmind ./fleetmind
COPY web ./web
COPY layouts ./layouts
COPY data ./data
COPY cloudflare/start.sh ./start.sh

ENV PYTHONUNBUFFERED=1 PORT=8080 FLEETMIND_LAYOUT=footwear
EXPOSE 8080
CMD ["sh", "./start.sh"]
