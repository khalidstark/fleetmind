# Codebase Concerns

**Analysis Date:** 2026-11-28

Context: this is a local demo app. There are no TODO/FIXME markers in the code. Sizes today: compact 19x12 with 2 forklifts, crossdock 26x15 with 3, megahub 36x19 with 6, footwear 52x30 (1,560 squares) with 6.

## Tech Debt

**Orchestrator is one 700-line class:**
- Issue: `fleetmind/agents/orchestrator.py` holds the graph wiring, bus handlers, about 15 `_do_*` intent handlers and a 100-line `if/elif` chain in `_apply_incident`
- Why: Grew during the hackathon build
- Impact: Adding an incident or intent means editing a long branch chain; state-change bugs are hard to spot
- Fix approach: Move intent handlers to `fleetmind/agents/intents.py` and incident handlers to `fleetmind/agents/incidents.py`, one handler per type in a dict

**Command Agent duplication and drift:**
- Issue: In `fleetmind/agents/command.py`, `_parse_llm` rebuilds the prompt that `_user_message` already builds, and the `ACTIONS` tuple repeats the `Intent.action` Literal
- Impact: Prompt changes must be made twice; enum drift silently breaks one provider (see Known Bugs)
- Fix approach: Have `_parse_llm` call `_user_message`; derive `ACTIONS` from the Literal with `typing.get_args`

**2D and 3D views duplicate logic:**
- Issue: `findDocks`, `robotAt`, `ch`, animation state, colour assignment, shelf/dock character tests, palette constants and trailer length appear in both `web/render.js` and `web/render3d.js`
- Impact: A layout-format change has to be made in two places plus Python
- Fix approach: A shared `web/layout-model.js` and `web/theme.js`

**Grid-character meaning is defined in several places:**
- Issue: `fleetmind/layout.py`, `fleetmind/sim/world.py`, `web/render.js`, `web/render3d.js`, `tools/make_layouts.py`
- Impact: Adding a cell type needs coordinated edits with nothing to catch a miss
- Fix approach: One legend table, sent to the client in `static_view()`

**Hard-coded tuning constants:**
- Issue: `horizon=140`, `max_expand=40000`, `tail=6` (`fleetmind/planning/spacetime.py`); `BIG=10_000`, penalty `50_000_000`, Time capacity `200_000` (`fleetmind/planning/assignment.py`); `MAX_WORK=60`, `HANDLE_TICKS=4` (`fleetmind/agents/planner.py`); `weight_of` (`fleetmind/agents/state.py`); `time_limit_ms=90`, `BASE_TICK` (`fleetmind/server/app.py`)
- Impact: These are the knobs that must change with site size, and none is in the README Settings table
- Fix approach: One `fleetmind/config.py` with env overrides and defaults derived from grid size

**Unbounded in-memory state:**
- Issue: `timeline`, `chat`, `kpi["plan_ms"]` and finished tasks in `fleetmind/agents/state.py` are never purged
- Impact: Long sessions grow; `snapshot()` loops over every task ever created on each broadcast
- Fix approach: `deque(maxlen=...)`, archive finished tasks, cap the timeline

**Server reaches into private attributes; guided demo is hard-coded:**
- Issue: `sim._msg_seq` in `fleetmind/server/app.py`; `runDemo` in `web/app.js` hard-codes layout ids, shelves, trucks and wall-clock pauses; `list_layouts` hard-codes the sort order
- Fix approach: Public `bus_count`; drive the demo from the layout's `scenario` block; optional `order` field in layout files

## Known Bugs

**Muse cannot return the `thanks` intent:**
- Symptoms: With Muse active, "thanks" comes back as another action (likely a clarifying question)
- Trigger: `ACTIONS` in `fleetmind/agents/command.py` lacks `"thanks"` while `Intent.action` includes it
- Root cause: Duplicated enum
- Fix: Derive the enum from the Literal and assert enum equality in `tests/test_scenarios.py`

**A failed layout switch leaves the server on a closed simulation:**
- Symptoms: Fleet stops receiving state while the loop keeps stepping; HTTP 500 over `/api/action`
- Trigger: An unknown or invalid layout id in `{"type":"control","action":"layout","value":...}`
- Root cause: `Runtime.start` in `fleetmind/server/app.py` closes the old simulation before building the new one
- Fix: Build and validate first, then swap; check the id against `list_layouts()`

**Supervisor commands can run out of order:**
- Symptoms: With LLM latency, a later short command can be applied before an earlier one; task exceptions are never seen
- Trigger: Two commands sent quickly; `Runtime.act` starts each with `create_task` and drops the reference
- Fix: A per-simulation `asyncio.Queue` with one worker; drop results whose `generation` is stale

