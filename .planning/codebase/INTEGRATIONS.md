# External Integrations

**Analysis Date:** 2026-11-28

## APIs & External Services

**Payment Processing:**
- Not applicable

**Email/SMS:**
- Not applicable

**External APIs:**
- Meta Model API (Muse Spark) - Main LLM for turning a sentence into structured intents (`fleetmind/agents/command.py`)
  - Integration method: OpenAI-style chat completions over httpx `AsyncClient` (12 s timeout, wrapped in a 13 s `asyncio.wait_for`), strict `json_schema` response format named `fleet_intents`
  - Auth: Bearer token from `MODEL_API_KEY`
  - Model: `muse-spark-1.3` by default, `reasoning_effort` from `FLEETMIND_REASONING` (default `minimal`)
  - Used first whenever `MODEL_API_KEY` is set
- Anthropic Claude API - Second LLM option (`fleetmind/agents/command.py`)
  - Integration method: `anthropic.AsyncAnthropic(timeout=20.0, max_retries=1)`, `client.beta.messages.parse(...)` with a Pydantic output format, wrapped in a 25 s `wait_for`
  - Auth: `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`, picked up by the SDK
  - Default model: `claude-opus-5-5`
  - `README.md` says this path has not been run with a real key
- Offline fallback - Rule parser `parse_rules` in `fleetmind/agents/command.py` answers when no key is set, when `FLEETMIND_LLM=off`, or when an LLM call fails or times out
- MQTT broker (Eclipse Mosquitto) - Robot ↔ FleetMind messages (`fleetmind/bus/base.py`)
  - Integration method: paho-mqtt at `127.0.0.1:1883`, keepalive 30, QoS 0, anonymous, no TLS
  - Topics follow VDA 5050 (`fleetmind/bus/topics.py`): `fleet/<robot>/order`, `fleet/<robot>/instantActions`, `fleet/<robot>/state`, `fleet/<robot>/connection`, `fleet/site/map`, `fleet/site/report`
  - Falls back to the in-process `MemoryBus` if the broker cannot be reached (`create_bus_pair`)
- Google Fonts (CDN) - Barlow and Barlow Condensed, loaded in `web/index.html`; the page's only runtime dependency on an external network
- Browser Web Speech API - Voice input in `web/app.js`; in Chrome the browser sends audio to Google's speech service
- Mendeley Data - Source of the real warehouse dataset (doi:10.17632/pf2w725pw3.1, CC BY 4.0). `tools/build_real_layout.py --profile` downloads `Picking_Wave.csv` into `data/footwear/raw/` if missing. Not used at run time.

## Data Storage

**Databases:**
- Not detected. All state lives in memory: `FleetState` in `fleetmind/agents/state.py` and `World` in `fleetmind/sim/world.py`

**File Storage:**
- Layouts are read from `layouts/*.json` (`fleetmind/layout.py`)
- Real-site source data in `data/footwear/` (`Storage_Location.csv`, `Support_Points_Navigation.csv`, `pick_profile.json`), read only by `tools/build_real_layout.py`
- Map edits are kept in memory only; nothing is written back to disk
- Decision log is downloaded on demand as JSON from `GET /api/log` (`fleetmind/server/app.py`); never saved on the server
- Browser `localStorage` key `fleetmind.view` remembers 2D or 3D (`web/app.js`)

**Caching:**
- Not detected (only the in-process distance cache in `fleetmind/planning/nav.py`)

## Authentication & Identity

**Auth Provider:**
- Not detected. Nothing on the HTTP or WebSocket endpoints in `fleetmind/server/app.py` requires authentication; the app relies on binding to 127.0.0.1 (`run.sh`)

**OAuth Integrations:**
- Not applicable

## Monitoring & Observability

**Error Tracking:**
- Not detected

**Analytics:**
- Not detected

**Logs:**
- Uvicorn at `--log-level warning` (`run.sh`)
- App-level decision timeline, chat log and recent-messages buffer inside the simulation state (`fleetmind/agents/state.py`, `fleetmind/simulation.py`), exposed at `/api/log`
- Each decision records per-step timings (understanding, assignment, routes) in milliseconds
- The last LLM failure is kept in `CommandAgent.last_error` and shown in the UI

## CI/CD & Deployment

**Hosting:**
- Not detected. The only launcher is the local `run.sh`

**CI Pipeline:**
- Not detected. No `.github/` folder
- Manual quality tools: `.venv/bin/python -m pytest` and `tools/soak.py`

## Environment Configuration

**Development:**
- Required env vars: none. With no key the rule parser handles commands
- Optional: `MODEL_API_KEY`, `ANTHROPIC_API_KEY`, `FLEETMIND_PROVIDER`, `FLEETMIND_MODEL`, `FLEETMIND_REASONING`, `FLEETMIND_LLM`, `FLEETMIND_BUS`, `FLEETMIND_LAYOUT`, `PORT`
- Secrets location: `.env` (gitignored); template in `.env.example`
- Mock/stub services: in-process `MemoryBus` in place of MQTT; rule parser in place of the LLM

**Staging:**
- Not applicable

**Production:**
- Not applicable. No secrets manager detected

## Webhooks & Callbacks

**Incoming:**
- Not detected. `POST /api/action` and `WebSocket /ws` are local control-room channels, not third-party webhooks

**Outgoing:**
- Not detected

**Event-driven messaging:**
- MQTT publish/subscribe between the simulated robots and FleetMind (`fleetmind/bus/base.py`, `fleetmind/bus/topics.py`, `fleetmind/sim/robot.py`, `fleetmind/sim/world.py`). This is the system's integration surface: a real robot speaking the same VDA 5050-style messages could replace a simulated one.

---

*Integration audit: 2026-11-28*
*Update when adding/removing external services*
