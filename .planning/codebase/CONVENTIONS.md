# Coding Conventions

**Analysis Date:** 2026-11-28

No linter or formatter is configured (no ruff, black, isort, mypy, ESLint or Prettier). Consistency is by convention only; match what is described here.

## Naming Patterns

**Files:**
- Python modules: short, lowercase, single word, grouped by role into packages (`fleetmind/agents/planner.py`, `fleetmind/planning/nav.py`)
- Scripts: snake_case (`tools/make_layouts.py`, `tools/build_real_layout.py`)
- Front end: lowercase, words may run together (`web/render3d.js`)
- Tests: `tests/test_<area>.py`

**Functions:**
- snake_case, often short verbs (`solve`, `pump`, `step`, `say`, `settle`)
- Private helpers take a leading underscore (`_solve_ortools`, `_clause`)
- Bus handlers `_on_<thing>`; LangGraph node methods `_n_<node>`; intent handlers `_do_<action>`
- Read-only derived values are `@property` (`Truck.remaining`, `RobotView.usable`)
- JS: camelCase functions and variables (`renderTrucks`, `applyInit`)

**Variables:**
- Very short local names are normal: `s` (state or simulation), `w` (world), `r` (robot), `t` (truck or text), `c` (cell), `p` (path), `out`, `res`
- An object's fleet state is always `self.s`; tests reach it as `s.fleet.s`
- Non-public state takes an underscore (`self._queue`, `self._dirty`)
- Constants: module-level UPPER_SNAKE_CASE with `_` digit separators (`BIG = 10_000`, `HANDLE_TICKS`, `MAX_WORK`)
- British spelling throughout: `colours`, `NEIGHBOURS`, `utilisation`, `prioritise`
- Environment variables are prefixed `FLEETMIND_`, except the provider keys

**Types:**
- Classes are PascalCase with role suffixes: `*Agent`, `*Bus`, `*View`, `*Controller`
- Domain dataclasses are plain nouns: `Task`, `Job`, `Truck`, `Vehicle`, `Work`, `Assignment`
- The alias `Cell = tuple[int, int]` is re-declared at module level in each file that needs it

## Code Style

**Formatting (Python):**
- 4 spaces; double quotes; triple-double-quote docstrings
- Lines run to about 110–120 characters with no enforced limit
- Continuation lines align under the opening bracket
- Dense style is accepted: tuple-unpacking assignments on one line, occasional semicolon-joined statements, dict spread in returns
- Every package module starts with `from __future__ import annotations`
- Modern type hints (`str | None`, `list[str]`, `dict[str, set[str]]`); public methods are annotated, private helpers and callbacks often are not
- Domain records are `@dataclass` with defaults and `field(default_factory=...)`; no `frozen` or `slots`
- Pydantic `BaseModel` only for LLM structured output (`fleetmind/agents/command.py`); everything else on the bus and in snapshots is plain dicts
- Inline field comments document allowed values: `status: str = "pending"   # pending | assigned | picked | done | cancelled`

**Formatting (front end):**
- Plain ES modules, no framework, no build step; 2 spaces; double quotes; template literals; semicolons
- Arrow functions and one-line helpers are common; lines are long
- Views are classes (`MapView`, `MapView3D`) with fields set in the constructor
- HTML is built with template strings and escaped with `esc()`; DOM is written only when the markup changes (`setHtml`)
- CSS: 2 spaces, custom properties in `:root`, short rules on one line

**Linting:**
- Not configured

## Import Organization

**Order:**
1. `from __future__ import annotations`
2. Standard library
3. Third-party packages
4. Local imports

**Grouping:**
- Blank line between groups; plain `import x` before `from x import y`, alphabetical

**Path Aliases:**
- None. Inside the package imports are relative (`from ..layout import GridMap`); tests and tools use absolute `fleetmind.` imports
- Heavy or optional dependencies are imported lazily inside functions (`anthropic`, `httpx`, `paho.mqtt.client`, `ortools`), so the core starts fast and runs without them
- Planner code imports the module, not its names (`assignment.Work`, `assignment.solve`)
- No `__all__`; `__init__.py` files are empty

## Error Handling

**Patterns:**
- Degrade gracefully: failures fall back rather than propagate (LLM → rule parser, OR-Tools → greedy, MQTT → in-process bus)
- Broad `except Exception` is common at outside boundaries and usually carries a reason comment (`# keep the demo alive whatever happens`)
- Narrow excepts where the failure is known (`queue.Empty`, `OSError`, `ValueError`)
- Timeouts wrap every external call (`asyncio.wait_for`, client timeouts)

**Error Types:**
- No custom exception classes. Explicit raises are rare and use built-ins with descriptive f-string messages (`RuntimeError`, `ConnectionError`, `NotImplementedError`)
- Command and API results are dicts with an `ok` flag instead of exceptions: `{"ok": False, "error": "unknown robot"}`
- Lookups return `None` rather than raising (`find_robot`, `find_truck`, `aisle_of`)
- A fallback must be visible: record it (`last_error`, an `out.note`, a timeline entry) so the UI can say which path ran

## Logging

**Framework:**
- The stdlib `logging` module is not used
- User-facing decision log: `FleetState.log(agent, title, detail="", level="info", run=None, data=None)` appends to `self.timeline`; `FleetState.say(role, text, ...)` appends to `self.chat` (`fleetmind/agents/state.py`)
- Levels in use: `info`, `good`, `warn`, `alert`, `action`, `routine`

**Patterns:**
- Log every agent decision with the numbers behind it; the timeline is streamed to the UI and exported by `GET /api/log`
- Counters go in `s.kpi`
- `print` only in scripts and in the server's catch-all; JS uses `console.warn` sparingly

## Comments

**When to Comment:**
- Every Python module opens with a docstring: a one-line "Name: what it does" summary, then a short paragraph on design intent or the boundary it keeps
- Function docstrings are one plain-English line, only on non-obvious functions; no Args/Returns sections
- Inline comments are short "why" notes after two or more spaces, often aligned in columns
- Section dividers split long modules: `# ------------------------------------------------------------ bus`
- JS files open with a `//` header explaining their role

**JSDoc/TSDoc:**
- Not used

**TODO Comments:**
- None exist in the codebase; do not leave any

## Function Design

**Size:**
- Short, single-purpose functions. The exception is the hand-written rule parser `_clause` in `fleetmind/agents/command.py`

**Parameters:**
- Keyword arguments with defaults configure behaviour; a `None` default means "decide from the environment" (`use_llm: bool | None`)
- Dependencies are injected through the constructor (bus, topics, RNG, layout dict), which keeps tests free of mocks

**Return Values:**
- Early returns guard edge cases
- String-dispatched actions (`Simulation.event(kind, **kw)`, `Runtime.act(msg)`) return a result dict
- Async only where I/O or the LangGraph run happens; world, bus and planning code is synchronous

## Module Design

**Exports:**
- Named imports only; no barrel files
- One agent per file in `fleetmind/agents/`; pure algorithms in `fleetmind/planning/` with no bus access
- The World and robots (`fleetmind/sim/`) and FleetMind (`fleetmind/agents/`) communicate only through the bus (`fleetmind/bus/`). Module docstrings state this rule; do not import across it
- Swappable backends sit behind one interface: buses, language "brains" (`muse` / `claude` / `rules`), solvers (`OR-Tools` / `greedy`)
- Configuration comes from environment variables read at construction time; there is no settings module
- The only module-level singleton is `runtime` in `fleetmind/server/app.py`

**Barrel Files:**
- Not used

---

*Convention analysis: 2026-11-28*
*Update when patterns change*
