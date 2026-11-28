# Codebase Structure

**Analysis Date:** 2026-11-28

## Directory Layout

```
fleetmind/                      (repo root, git remote github.com/khalidstark/fleetmind)
├── run.sh                      # Start script (venv, Mosquitto, uvicorn)
├── requirements.txt            # fastapi, uvicorn[standard], paho-mqtt, ortools, langgraph, anthropic, pytest, httpx
├── pytest.ini                  # testpaths=tests, pythonpath=.
├── README.md
├── .env.example                # MODEL_API_KEY=, ANTHROPIC_API_KEY=
├── .gitignore
├── fleetmind/                  # Python package (back end)
│   ├── layout.py               # Layout loading, GridMap, SimClock
│   ├── simulation.py           # Composition root: World + Orchestrator + buses
│   ├── agents/                 # The decision layer
│   │   ├── orchestrator.py     # LangGraph loop, bus handlers, intent/incident handlers
│   │   ├── command.py          # Text to intents (Muse / Claude / rule parser)
│   │   ├── planner.py          # Assignment + space-time routing + order dispatch
│   │   ├── monitor.py          # State/clock to incidents
│   │   ├── reporter.py         # Plain-language replies
│   │   └── state.py            # FleetState + dataclasses
│   ├── planning/               # Pure algorithms
│   │   ├── assignment.py       # OR-Tools routing + greedy fallback
│   │   ├── spacetime.py        # Reservations + space-time A*
│   │   └── nav.py              # Breadth-first distances/paths
│   ├── bus/
│   │   ├── base.py             # MessageBus, MemoryBus, MqttBus, create_bus_pair
│   │   └── topics.py           # Topics, make_order (VDA 5050-like)
│   ├── sim/
│   │   ├── world.py            # Ground-truth World
│   │   └── robot.py            # RobotController
│   └── server/
│       └── app.py              # FastAPI app, Runtime, WebSocket
├── web/                        # Static front end (no build step)
│   ├── index.html
│   ├── app.js                  # Controller: WebSocket, panels, controls, guided demo, voice
│   ├── render.js               # 2D canvas MapView (+ ROBOT_COLOURS)
│   ├── render3d.js             # Three.js MapView3D
│   ├── style.css
│   └── vendor/                 # three.module.min.js, OrbitControls.js, THREE-LICENSE
├── layouts/                    # compact.json, crossdock.json, megahub.json, footwear.json
├── data/
│   └── footwear/               # Real warehouse dataset files (CC BY 4.0) + derived pick_profile.json
├── tools/                      # make_layouts.py, build_real_layout.py, soak.py, record_explainer.mjs
├── tests/                      # test_sim.py, test_planning.py, test_scenarios.py, test_mqtt.py
├── docs/                       # screenshot.png + .mp4 demo recordings
└── .planning/codebase/         # These documents
```

## Directory Purposes

