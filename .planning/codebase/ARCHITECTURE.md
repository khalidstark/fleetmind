# Architecture

**Analysis Date:** 2026-11-28

## Pattern Overview

**Overall:** Single-process modular monolith that simulates a distributed system. Three parts never call each other directly and meet only on a pub/sub message bus: the World (simulated building plus robots), FleetMind (agents and planning) and a thin web viewer.

**Key Characteristics:**
- Multi-agent core run by a LangGraph state machine `understand → decide → plan → act → report` (`fleetmind/agents/orchestrator.py`)
- Bus messages shaped after VDA 5050 (`fleetmind/bus/topics.py`), with two interchangeable backends (MQTT or in-process) behind one interface (`fleetmind/bus/base.py`)
- FleetMind never reads the World. It keeps its own belief state built only from bus messages (`fleetmind/agents/state.py`); the World holds ground truth (`fleetmind/sim/world.py`)
- One asyncio loop ticks the simulation and pushes snapshots over a WebSocket (`fleetmind/server/app.py`); the browser only draws and sends commands
- Maps are data: a JSON file in `layouts/` is a warehouse, no code change needed

## Layers

Dependencies point downward. `fleetmind/agents/*` and `fleetmind/sim/*` never import each other; they meet only in `fleetmind/simulation.py`, through the bus.

**Web viewer:**
- Purpose: Control-room screen; draws and forwards input only
- Contains: `web/index.html`, `web/app.js` (controller), `web/render.js` (2D `MapView`), `web/render3d.js` (Three.js `MapView3D`)
- Depends on: The WebSocket JSON protocol only
- Used by: The supervisor's browser

**Server:**
- Purpose: HTTP/WebSocket adapter and real-time loop
- Contains: `Runtime` (owns one `Simulation`, the tick loop, per-client cursors, `act()` dispatch) in `fleetmind/server/app.py`
- Depends on: `fleetmind/simulation.py`, `fleetmind/layout.py`
- Used by: The web viewer

**Composition root:**
- Purpose: Wires one World and one FleetMind over a bus pair
- Contains: `Simulation` in `fleetmind/simulation.py` (also demo "surprise" events, map edits, a bus tap, `static_view()` / `snapshot()`)
- Depends on: bus, sim, agents
- Used by: Server, tests, `tools/soak.py`

**Agents:**
- Purpose: The fleet-management decision layer
- Contains: `orchestrator.py` (graph, bus handlers, intent and incident handlers), `command.py` (text → intents), `planner.py` (assignment, routing, order dispatch), `monitor.py` (reports → incidents), `reporter.py` (plain-language replies), `state.py` (`FleetState` and dataclasses), all in `fleetmind/agents/`
- Depends on: planning, bus, layout
- Used by: `fleetmind/simulation.py`

**Planning algorithms:**
- Purpose: Pure algorithms with no bus or agent imports
- Contains: `assignment.py` (OR-Tools vehicle routing, greedy fallback; distance comes in as a callable), `spacetime.py` (space-time A* with a `Reservations` table), `nav.py` (breadth-first distance maps and paths), all in `fleetmind/planning/`
- Depends on: `fleetmind/layout.py`
- Used by: `fleetmind/agents/planner.py`

**Simulation (robot side):**
- Purpose: Stand-in for the physical warehouse and robot firmware
- Contains: `fleetmind/sim/world.py` (ground-truth grid, obstacles, tick, conflict resolution), `fleetmind/sim/robot.py` (`RobotController`, talks only to the bus)
- Depends on: bus, layout
- Used by: `fleetmind/simulation.py`

**Message bus:**
- Purpose: Transport and message contract
- Contains: `fleetmind/bus/base.py` (`MessageBus`, `MemoryBus`, `MqttBus`, `create_bus_pair`, `topic_matches`), `fleetmind/bus/topics.py` (`Topics`, `make_order`)
- Depends on: Nothing in the app
- Used by: sim, agents, simulation

**Layout / domain base:**
- Purpose: The map as data and simulated time
- Contains: `list_layouts`, `load_layout`, `GridMap`, `SimClock` in `fleetmind/layout.py`
- Depends on: Nothing in the app
- Used by: sim, agents, planning, server

## Data Flow

**Typed or voice command to forklift motion:**

