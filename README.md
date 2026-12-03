# FleetMind

An agentic AI that coordinates warehouse forklifts from plain-language commands and re-plans on
its own when things go wrong. Track 2: Agentic AI & Autonomous Intelligent Systems.

FleetMind does not replace route-planning maths (it calls Google OR-Tools for that). It replaces
the person who watches the fleet, decides and re-plans: **Understand → Plan → Act → Watch → Re-plan**.

![FleetMind control room](docs/screenshot.png)

The screenshot is the **Footwear DC** warehouse: its rack rows, aisles and pick rates come from a
published survey of a real footwear manufacturer's site (see [A real site](#a-real-site)).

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

### Online, on Cloudflare

The whole control room (server, simulation and Mosquitto broker) runs as one container from the
`Dockerfile`, behind a small Worker (`cloudflare/worker.ts`, configured in `wrangler.jsonc`).
Everyone who opens the link sees and commands the same warehouse. The container sleeps after
15 minutes without visitors and wakes on the next one; that first load can take up to a minute.

- Cloudflare Containers need the Workers Paid plan.
- Pushing to `main` deploys through Workers Builds (`npx wrangler deploy`); from a laptop with
  Docker running, `npx wrangler deploy` does the same.
- Set `MODEL_API_KEY` (and optionally `ANTHROPIC_API_KEY`) as secrets on the Worker in the
  dashboard. Without them the rule parser understands the supervisor.
- To try the container locally: `docker build -t fleetmind . && docker run -p 8080:8080 fleetmind`.

### Online, on Google Cloud Run (live now, inside the free tier)

The same container runs at https://fleetmind-298839156711.us-central1.run.app (project
`fleetmind-control-room`, region `us-central1`). It is held inside the free tier: at most one
instance, scaled to zero when nobody is watching, CPU billed only during requests, only the newest
image kept in Artifact Registry, uploaded sources deleted after a day, and a $1 monthly budget alert.
A viewer streams about 0.035 GB an hour (WebSocket compression on), so the free 1 GB a month covers
about 29 viewer-hours. To redeploy:

