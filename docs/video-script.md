# FleetMind: 3-minute hackathon video script

About 400 spoken words, which is just under 3 minutes at a calm pace. Each row is one shot: what
is on screen, and what the voice says. Everything on screen is the running app (`./run.sh`),
except the title cards.

Before recording: choose **Footwear DC (real site)** in the top bar, press **Restart this
warehouse** in **More**, and keep the speed at 2×.

| # | Time | On screen | Voice |
|---|---|---|---|
| 1 | 0:00–0:18 | Title card: "The plan was fine. Then the day happened." Then the 3D warehouse, slow camera turn. | A warehouse plans its day in the morning. Then a truck arrives late, an aisle gets blocked, a forklift breaks down. Each time, a person stops the fleet, re-plans in specialist software, and starts it again. The robots wait. |
| 2 | 0:18–0:40 | Card with two facts and their sources: "117,500 logistics robots sold in 2025, +21% (IFR World Robotics 2026)" and "VDA 5050: one language for robots of any maker". | This is a growing problem. The International Federation of Robotics counted 117,500 transport and logistics robots sold in 2025, up 21 percent, the largest group of professional service robots. And robots have started talking: car makers and robot builders wrote VDA 5050, a common language, so one controller can run robots from any maker. The language exists. What is missing is something that decides. |
| 3 | 0:40–1:00 | Type: `Move 8 pallets from shelf I to Truck 2 with 3 forklifts`. The five steps under the map light up in turn; forklifts leave the parking area. | FleetMind is that something: a team of AI agents. The supervisor types a sentence. A Command agent turns it into a structured order, and asks if anything is unclear. Then a loop runs: understand, plan, act, watch, re-plan. |
| 4 | 1:00–1:15 | Open **How it decided**. Highlight the line listing how many pallets and forklifts went to the solver. | Planning starts with a filter. Forklifts that are broken, offline or low on battery are taken out. A forklift already carrying a pallet keeps it. Racks nobody can reach are set aside. Only real choices reach the solver. |
| 5 | 1:15–1:45 | Zoom on "Plan solved with … Two solvers ran on the same cost …". Then the benchmark table from the README, 60-pallet row highlighted. | The solver is ours. It builds a quick plan, then again and again pulls out a third of the pallets and puts each back where it costs least: urgent trucks first, least driving. That is large neighbourhood search. It runs beside Google's OR-Tools, and the cheaper plan wins, in a tenth of a second. On real orders from this warehouse, at 60 pallets OR-Tools runs out of time; ours stays within a tenth of a percent of the best plan found. |
| 6 | 1:45–2:00 | Close-up in 3D of a forklift stopping at an aisle end, turning on the spot and driving on; coloured routes visible. | Then a path-finder called space-time A-star routes every forklift through squares and time, so they stop to turn, never meet head-on, and stay a full square apart. |
| 7 | 2:00–2:20 | Open **Robot messages**: live traffic scrolling. Click one order to show its contents. | FleetMind never sees the simulation. Every order and every status report travels as a VDA 5050 message through Mosquitto, an open-source MQTT broker. Swap the simulated forklifts for real ones and nothing above changes. |
| 8 | 2:20–2:40 | Point at the source note on the map. Then **Cause a surprise → Block an aisle**: a forklift stops, a new route appears. | And the simulation is a real building: 2,292 storage positions surveyed in a footwear warehouse, with forklifts the size of a real reach truck. Watch: an aisle is blocked and nobody tells FleetMind. A forklift's sensor reports it, and the fleet re-routes itself. |
| 9 | 2:40–3:00 | Type: `Truck 2 is late, prioritize Truck 3`. Empty forklifts turn round. End on the use-case card (**More → Where else it works**). | Or a truck runs late. One sentence, "prioritize Truck 3", and empty forklifts turn round at once. The same loop fits factories, hospitals and airports. FleetMind does not replace the routing maths. It replaces the waiting. |

## What each part of the script refers to

| Said in the video | What it is in the project |
|---|---|
| Team of AI agents, the loop | Command, Planner, Monitor, Orchestrator and Reporter agents, run as a LangGraph state machine: understand → decide → plan → act → report. |
| The filter | Done in the Planner before every solve: unusable forklifts are removed, loaded forklifts stay on their pallet, team sizes ("with 3 forklifts") and held trucks are respected, unreachable racks are left out. |
| Our solver | FleetMind LNS (large neighbourhood search) in `fleetmind/planning/assignment.py`. Cost: pallet finish times weighted by truck priority, plus driving time, plus the time the whole job ends. |
| The cheaper plan wins | The portfolio: FleetMind LNS and Google OR-Tools both run inside 90 ms, both plans are scored by the same cost. |
| Space-time A-star | `fleetmind/planning/spacetime.py`: searches over square, facing direction and time against the other forklifts' reserved routes. A quarter turn costs one step. |
| Mosquitto, VDA 5050 | Mosquitto is the MQTT broker `run.sh` starts on port 1883. Messages follow the VDA 5050 layout (order, state, instant actions, connection). |
| Real building | `layouts/footwear.json`, built from the Mendeley order picking dataset. |

## Sources for the claims

- **117,500 logistics robots, +21%, 47% share:** IFR press release for World Robotics 2026 Service
  Robots, 30 September 2026. https://ifr.org/ifr-press-releases/news/global-sales-of-professional-service-robots-surge-24-percent
- **Why VDA 5050 exists:** IFR, "VDA 5050 explained": automated vehicles "only work with their
  manufacturer's own specific fleet management software"; the standard was written by the German
  car industry association (VDA) and the machinery association (VDMA). https://ifr.org/post/vda-5050-explained
- **Warehouse layout and orders:** Order Picking Dataset from a Warehouse of a Footwear
  Manufacturing Company, Mendeley Data, CC BY 4.0. https://data.mendeley.com/datasets/pf2w725pw3/1
- **Reach truck size:** Jungheinrich ETV 216 data sheet, overall length 2,418 mm; the forklift on
  the real site is drawn about 2.4 m long.
- **Benchmark figures:** `docs/solver-benchmark.json`, produced by `tools/bench_solvers.py`.

Optional extra line for shot 2, not verified at the source: Gartner has predicted that companies
running warehouse robots will need a platform to coordinate mixed fleets. The Gartner page
refused the connection, so check it before using it.

## Notes for whoever records it

- **What is real and what is not.** The building layout and the pick rates are real data. The
  forklifts, truck doors and pallet moves are simulated; the real site picks shoe boxes by hand.
  Do not say the forklifts or orders are real.
- **The benchmark (shot 5).** The claim is about plan cost at the 90 ms limit, on orders built
  from the real picking waves. It is not a claim about pallets delivered per hour. It was measured
  before turns were given a time cost.
- **Forklift timing.** The size matches a real reach truck, but driving speed (about 5 km/h) and
  pallet handling time (8 s) are not yet calibrated to real trucks. Do not claim real timing.
- **Language model.** With `MODEL_API_KEY` set, a sentence takes 2 to 4 seconds to be understood.
  Either cut that wait in the edit or let the voice cover it. Without a key the built-in rule
  parser answers at once and the top bar says so.
- **The surprise (shot 8).** The obstacle is placed on a route a forklift is about to use, so the
  re-route happens within a few seconds at 2× speed.
- **Dataset credit.** Keep the note in the corner of the map visible at least once, or add the
  dataset line above to the end card.
