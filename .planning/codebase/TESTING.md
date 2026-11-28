# Testing Patterns

**Analysis Date:** 2026-11-28

## Test Framework

**Runner:**
- pytest 9.2, no plugins (no pytest-asyncio, pytest-cov or pytest-mock)
- Config: `pytest.ini` in the project root (`testpaths = tests`, `pythonpath = .`)
- No `conftest.py`, no registered markers

**Assertion Library:**
- Bare `assert`, often with a message stating the invariant

**Run Commands:**
```bash
.venv/bin/python -m pytest                                   # Run all tests (52)
.venv/bin/pytest tests/test_scenarios.py -k rule_parser      # Single file / filter
PYTHONPATH=. .venv/bin/python tools/soak.py 8                # Randomised soak on every layout (not pytest)
mosquitto -p 1883 &                                          # Start a broker so tests/test_mqtt.py runs
```

The venv is created by `run.sh` on first start. There is no watch mode and no coverage command.

## Test File Organization

**Location:**
- Flat in `tests/`, no `__init__.py`, no sub-folders. Each file covers one layer

**Naming:**
- `tests/test_<area>.py`
- Test functions are long descriptive sentences: `test_blocked_aisle_is_detected_and_rerouted_without_a_command`, `test_robots_never_share_a_cell_head_on`

**Structure:**
```
tests/
  test_planning.py    # Nav, Reservations/plan_path/route, solve
  test_sim.py         # Bus topic matching, layout validity, robot controller over MemoryBus
  test_scenarios.py   # Rule-parser tables and end-to-end scenarios through Simulation
  test_mqtt.py        # Real broker integration, skipped when no broker
```

## Test Structure

**Suite Organization:**
```python
def test_breakdown_reassigns_work():
    async def go():
        s = sim()
        await s.say("Move 6 pallets from shelf B to Truck 2")
        await s.step(12)
        s.event("breakdown", robot="forkliftA")
        await s.step(3)
        assert s.fleet.s.robots["forkliftA"].broken
        assert not s.fleet.s.robots["forkliftA"].queue
        await run_until(s, lambda: loaded(s, "Truck 2") == 6)
    asyncio.run(go())
```