1. Browser: `say()` in `web/app.js` sends `{type:"command", text}` over `/ws`. Voice recognition happens in the browser; the server only sees text.
2. Server: `Runtime.act()` trims the text to 400 characters and starts `sim.fleet.handle_command(text)` as a task; replies with an ack.
3. `Orchestrator.handle_command` builds a context (shelves, trucks, robots, aisles, pending question, history) and awaits `CommandAgent.parse()`: Muse or Claude with a strict schema, falling back to `parse_rules()` on any error. The result is queued as a trigger.
4. `Runtime.loop()` calls `sim.pump()` and `sim.fleet.drain()`, which runs the graph once per trigger:
   - `_n_understand` logs which parser handled the sentence
   - `_n_decide` dispatches each intent to `_do_<action>`; `_do_move` creates a `Job` and `Task`s
   - `_n_plan` calls `PlannerAgent.assign()`: builds `assignment.Vehicle` and `assignment.Work` items and calls `assignment.solve()` (OR-Tools routing model, time-limited to 90 ms in the server); writes queues, finish ticks and truck ETAs back
   - `_n_act` calls `PlannerAgent.dispatch()`: `spacetime.route()` finds a path per forklift that avoids the others' reserved cells and head-on swaps, with detour and direct fallbacks; `make_order()` builds the order, published on `fleet/<robot>/order`
   - `_n_report` writes the plain-language reply through `ReporterAgent`
5. Bus delivery: handlers run only when the owner calls `pump()`, so everything runs on the asyncio thread. `RobotController._on_order` accepts, defers or rejects the order.
6. Simulation tick: `World.step()` every `BASE_TICK / speed` publishes the clock, collects each robot's intent, resolves conflicts and calls `RobotController.step()`, which moves, runs pick/drop/charge actions, drains the battery and publishes `fleet/<robot>/state`.
7. Feedback: `MonitorAgent` turns state, connection and clock messages into progress events and incidents (obstacle, traffic, breakdown, silent robot, low battery, truck at risk). Incidents re-enter the graph at `decide` and can re-plan with no human involved.
8. Back to the browser: `Runtime.broadcast()` sends at most one state message every 30 ms per client, with per-client cursors so timeline, chat and messages are incremental. `init` (the `static_view()` output) is sent on first contact or after a layout change.

**Demo surprises and map edits:**

1. `{type:"event", kind}` calls `Simulation.event()`, which changes the World only (toggle_obstacle, block_aisle, block_route, clear_obstacles, breakdown, repair, disconnect, reconnect, drain)
2. FleetMind learns of them only through robot state messages or a staff `fleet/site/report`
3. `urgent_order` is synthesised into a command sentence in `fleetmind/server/app.py`
4. `{type:"edit", cell, kind}` calls `Simulation.edit()`, which edits the World and publishes `fleet/site/map`; `Orchestrator._on_map` updates FleetMind's grid and invalidates `Nav`

**Layout loading (`fleetmind/layout.py`):**

1. `list_layouts()` globs `layouts/*.json`; sort order is crossdock, compact, megahub, footwear, then others
2. `load_layout(id)` reads `layouts/<id>.json` with no schema validation
3. `GridMap(layout)` deep-copies the layout into mutable rows and offers cell queries, `shelf_slots`, `drop_cells`, `chargers`, `aisle`
4. `SimClock(start, seconds_per_tick)` maps a tick to "HH:MM"; 10 s per tick unless the layout sets `seconds_per_tick`

**Layout file schema:**

| Field | Type | Consumers |
|---|---|---|
| `id` | str, equals the file name | `list_layouts`, layout selector in `web/app.js` |
| `name`, `description` | str | `list_layouts`, `Simulation.static_view` |
| `grid` | list[str], rectangular; `#` wall, `.` aisle floor, `A`–`Z` shelf, `1`–`9` dock door, `c` charger | `GridMap`, both web views |
| `aisles[]` | `{name: "Aisle N", cells: [[x,y],...]}` | `GridMap.aisle()`, `FleetState.aisle_of`, Command Agent context, floor shading |
| `trucks[]` | `{id: "Truck N", dock, departs: "HH:MM"}` | `FleetState`, `planner._nearest_drop`, web `findDocks()` |
| `forklifts[]` | `{id, name, pos, battery}` | `World`, `FleetState` |
| `scenario` | `{clock, commands[]}` | `SimClock` start, chat chips, guided demo |
| `seconds_per_tick` | number, optional | `SimClock` |
| `source`, `scale`, `staging`, `racks`, `demand` | optional metadata of a surveyed site (`layouts/footwear.json`) | passed to the viewer by `Simulation.static_view` |

**State Management:**
- In memory only. `FleetState` (belief) and `World` (truth) are rebuilt on every layout change or reset

## Key Abstractions

**MessageBus:**
- Purpose: One interface with queued, pump-based delivery so MQTT and in-process behave the same
- Examples: `MemoryBus`, `MqttBus`, `create_bus_pair()` in `fleetmind/bus/base.py`
- Pattern: Strategy