**Unreachable trips are priced instead of forbidden:**
- Symptoms: A task assigned to a forklift that cannot reach it; finish times inflated by about 10,000 ticks
- Trigger: A forklift boxed in by obstacles, or an undrivable task-to-task hop
- Root cause: `d()` in `fleetmind/planning/assignment.py` maps "unreachable" to `BIG = 10_000`, far below the 50,000,000 drop penalty
- Workaround: The greedy fallback checks `t < BIG` and is not affected
- Fix: Remove the vehicle from `VehicleVar(index)` for infeasible arcs, or treat any finish ≥ `BIG` as unassigned

**Two server instances on one MQTT broker clash:**
- Symptoms: Reconnect churn; the two simulations receive each other's robot messages
- Trigger: Starting a second `run.sh` while a broker is running
- Root cause: Fixed client ids and namespace in `create_bus_pair` (`fleetmind/bus/base.py`)
- Fix: Pass a unique tag and namespace per process from `Runtime.start`

**Reopening an aisle also forgets obstacles the robots found:**
- Symptoms: A forklift drives back in and has to re-detect a real obstacle
- Root cause: `_do_clear_obstacle` in `fleetmind/agents/orchestrator.py` removes every known obstacle in the aisle
- Fix: Track supervisor-closed cells separately from sensor-detected obstacles

**A failed MQTT connect is mislabelled:**
- Symptoms: The UI says "no MQTT broker found" when the broker is reachable but the connection failed
- Root cause: `except Exception: pass` in `create_bus_pair`
- Fix: Keep the exception text in the label

**Map editor merges new racks into shelf Z once letters run out:**
- Root cause: `next(..., "Z")` in `edit_cell` (`fleetmind/sim/world.py`). `layouts/footwear.json` already uses 18 of 26 letters
- Fix: Refuse the edit, or move to multi-character shelf ids

## Security Considerations

**No authentication and no WebSocket Origin check:**
- Risk: Any client, including any web page open in the presenter's browser, can connect to `/ws` and drive the demo or trigger paid LLM calls (`fleetmind/server/app.py`)
- Current mitigation: `run.sh` binds to 127.0.0.1
- Recommendations: Check the `origin` header; optional shared token; document "localhost only"

**Layout ids allow path traversal:**
- Risk: `LAYOUT_DIR / f"{layout_id}.json"` in `fleetmind/layout.py` reads any `.json` the process can access
- Current mitigation: None
- Recommendations: Accept only ids returned by `list_layouts()`

**Unbounded inputs:**
- Risk: "move 9999999 pallets" then "yes" creates millions of `Task` objects; no rate limit on LLM-backed commands (`fleetmind/agents/command.py`, `fleetmind/agents/orchestrator.py`)
- Current mitigation: Commands capped at 400 characters; `BIG_ORDER` asks for confirmation
- Recommendations: Hard upper bound on pallets; per-client rate limit

**Bus payloads are trusted and the broker is anonymous:**
- Risk: Any process that can reach the broker can inject state, map edits or orders; a malformed payload aborts the rest of a `pump()` batch (`fleetmind/bus/base.py`, `fleetmind/agents/monitor.py`, `fleetmind/agents/orchestrator.py`)
- Current mitigation: Local broker
- Recommendations: Bind Mosquitto to 127.0.0.1 by config; validate payloads at the bus boundary; whitelist map characters in `_on_map`

**Internal error details sent to clients:**
- Risk: Minor; the WebSocket ack returns `repr(e)`
- Recommendations: Generic error to the client, detail to the log

Checked and fine: `.env` is gitignored, no secrets in source, Three.js is vendored, `web/app.js` escapes user and LLM text with `esc()`, LLM output is schema-constrained and validated.

## Performance Bottlenecks

**All planning runs on the asyncio event loop:**
- Problem: `planner.assign()` and `planner.dispatch()` block WebSocket traffic and the clock (`fleetmind/server/app.py`, `fleetmind/agents/orchestrator.py`, `fleetmind/agents/planner.py`)
- Measurement: About 100–200 ms per plan at sample sizes; on `footwear` the median plan is about 18 ms and the worst observed 237 ms
- Cause: Synchronous calls inside async graph nodes
- Improvement path: `asyncio.to_thread` or a process pool on a snapshot

**A failed coordinated search uses the full expansion budget:**
- Problem: `plan_path` in `fleetmind/planning/spacetime.py` searches until `max_expand=40000` before `route()` falls back
- Measurement: Roughly 0.1–0.3 s per failure
- Cause: No cheap goal-availability check; `_build` runs one search per drop cell
- Improvement path: Check the goal first; choose the drop cell with static `dist` and run one search

