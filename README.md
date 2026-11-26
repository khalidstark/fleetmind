# FleetMind

An agentic AI that coordinates warehouse forklifts from plain-language commands and re-plans on
its own when things go wrong. Track 2: Agentic AI & Autonomous Intelligent Systems.

FleetMind does not replace route-planning maths (it calls Google OR-Tools for that). It replaces
the person who watches the fleet, decides and re-plans: **Understand → Plan → Act → Watch → Re-plan**.

![FleetMind control room](docs/screenshot.png)

The warehouse is shown in 3D (drag to turn, scroll to zoom) with a 2D top-down view one click away.
[`docs/fleetmind-3d-demo.mp4`](docs/fleetmind-3d-demo.mp4) is a recording of the guided demo in the
3D view, as a backup if the live demo cannot run. [`docs/fleetmind-explained.mp4`](docs/fleetmind-explained.mp4) is a 2-minute explainer that pauses the
warehouse between steps and shows, with times measured in that run, when the language model,
OR-Tools and the path-finder each finish and when the orders go out
(`tools/record_explainer.mjs` re-records it; it needs `puppeteer-core`). The two older recordings in `docs/` show the
earlier 2D screen.

## Run it

```bash
./run.sh
```

The script creates the Python environment on first run, starts a Mosquitto MQTT broker if one is
installed (`brew install mosquitto`), and prints the address of the control room, normally
http://localhost:8790. Open it in a browser.

Language understanding uses **Muse Spark** (`muse-spark-1.3`, Meta Model API) when
`MODEL_API_KEY` is set in `.env`, or Claude when `ANTHROPIC_API_KEY` is set (copy `.env.example`
to `.env`). A sentence takes about 2 to 4 seconds through Muse. With no key, or if a call fails
or takes longer than 12 seconds, a built-in rule parser answers instead and everything else works
the same. The top bar shows which one is active, and the activity feed shows which one handled
each sentence.

## The 3-minute demo

Press **Play guided demo** and it runs by itself, or do it by hand:

1. Type `Move 8 pallets from shelf A to Truck 2 with 2 forklifts`, then
   `Load 5 pallets from shelf H onto Truck 3`. Forklifts start loading.
2. Type `Truck 2 is late, prioritize Truck 3`. Empty forklifts turn round at once; loaded ones
   finish their drop first. FleetMind explains who does what and gives new times.
3. Open **Cause a surprise** and choose **Block an aisle**. FleetMind is not told. The obstacle pulses until a forklift's sensor
   finds it; then the Monitor reports it, the Planner re-routes, and nobody typed anything.
4. The same menu has **Break a forklift**, **Cut a connection**, **Drain a battery** and
   **New urgent order**. Clicking a forklift (on the map or in the row at the bottom) selects it.
5. Ask `When will Truck 3 be ready?`
6. Pick another warehouse in the top bar. Same agents, different map file.
7. **Edit map** lets a click add a shelf, remove one, or drop an obstacle.
8. **More → Where else it works** shows the use-case card; the guided demo ends on it.

The side panel has three tabs: **Chat**, **How it decided** (every agent step, with the numbers)
and **Robot messages** (the live MQTT traffic).

In Chrome, **Speak** lets the supervisor talk instead of typing. **More → Download the decision
log** saves every agent decision, the conversation and the recent robot messages as JSON for audit.

Other things you can say: `status`, `hold Truck 1`, `cancel Truck 2`, `Aisle 3 is blocked`,
`Aisle 3 is clear`, `send Forklift B to charge`, `stop all`, `resume all`. An incomplete order
("move 3 pallets to truck 1") gets a question back instead of a guess, and cancelling or a very
large order asks for confirmation first.

## How it is built

Four parts that only meet on the message bus, as in a real site:

| Part | Code | Real-world equivalent |
|---|---|---|
| World | `fleetmind/sim/world.py` | The building: true map, true obstacles, true positions |
| Robot programs | `fleetmind/sim/robot.py` | Each forklift's on-board computer and sensor |
| FleetMind | `fleetmind/agents/`, `fleetmind/planning/` | The fleet management system |
| Viewer | `web/` | The control-room screen (Three.js 3D view and a 2D canvas view); it only draws |

FleetMind never reads the World. It learns positions from robot state messages and obstacles from
"blocked" reports, so a real robot speaking the same messages could replace a simulated one.

### The agents