```bash
gcloud run deploy fleetmind --source . --region us-central1 --project fleetmind-control-room \
  --allow-unauthenticated --port 8080 --cpu 1 --memory 512Mi --min-instances 0 --max-instances 1 \
  --concurrency 50 --timeout 3600 --cpu-throttling --session-affinity --set-env-vars FLEETMIND_LAYOUT=footwear
```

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
| Planner | `agents/planner.py` | Two solvers (OR-Tools and FleetMind's own) decide who carries what in which order, and the cheaper plan is used; space-time A* gives each forklift a path that avoids the others, including head-on meetings in narrow aisles, and keeps one empty square between forklifts that follow each other. |
| Monitor | `agents/monitor.py` | Reads every report. Raises: obstacle, traffic jam, breakdown, silent robot, low battery, truck at risk. |
| Orchestrator | `agents/orchestrator.py` | A LangGraph graph: `understand → decide → plan → act → report`. Commands enter at `understand`, Monitor incidents at `decide`. |
| Reporter | `agents/reporter.py` | Explains each decision in plain words with times. |

### The solver, and what sits above it

Deciding who carries what is a routing problem with one cost: each pallet's finish time multiplied
by its truck's priority, plus how long every forklift works, plus when the last one finishes.
14 pallets over 3 forklifts already allow about 10^13 plans, so nobody tries them all.

Two solvers answer it, each with part of a fixed time limit (90 ms in the control room):

- **OR-Tools routing** builds a plan by cheapest insertion and improves it with guided local search.
- **FleetMind LNS** (`_solve_lns` in `planning/assignment.py`) is written for exactly this cost. It
  inserts the most urgent pallets first, then keeps pulling a few pallets out and putting them back,
  always placing next the pallet that would lose most if it missed its best forklift (regret
  repair). The cost of any insertion is found in constant time, so it tries thousands of changes
  inside the limit.

The layer above them is a **portfolio**: both plans are scored by the same `plan_cost` and the
cheaper one is used. **How it decided** shows both costs for every plan. Paths are then found per
forklift with space-time A*, which takes a few milliseconds. `FLEETMIND_SOLVER` picks one solver
or the portfolio.

`tools/bench_solvers.py` compares the solvers on orders built from real picking waves of the
footwear site (the racks one wave visited, one truck per wave, six forklifts; measured before the site went to ten). The figures are the
mean extra cost over the best plan any solver found for the same case, at the 90 ms limit:

| Pallets in the order | Greedy | OR-Tools | FleetMind LNS | Portfolio |
|---|---|---|---|---|
| 14 | +7.3% | +0.01% | +0.00% | +0.00% |
| 28 | +7.8% | +0.02% | +0.01% | +0.00% |
| 52 | +4.7% | +24% | +0.00% | +0.02% |
| 60 | +6.2% | +62% | +0.00% | +0.03% |

OR-Tools alone is fine up to about 28 pallets and runs out of time above that; given 250 ms it
catches up (+0.02% at 60 pallets). The same script with `--exact` runs two exact solvers for 15 s
each on small orders: CP-SAT proved the optimum on 7 of 15 cases (6 to 10 pallets) and always
found the best plan; SCIP, solving the same model as a mixed-integer program, proved it on 4
cases and was up to 4% worse from 8 pallets on. At 90 ms FleetMind LNS matched CP-SAT's best plan
in all 15 cases and OR-Tools in 14, missing one by 0.3%. Exact solvers are therefore a yardstick
here, not something to run live. Full numbers are in
[`docs/solver-benchmark.json`](docs/solver-benchmark.json). The papers these methods come from,
and what each was used for, are listed in [`docs/papers.md`](docs/papers.md).

**Large orders.** An order of 400 pallets is about 494,000 constraints as an exact model, far
beyond what an exact solver can finish. FleetMind plans the whole order at once (up to 600
pallets) with its own solver in the same 90 ms: on 300-pallet orders that is within 0.1% of the
best plan found, where planning 60 pallets at a time was 5.4% worse and greedy 10.3% worse. Above
100 pallets OR-Tools is not asked, because it cannot finish in the limit. The measurements are in
[`docs/papers.md`](docs/papers.md).

Both views show the building's length and width as dimension lines: 150 m × 70 m for the real site; the drawn sites are measured at the real site's square (3.0 m × 2.5 m) and marked "about".

Every "orders sent" line in **How it decided** carries a stopwatch for that decision:
understanding, assignment and routes in milliseconds.

### Where every number comes from

No physical number is typed into the code. `data/sources.json` lists each measured or published
value with its reference, and `fleetmind/physics.py` derives the rest by formula for each site:

| What the simulation uses | Derived from | Source |
|---|---|---|
| One step = 1.49 s (a forklift drives one square) | 10 m in 5.4 s laden, so 1.85 m/s | Jungheinrich ETV 216 data sheet (VDI 2198), row 5.9 |
| Pick or drop = 12 steps (about 17 s) | 34.5 s fixed time per pallet trip, split over pick and drop; spread 7.3 s | Hoyur, *A Simulation Model for Distribution Warehouses* (regression on 60 measured trips) |
| Battery: 16% per working hour, 5 h per charge | 3.6 kWh/h against a 48 V / 465 Ah battery, used down to 20% | ETV 216 data sheet rows 6.4 and 6.6; Toyota (charge at 80% depth of discharge) |
| A charge takes one 8-hour shift | "operate for one shift and then be charged on the next" | OSHA eTool; IFOY test (8-hour shift) |
| Sent to charge at about 21% | the 20% floor plus the energy to finish a pallet and cross the site | computed per site |
| Offline after 21 silent steps | state "at the latest every 30 s" | VDA 5050 v2.0, section 6.10 |
| 10 forklifts, 7 chargers on the real site | 80 to 100 forklifts per million sq ft; chargers from the share of time spent charging | Yale white paper; energy balance |
| One truck per narrow rack aisle, two in the 6 m centre aisle | aisle width over the 2.71 m working aisle a reach truck needs | ETV 216 data sheet row 4.34.1; aisles are found on the map |
| Truck priority weights | Smith's rule: weight ratio above the longest-to-shortest job ratio | computed per plan |
| "Ready by" time and the "this order will be late" question | a closed queueing network: forklifts circulate between driving, the truck door (its drop squares) and the rack corridors (their lanes); mean value analysis gives the pallets per step | Reiser and Lavenberg 1980; Seidmann 1987 for several servers. On 13 orders the real finish was 0.87 to 1.16 times the forecast (`tools/check_forecast.py`); the old free-aisle guess was off by 1.5 to 2.8 times |

Solver settings are not physics; they were chosen by experiment and are listed with the experiment
that chose each in `data/solver_tuning.json`. Still by hand: the three drawn demo sites (their
forklifts and trucks), truck departure times in the scenarios, and the screen playback speed.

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

### A real site

`layouts/footwear.json` is not drawn by us. `tools/build_real_layout.py` builds it from the
[Order Picking Dataset from a Warehouse of a Footwear Manufacturing Company](https://data.mendeley.com/datasets/pf2w725pw3/1)
(Mendeley Data, doi:10.17632/pf2w725pw3.1, CC BY 4.0), which was exported from that company's
warehouse management system.

| From the dataset | Added by us |
|---|---|
| The position of all 2,292 storage positions, so every rack row and all 16 aisles | Four truck doors, ten chargers and ten forklifts, placed in the floor area the real drawing leaves open. Ten is the industry rule of thumb for this floor area: 80 to 100 forklifts per million square feet (Yale, *A practical approach to implementing automated lift trucks*); 150 m × 70 m is about 113,000 sq ft, so 9 to 11 |
| The shape of the building: two rack blocks, three cross aisles, about 150 m by 70 m | The grid: one square is about 3.0 m by 2.5 m, and one tick is 2 s, so a forklift drives at about 5 km/h |
| How often each rack was picked from in 2023 (215,192 pick lines), shown as the coloured bar on each rack | Pallets and trucks: the real site picks shoe boxes by hand, so its picks stand in for pallet moves |

Urgent orders and the soak test draw their racks in proportion to the real pick counts, and the
solver benchmark uses the real picking waves. The dataset gives its coordinates as metres; the
spacing only makes sense as decimetres, so that is how they are read. The files used are in
`data/footwear/`; the 9.7 MB raw pick file is downloaded on demand by `--profile`.

### Realism

Battery drains and forklifts go to charge; loading takes a variable time and wheels occasionally
slip, so plans drift and get corrected; a forklift can go silent; narrow aisles force traffic
management; one clock tick is 10 seconds of warehouse time.

## Tests

```bash
.venv/bin/python -m pytest
```

56 tests: the robot loop, routing, both assignment solvers and the portfolio, the rule parser, and full scenarios
(re-prioritise, blocked aisle, breakdown, silent robot, low battery, urgent order, fleet stop,
truck hold, map edit, all four layouts)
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
| `FLEETMIND_SOLVER` | `portfolio` | `ortools` or `fleetmind` to use one solver alone |
| `FLEETMIND_LAYOUT` | `crossdock` | Warehouse loaded at start |
| `PORT` | first free from 8790 | Web server port |

## Known limits

- The Muse path is tested live. The Claude path was written against the current SDK but has not
  been run with a real key. If any model call fails, the rule parser answers and the activity
  feed says so.
- The Reporter uses templates, not an LLM.
- The viewer is a web page rather than Pygame. The 3D racks, trucks and forklifts are built in
  code from boxes and cylinders, not imported assets. In 3D, map editing is one click per square
  (dragging turns the camera).
- On the real site only the building is real. Forklifts, doors and pallet moves are simulated,
  and the guided demo still runs on the two hand-drawn warehouses.
- The solver benchmark measures plan cost on one site's orders. It does not measure delivered
  pallets per hour in the running simulation.