**Reservations are rebuilt for every forklift:**
- Problem: `reservations()` in `fleetmind/agents/planner.py` rebuilds every other robot's timeline per dispatched robot, O(R² x route length)
- Improvement path: One table per `dispatch()`, updated as each order is fixed

**Distance cache is wiped on every obstacle:**
- Problem: `Nav.invalidate()` in `fleetmind/planning/nav.py` clears every cached breadth-first map; the next `assign()` repeats a full-grid search per pick and drop target. The cache has no size limit
- Improvement path: LRU limit; invalidate only affected maps; precompute key-point distances per map version

**Full snapshot serialised per client at up to about 33 Hz:**
- Problem: `broadcast` / `payload_for` in `fleetmind/server/app.py` rebuild and `json.dumps` the whole snapshot per client
- Improvement path: Build the shared part once; send routes only when an order changes

**2D view redraws the whole floor every frame:**
- Problem: `web/render.js` `draw` → `drawFloor` for every cell each animation frame
- Improvement path: Draw the static floor to an offscreen canvas once per grid version

## Fragile Areas

**Layouts are not validated at load time:**
- Why fragile: `GridMap.__init__` trusts the file; ragged rows, out-of-bounds aisles, a missing dock digit or a forklift on a wall fail deep in navigation or in the renderers
- Common failures: `IndexError`, `min()` of an empty list in `planner._nearest_drop`, renderer crash on `a.cells[0]`
- Safe modification: Generate layouts with `tools/make_layouts.py` or `tools/build_real_layout.py` and run `tests/test_sim.py::test_layouts_are_valid`
- Test coverage: Only shipped files are checked
- Fix: `validate_layout()` called from `load_layout` and reused in the test

**Hard-coded sizes and shapes in the viewers:**
- Why fragile: Dock side is inferred from the outer wall only (`findDocks` in both views); instanced pools are fixed at 4000 route segments, 64 route ends and 256 pick markers (`web/render3d.js`); camera far plane and framing stop at 400 units; shadow map fixed at 2048²; floor texture hits canvas limits above about 170 cells per side; 2D inset fixed at `{ l: 250, b: 46 }` with no zoom or pan; 8 robot colours; aisle names assumed to look like "Aisle N"
- Common failures: Markers silently dropped; trailers drawn in the wrong place for internal docks; unreadable 2D cells on large sites
- Safe modification: Change both views together; test with `megahub` and `footwear`
- Test coverage: None

**Guided demo depends on exact layouts and timings:**
- Why fragile: `runDemo` in `web/app.js` and `tools/record_explainer.mjs` use wall-clock pauses and specific shelf, truck and layout ids
- Common failures: Changing a sample layout or solver speed breaks the recorded demos without any error
- Safe modification: Read the steps from `layout.scenario` and wait on state predicates

**Runtime loop's catch-all hides failures:**
- Why fragile: `Runtime.loop` prints `repr(e)` with no traceback; a recurring error repeats every 12 ms while the UI looks alive
- Safe modification: `logging.exception`, an error counter in the snapshot

**Silent solver fallback:**
- Why fragile: `solve` in `fleetmind/planning/assignment.py` catches programming errors too and uses greedy; it is reported in the timeline, but a `TypeError` in matrix building reads as "OR-Tools unavailable"
- Test coverage: Tests assert that the fallback did not happen in normal scenarios

## Scaling Limits

**OR-Tools assignment:**
- Current capacity: Up to `MAX_WORK=60` tasks per plan in 90 ms
- Limit: Each matrix entry calls `nav.dist()`; after a cache wipe that is a full-grid search per target. With 60 tasks over 18 vehicles guided local search barely improves the first solution in 90 ms. `weight_of` has only three priority levels (144/12/1), so trucks ranked 3rd or lower are equal
- Symptoms at limit: Worse plans still reported as "searched until the time limit"; trucks outside the top 60 tasks show no ETA
- Scaling path: Precompute key-point distances; scale the time limit with problem size or move solving off the loop; rolling batches; rank-based weights

**Space-time A*:**
- Current capacity: `horizon=140` ticks. The longest trip on `footwear` is about 75 squares, inside the horizon
- Limit: Trips over about 140 ticks including waits return `None`
- Symptoms at limit: Fallback to paths that ignore other robots; more traffic incidents and possible deadlocks in narrow aisles
- Scaling path: Horizon from path length; windowed cooperative A*; one reservation table per dispatch

**Nav cache memory:**
- Current capacity: One full-grid dict per goal ever queried
- Limit: Hundreds of goals on a 6,800-cell site exceed 100 MB
- Scaling path: LRU limit plus key-point precomputation