| Agent | File | Job |
|---|---|---|
| Command | `agents/command.py` | Sentence → structured intent (Muse Spark or Claude, rule parser as fallback). Asks when unsure. |
| Planner | `agents/planner.py` | OR-Tools decides who carries what in which order; space-time A* gives each forklift a path that avoids the others, including head-on meetings in narrow aisles. |
| Monitor | `agents/monitor.py` | Reads every report. Raises: obstacle, traffic jam, breakdown, silent robot, low battery, truck at risk. |
| Orchestrator | `agents/orchestrator.py` | A LangGraph graph: `understand → decide → plan → act → report`. Commands enter at `understand`, Monitor incidents at `decide`. |
| Reporter | `agents/reporter.py` | Explains each decision in plain words with times. |

### How fast is planning?

OR-Tools does not try every possible plan: 14 pallets over 3 forklifts already allow about
10^13 of them. It builds a reasonable plan at once (cheapest insertion), then keeps improving it
by swapping and moving pallets between forklifts until a fixed time limit, 90 ms in the control
room, and returns the best plan found so far. So the answer is good rather than proven optimal,
and it always arrives in about a tenth of a second. Every "orders sent" line in **How it decided**
carries a stopwatch for that decision: understanding, assignment and routes in milliseconds. The Plan step under the map shows the time of
the last plan, and **How it decided** shows the number of possible plans next to it. Paths are
then found per forklift with space-time A*, which takes a few milliseconds.

### Messages (shaped after VDA 5050)

| Topic | Direction | Content |
|---|---|---|
| `fleet/<robot>/order` | FleetMind → robot | Waypoints plus actions (pick, drop, charge) |
| `fleet/<robot>/instantActions` | FleetMind → robot | cancelOrder, pause, resume |
| `fleet/<robot>/state` | robot → FleetMind | Position, battery, status, load, obstacle, events |
| `fleet/<robot>/connection` | robot → FleetMind | ONLINE; silence is detected by heartbeat |
| `fleet/site/map`, `fleet/site/report` | editor / staff → FleetMind | Permanent map change; obstacle cleared |

Watch them live in the **Robot messages** tab, or from a terminal: `mosquitto_sub -t 'fleet/#'`.
If no broker is reachable, an in-process bus with the same topics and payloads takes over.

### The map is data

`layouts/*.json` holds an ASCII grid (`#` wall, `.` aisle, `A`–`Z` shelf, `1`–`9` truck door,
`c` charger) plus trucks, forklifts and named aisles. Add a file and it appears in the
warehouse list. `tools/make_layouts.py` regenerates the three samples.

### Realism

Battery drains and forklifts go to charge; loading takes a variable time and wheels occasionally
slip, so plans drift and get corrected; a forklift can go silent; narrow aisles force traffic
management; one clock tick is 10 seconds of warehouse time.

## Tests

```bash
.venv/bin/python -m pytest
```

51 tests: the robot loop, routing, OR-Tools assignment, the rule parser, and full scenarios
(re-prioritise, blocked aisle, breakdown, silent robot, low battery, urgent order, fleet stop,
truck hold, map edit, all three layouts)
that assert every pallet is delivered and no two forklifts ever share a square. Two tests run
over a real MQTT broker and are skipped when none is running.

`PYTHONPATH=. .venv/bin/python tools/soak.py 8` throws random orders and random surprises at every
layout and reports any run that does not finish.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `MODEL_API_KEY` | unset | Enables Muse Spark for the Command Agent (used first) |
| `ANTHROPIC_API_KEY` | unset | Enables Claude for the Command Agent |
| `FLEETMIND_PROVIDER` | `auto` | `muse` or `claude` to force one |
| `FLEETMIND_MODEL` | `muse-spark-1.3` / `claude-opus-5-5` | Model id for the active provider |
| `FLEETMIND_REASONING` | `minimal` | Muse reasoning effort; higher is slower |
| `FLEETMIND_LLM` | `auto` | `off` forces the rule parser |
| `FLEETMIND_BUS` | `auto` | `memory` forces the in-process bus |
| `FLEETMIND_LAYOUT` | `crossdock` | Warehouse loaded at start |
| `PORT` | first free from 8790 | Web server port |

## Known limits

- The Muse path is tested live. The Claude path was written against the current SDK but has not
  been run with a real key. If any model call fails, the rule parser answers and the activity
  feed says so.
- The Reporter uses templates, not an LLM.
- The viewer is a web page rather than Pygame. The 3D models are simple boxes built in code, not
  imported assets. In 3D, map editing is one click per square (dragging turns the camera).