**Patterns:**
- Plain functions, no test classes, no unittest
- Async tests wrap a nested `async def go()` in `asyncio.run(go())`
- Scenario tests drive the system as a user would: give a command in English, inject a surprise, run until a condition holds, assert on state and chat replies
  - `s.say(text)` returns FleetMind's reply text; `s.step(n)` advances ticks; `s.event(kind, **kw)` injects a surprise; `s.edit(cell, kind)` changes the map
  - Assertions read `s.fleet.s` (FleetMind's view), `s.world` (ground truth), `s.fleet.s.kpi`, `s.fleet.s.chat`, `s.fleet.s.timeline`
- Synchronous robot and bus tests pump buses by hand: `bus.pump(); fleet_bus.pump(); world.step()`
- Groups within a file are separated by divider comments

## Mocking

**Framework:**
- pytest's built-in `monkeypatch` only. Nothing uses `unittest.mock`

**Patterns:**
```python
def test_model_failure_falls_back_to_rules(monkeypatch):
    monkeypatch.setenv("MODEL_API_KEY", "test-key")
    monkeypatch.setenv("FLEETMIND_PROVIDER", "muse")
    agent = CommandAgent()
    async def boom(text, ctx):
        raise RuntimeError("Meta Model API returned 503")
    monkeypatch.setattr(agent, "_parse_muse", boom)
    out = asyncio.run(agent.parse("prioritize truck 3", CTX))
    assert out["source"] == "rules" and ...
```

**What to Mock:**
- Almost nothing. Real objects are swapped in through dependency injection:
  - LLM: `Simulation(..., use_llm=False)` forces the deterministic rule parser. Tests never call a real model
  - MQTT: the in-process `MemoryBus` (a real implementation that JSON round-trips payloads) is the default
  - Randomness: `delays=False` and the default `seed=7`
  - Solver run time: `time_limit_ms=40` in scenarios, `80`/`100` in planning tests

**What NOT to Mock:**
- The bus, the World, the planner, the solver. Scenario tests run the whole stack
- Time: the simulation is tick-based, so no clock mocking is needed

## Fixtures and Factories

**Test Data:**
```python
# tests/test_scenarios.py
CTX = {"shelves": list("ABCDEFGHIJ"), "trucks": ["Truck 1", "Truck 2", "Truck 3"],
       "robots": ["Forklift A", "Forklift B", "Forklift C"], "aisles": ["Aisle 1"], "pending": None}

def sim(layout="crossdock", delays=False):
    return Simulation(layout, use_llm=False, delays=delays, time_limit_ms=40)

async def run_until(s: Simulation, cond, limit=900):
    for _ in range(limit):
        await s.step()
        pos = [r.pos for r in s.world.robots.values()]
        assert len(pos) == len(set(pos)), "two forklifts in one square"
        assert all(s.world.grid.drivable(p) and p not in s.world.obstacles for p in pos)
        if cond():
            return s.world.tick
    raise AssertionError(f"not finished after {limit} ticks: {s.fleet.s.snapshot()['trucks']}")

# tests/test_sim.py
def make_world(layout_id="crossdock"):
    bus = MemoryBus()
    fleet_bus = bus.peer()
    world = World(load_layout(layout_id), bus, Topics(), delays=False)
    return world, bus, fleet_bus

# tests/test_planning.py
def nav_for(layout_id="crossdock", blocked=None):
    return Nav(GridMap(load_layout(layout_id)), blocked if blocked is not None else set())
```

**Location:**
- No `@pytest.fixture` anywhere. Each test file defines small module-level factory and helper functions and calls them directly
- `run_until` checks the safety invariants (no two forklifts in one square, never on a non-drivable or obstacle cell) on every tick of every scenario
- Test data is the real layout JSON in `layouts/`, loaded with `load_layout`. Grid coordinates in tests are hard-coded against `layouts/crossdock.json`
- Messages are built with the production helper `make_order(...)` from `fleetmind/bus/topics.py`

## Coverage

**Requirements:**
- No target and no coverage tool. Coverage is by behaviour

**Configuration:**
- Not applicable

**What is covered:**
- The robot loop, routing, OR-Tools assignment, the rule parser, and full scenarios: re-prioritise, blocked aisle, breakdown, silent robot, low battery, urgent order, fleet stop, truck hold, cancel with confirmation, clarification dialogue, map edit, and all four layouts (`compact`, `megahub` and `footwear` through `test_other_layouts_work_unchanged`)
- Each scenario asserts every pallet is delivered and no two forklifts ever share a square
- The greedy fallback is guarded against: tests assert `res.solver == "OR-Tools"` and no "Solver fallback" timeline entry

**Known gaps:**
- `fleetmind/server/app.py` has no tests
- No front-end tests or JS tooling
- The Claude path has never run with a real key; the Muse path is only tested through its failure fallback
- `ReporterAgent` text is checked only through reply substrings
- No scale or performance tests

## Test Types

**Unit Tests:**
- `tests/test_planning.py` (pure algorithms, deterministic coordinates), `test_topic_matching` and `test_layouts_are_valid` in `tests/test_sim.py`, `test_rule_parser*` in `tests/test_scenarios.py`

**Integration Tests:**
- Robot-controller tests in `tests/test_sim.py` (`World` + `MemoryBus`, publishing VDA 5050-style orders and asserting state messages)
- `tests/test_mqtt.py` against a real Mosquitto broker, gated by `pytestmark = pytest.mark.skipif(not broker_reachable(), ...)` and isolated with unique client ids and topic namespaces

**E2E Tests:**
- Most of `tests/test_scenarios.py`: from an English command to delivered pallets, with injected failures, no LLM, in-process bus
- `tools/soak.py`: random orders and surprises across every layout and seed, checks for collisions and completion, prints `FAIL <layout> seed <n>: ...` (outside pytest)
- `tools/record_explainer.mjs`: visual recording against a running server; not an automated test

## Common Patterns

**Async Testing:**
```python
def test_something():
    async def go():
        s = sim()
        reply = await s.say("prioritize truck 3")
        assert "Truck 3 is now first" in reply
    asyncio.run(go())
```

**Error Testing:**
- Failures are asserted through fallbacks and visible state, not `pytest.raises`: `assert out["source"] == "rules"`, `assert any("silent" in m["text"] for m in s.fleet.s.chat)`

**Table-driven tests:**
```python
@pytest.mark.parametrize("text,expect", [
    ("Move 6 pallets from shelf A to Truck 2 with 2 forklifts",
     {"action": "move", "pallets": 6, "shelf": "A", "truck": "Truck 2", "forklifts": 2}),
    ("prioritise truck 1", {"action": "prioritize", "truck": "Truck 1"}),
])
def test_rule_parser(text, expect):
    got = parse_rules(text, CTX)
    assert len(got) == 1
    assert got[0] == expect
```

**Other habits:**
- Poll with `run_until(s, lambda: <condition>, limit=N)` instead of fixed waits
- Compare FleetMind's belief with ground truth: `assert cell not in s.fleet.s.known_obstacles, "FleetMind must not know before a robot senses it"`
- Assert ordering with relative comparisons (`assert loaded(s, "Truck 2") < 8`, then run until 8)
- Assert on KPIs and timeline entries (`s.fleet.s.kpi["delivered"] == 6`)

**Snapshot Testing:**
- Not used

---

*Testing analysis: 2026-11-28*
*Update when test patterns change*