**Layout format:**
- Current capacity: 26 shelf letters, 9 dock digits, one charger type
- Limit: The rule parser and the LLM prompt assume single-letter ids, so "shelf AA" or "Forklift 12" cannot be addressed
- Scaling path: List shelves, docks and chargers separately with ids and cell lists

**At about 10x cells and 3x forklifts, in order:** coordinated routing degrades, replans block the event loop for seconds, the layout format runs out of names, the 2D view becomes unreadable, assignment quality drops under the fixed limit.

## Dependencies at Risk

**Nothing is pinned:**
- Risk: `requirements.txt` has no versions except `paho-mqtt>=2.0`; no lock file; no declared Python version
- Impact: A fresh install can pick up breaking releases
- Migration plan: Pin with `==` or a lock file; add `.python-version`; split dev dependencies

**anthropic:**
- Risk: `fleetmind/agents/command.py` uses version-specific beta surface, and the path has never run with a real key
- Impact: A break shows only as a silent fallback to the rule parser

**ortools:**
- Risk: `pywrapcp` routing API details shift between majors
- Impact: A break silently switches to greedy

**langgraph:**
- Risk: Fast-moving 1.x API for a fixed five-node graph
- Migration plan: Keep if it is part of the pitch; otherwise a plain async function gives identical behaviour

**pydantic:**
- Risk: Used directly in `fleetmind/agents/command.py` but not declared
- Migration plan: Declare it

**Recording tool:**
- Risk: `tools/record_explainer.mjs` imports `puppeteer-core` with no `package.json` and hard-codes the macOS Chrome path and port 8790

**run.sh installs once:**
- Risk: `pip install -r requirements.txt` runs only when `.venv` does not exist, so requirement changes never reach an existing venv

## Missing Critical Features

**Access control on the control API:**
- Problem: No auth or Origin check
- Current workaround: Localhost binding
- Implementation complexity: Low

**Persistence:**
- Problem: Fleet state, jobs, decision log and map edits live only in memory
- Current workaround: Download the decision log by hand
- Blocks: Recovery after a restart
- Implementation complexity: Medium (append-only event log and replay)

**Layout validation and schema:**
- Problem: No validator or written schema beyond the README paragraph
- Implementation complexity: Low

**Bounded planning time:**
- Problem: No setting caps total time per decision (solver plus routing), and planning is not offloaded
- Implementation complexity: Medium

**Configuration:**
- Problem: MQTT host and port are hard-coded; planner tuning cannot be set through env
- Implementation complexity: Low

**Structured logging and health endpoint:**
- Problem: Errors are printed; no `/healthz`
- Implementation complexity: Low

## Test Coverage Gaps

**Server:**
- What's not tested: `Runtime.act`, the WebSocket protocol, `/api/state`, `/api/log`, `/api/action`, layout switching, broadcast deltas (`fleetmind/server/app.py`)
- Risk: The layout-switch and command-ordering bugs above go unnoticed
- Priority: High
- Difficulty to test: Low; `httpx` is installed, so FastAPI `TestClient` works

**Front end:**
- What's not tested: Everything in `web/`
- Risk: Dock detection, pool caps and message handling break silently
- Priority: High
- Difficulty to test: Medium; needs a headless-browser smoke test

**LLM paths:**
- What's not tested: `_parse_llm` is never executed; `_parse_muse` only through a forced failure; no enum-parity check
- Priority: Medium
- Difficulty to test: Low with mocked HTTP responses

**Planning edge cases:**
- What's not tested: Forced `_solve_greedy`, unreachable vehicle-to-pick arcs, horizon or `max_expand` exhaustion, `Nav` cache invalidation
- Priority: Medium

**Scale and performance:**
- What's not tested: No generated large layout with assertions on plan time or the share of coordinated routes; `tools/soak.py` is not run automatically and there is no CI
- Priority: Medium

**Layout validation:**
- What's not tested: Negative cases (ragged grid, missing dock, aisle out of bounds, forklift on a wall)
- Priority: Low until a validator exists

**Reporter:**
- What's not tested: Only substring checks
- Priority: Low

## Documentation Gaps

- `README.md` has no full layout format reference (fields, limits, what fails if they are broken)
- No reference for the control API message types accepted by `/api/action` and `/ws`
- No "Scaling" section explaining the 90 ms limit, `MAX_WORK`, the A* horizon and the single event loop
- No security note that the server is localhost-only with no authentication
- `tools/record_explainer.mjs` usage and prerequisites are undocumented

---

*Concerns audit: 2026-11-28*
*Update as issues are fixed or new ones discovered*