**fleetmind/agents/**
- Purpose: The FleetMind decision layer (fleet manager). Only touches the world through the bus
- Contains: One agent per file plus `state.py` for the shared state model
- Key files: `orchestrator.py`, `planner.py`, `command.py`
- Subdirectories: None

**fleetmind/planning/**
- Purpose: Pure algorithms (assignment, path-finding) with no bus or agent imports
- Contains: `assignment.py`, `spacetime.py`, `nav.py`
- Key files: `assignment.py` - the solver
- Subdirectories: None

**fleetmind/bus/**
- Purpose: Transport plus message contract
- Contains: `base.py`, `topics.py`

**fleetmind/sim/**
- Purpose: Simulated physical warehouse and robot firmware stand-ins
- Contains: `world.py`, `robot.py`

**fleetmind/server/**
- Purpose: HTTP/WebSocket adapter and real-time loop
- Contains: `app.py`

**web/**
- Purpose: Control-room UI served as static files by FastAPI; draws and forwards input only
- Contains: `*.js` ES modules, `index.html`, `style.css`
- Subdirectories: `vendor/` (third-party code, not project style)

**layouts/**
- Purpose: Warehouse definitions as data, read at run time by `fleetmind/layout.py`
- Contains: One JSON file per warehouse; the file name equals the layout id
- Key files: `crossdock.json` (default), `footwear.json` (52x30, built from a real site survey)

**data/footwear/**
- Purpose: Source data for the real-site layout
- Contains: `Storage_Location.csv`, `Support_Points_Navigation.csv`, `DATASET_README.txt`, derived `pick_profile.json`; `raw/` (gitignored) holds the 9.7 MB pick file
- Key files: `pick_profile.json` - picks per location and 400 sample picking waves

**tools/**
- Purpose: Developer scripts
- Contains: `make_layouts.py` (regenerates the three sample layouts), `build_real_layout.py` (builds `layouts/footwear.json` from `data/footwear/`), `soak.py` (random orders and surprises on every layout), `record_explainer.mjs` (puppeteer recording)

**tests/**
- Purpose: pytest suite (52 tests)
- Contains: `test_<area>.py` files, flat, no `conftest.py`

**docs/**
- Purpose: Screenshot and demo videos referenced from `README.md`

## Key File Locations

**Entry Points:**
- `run.sh`: Launcher
- `fleetmind/server/app.py`: Server app and real-time loop
- `web/index.html`: Front-end entry

**Configuration:**
- `.env.example`: Environment variable template
- `pytest.ini`: Test configuration
- `requirements.txt`: Python dependencies
- `README.md`: Settings table

**Core Logic:**
- `fleetmind/agents/orchestrator.py`: Agent loop / graph
- `fleetmind/agents/command.py`: Language understanding, LLM prompt (`SYSTEM`) and schema
- `fleetmind/planning/assignment.py`: Solver
- `fleetmind/planning/spacetime.py`, `fleetmind/planning/nav.py`: Router
- `fleetmind/agents/planner.py`, `fleetmind/bus/topics.py`: Order building and publishing
- `fleetmind/agents/state.py`: Belief state and the snapshot format sent to the UI
- `fleetmind/sim/world.py`, `fleetmind/sim/robot.py`: Ground truth
- `fleetmind/simulation.py`: `static_view` / `snapshot` viewer payloads
- `web/app.js`: Front-end protocol handling; `web/render3d.js`: 3D; `web/render.js`: 2D

**Testing:**
- `tests/test_planning.py`: Planning algorithms
- `tests/test_sim.py`: Bus, layout validity, robot controller
- `tests/test_scenarios.py`: Rule parser and end-to-end scenarios
- `tests/test_mqtt.py`: Real broker, skipped when none is running

**Documentation:**
- `README.md`: Usage, architecture, demo script, settings, known limits

## Naming Conventions

**Files:**
- Python modules: short lowercase single words (`world.py`, `planner.py`, `nav.py`); scripts in snake_case (`make_layouts.py`)
- JS: lowercase, may run words together (`render3d.js`); Node tool `record_explainer.mjs`
- Layout files: lowercase id, equal to the JSON `id` field
- Tests: `test_<area>.py`

**Directories:**
- Lowercase nouns (`agents`, `planning`, `bus`, `sim`, `server`); every `__init__.py` is empty

**Special Patterns:**
- Classes: PascalCase with role suffixes (`*Agent`, `*Bus`, `*View`, `*Controller`)
- Graph nodes `_n_<node>`, intent handlers `_do_<action>` (matched to `Intent.action`), bus handlers `_on_<topic>`
- Forklift ids `forkliftA` with display names "Forklift A"; trucks "Truck N"; aisles "Aisle N"; shelves a single capital letter
- Bus topics `fleet/<robot>/{order,instantActions,state,connection}` and `fleet/site/{clock,map,report}`, with VDA-style camelCase payload keys
- Agent names in log entries are lowercase; `web/app.js` `STEP_OF` maps them and some title prefixes to the loop strip, so renaming log titles can break that mapping

## Where to Add New Code

**New supervisor command:**
- Primary code: `ACTIONS`, the `Intent.action` Literal, `SYSTEM` and a rule in `_clause()` in `fleetmind/agents/command.py`; `_do_<action>` in `fleetmind/agents/orchestrator.py`
- Tests: `tests/test_scenarios.py`
- Optional: reporter text in `fleetmind/agents/reporter.py`

**New incident type:**
- Detect in `fleetmind/agents/monitor.py`, handle in `Orchestrator._apply_incident`

**New surprise / world event:**
- `Simulation.event()` in `fleetmind/simulation.py`, the World method in `fleetmind/sim/world.py`, a button in `web/index.html`, wiring in `web/app.js`

**New planning algorithm or solver:**
- Implementation: `fleetmind/planning/` (keep it free of agent and bus imports)
- Called from: `fleetmind/agents/planner.py`
- Tests: `tests/test_planning.py`

**New warehouse:**
- Add `layouts/<id>.json`, or a function in `tools/make_layouts.py`; update the order map in `list_layouts` if it should not sort last
- Add the id to `LAYOUTS` in `tools/soak.py` and to the parametrised layout test in `tests/test_scenarios.py`

**New REST/WS action:**
- `Runtime.act()` in `fleetmind/server/app.py`

**New UI panel or view feature:**
- `web/app.js`; rendering goes in both `web/render.js` and `web/render3d.js` so the shared view interface stays in sync

**New LLM provider:**
- `CommandAgent.__init__` and a `_parse_<provider>` method in `fleetmind/agents/command.py`

**New bus message:**
- `fleetmind/bus/topics.py`, the publisher, a subscriber in `Orchestrator.__init__`, and the summary in `web/app.js` `summarise()`

## Special Directories

**.venv/**
- Purpose: Python environment
- Source: Created by `run.sh` on first start
- Committed: No

**web/vendor/**
- Purpose: Vendored Three.js module build, OrbitControls and licence
- Source: Copied in by hand; no npm
- Committed: Yes

**data/footwear/raw/**
- Purpose: Large raw files of the source dataset
- Source: Downloaded by `tools/build_real_layout.py --profile`
- Committed: No

**.planning/codebase/**
- Purpose: Codebase map for planning
- Source: Generated by the GSD map-codebase workflow
- Committed: Yes

**.pytest_cache/, __pycache__/**
- Purpose: Generated caches
- Committed: No

---

*Structure analysis: 2026-11-28*
*Update when directory structure changes*