**GridMap / SimClock:**
- Purpose: The map as data, and simulated time
- Examples: `fleetmind/layout.py`
- Pattern: Value object built from a layout dict

**World / RobotController:**
- Purpose: Ground truth and the robot-side protocol endpoint
- Examples: `fleetmind/sim/world.py`, `fleetmind/sim/robot.py`

**FleetState and its dataclasses:**
- Purpose: FleetMind's belief state, timeline log, chat, KPIs, snapshot
- Examples: `FleetState`, `Task`, `Job`, `Truck`, `RobotView` in `fleetmind/agents/state.py`

**Orchestrator:**
- Purpose: LangGraph `StateGraph` with a trigger queue, `_do_<action>` intent handlers and `_apply_incident`
- Examples: `fleetmind/agents/orchestrator.py`
- Pattern: State machine with name-based dispatch

**CommandAgent:**
- Purpose: Strategy choice between LLM providers and the rule parser
- Examples: `CommandAgent`, `Intent`, `Parsed`, `parse_rules` in `fleetmind/agents/command.py`

**PlannerAgent and the solver types:**
- Purpose: `assign()` (who does what), `dispatch()` (exact paths), `warm_up()`
- Examples: `fleetmind/agents/planner.py`; `Vehicle`, `Work`, `Assignment`, `solve()` in `fleetmind/planning/assignment.py`; `Reservations`, `plan_path()`, `route()` in `fleetmind/planning/spacetime.py`; `Nav` in `fleetmind/planning/nav.py`

**MapView / MapView3D:**
- Purpose: Interchangeable views with the same method set (`setLayout`, `setGrid`, `update`, `activate`, `cellAt`, `robotAt`)
- Examples: `web/render.js`, `web/render3d.js`

## Entry Points

**Launcher:**
- Location: `run.sh`
- Triggers: `./run.sh`
- Responsibilities: Pick a free port from 8790, create `.venv` on first run, start Mosquitto if installed, source `.env`, start Uvicorn

**Server app:**
- Location: `fleetmind/server/app.py` (`app = FastAPI(lifespan=...)`)
- Triggers: Uvicorn
- Responsibilities: Create the global `runtime`, start `runtime.loop()`. Routes: `GET /`, `GET /api/state`, `GET /api/log`, `POST /api/action`, `WS /ws`, static mount of `web/`

**Web page:**
- Location: `web/index.html` → `web/app.js`
- Triggers: Browser

**Tools:**
- Location: `tools/soak.py`, `tools/make_layouts.py`, `tools/build_real_layout.py`, `tools/record_explainer.mjs`
- Triggers: Run by hand

## Error Handling

**Strategy:** Keep the demo alive and degrade gracefully at every outside dependency.

**Patterns:**
- `Runtime.loop` catches every exception per iteration and prints it; `broadcast()` drops failing clients; the WebSocket handler returns `act()` exceptions in the ack
- LLM → rule parser (timeouts plus `except Exception`, recorded in `last_error` and the timeline)
- OR-Tools → greedy solver, logged as "Solver fallback" (`fleetmind/planning/assignment.py`)
- Space-time A* → detour → direct path (`fleetmind/planning/spacetime.py`)
- MQTT → in-process bus (`create_bus_pair`); malformed MQTT payloads are dropped
- Domain outcomes are return values (`None` or `{"ok": False}`), not exceptions; robots reject bad orders with an `orderRejected` event that becomes a Monitor incident
- Missing or unknown command fields lead to a clarifying question; big orders and cancels need confirmation

## Cross-Cutting Concerns

**Logging:**
- No Python `logging`. Domain logging goes through `FleetState.log(...)` into an in-memory timeline and `FleetState.say()` into chat, streamed to the UI and exported by `/api/log`. Bus traffic is tapped into a 400-entry deque in `Simulation._tap`

**Validation:**
- Pydantic `Intent` / `Parsed` plus a strict JSON schema for LLM output; command text clamped to 400 characters; speed clamped to 0.25–8. No validation of WebSocket/REST payload shapes or of layout files beyond the test

**Authentication:**
- None. The server binds to 127.0.0.1 only

**Concurrency:**
- One asyncio loop. Bus messages are delivered only on `pump()`; MQTT's network thread only enqueues. LLM calls are the only real awaits

**Determinism:**
- Seeded `random.Random` in the World and per robot; `delays=False` in tests turns off randomness

**Metrics:**
- `FleetState.kpi` (delivered, replans, incidents, auto_resolved, commands, plan_ms, orders_sent, utilisation)

---

*Architecture analysis: 2026-11-28*
*Update when major patterns change*
