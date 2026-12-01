# FleetMind: 3-minute hackathon video script

| # | Time | On screen | Voice |
|---|---|---|---|
| 1 | 0:00–0:15 | Title card: "You say what to load. The forklifts do it." Then the 3D warehouse, slow camera turn. | FleetMind is software that runs a warehouse's forklifts. You tell it in plain words what has to go on which truck. It decides which forklift moves which pallet, drives them without collisions, and when something goes wrong, it re-plans by itself. |
| 2 | 0:15–0:35 | Card: "Today: stop the fleet, re-plan by hand, restart." Then a truck card turning red. | Today a warehouse plans its day in the morning. Then a truck arrives late, an aisle gets blocked, a forklift breaks down, and a person has to stop the fleet, re-plan and start again. And real orders run to hundreds of pallets. |
| 3 | 0:35–0:52 | Card with two facts and their sources: "117,500 logistics robots sold in 2025, +21% (IFR World Robotics 2026)" and "VDA 5050: one language for robots of any maker". | This problem is growing. 117,500 transport and logistics robots were sold in 2025, up 21 percent. And robots have started talking: VDA 5050 lets one controller run robots from any maker. The language exists. What is missing is something that decides. |
| 4 | 0:52–1:10 | Type: `Move 300 pallets from shelf I to Truck 2, leaving at 16:00`, answer `yes`. The five steps under the map light up; the Truck 2 card shows 0/300 and departs 16:00. | FleetMind is that something: a team of AI agents. The supervisor types one sentence. The Command agent turns it into an order and sets the truck's departure time. Then a loop runs: understand, plan, act, watch, re-plan. |
| 5 | 1:10–1:22 | Open **How it decided**. Highlight the line listing how many pallets and forklifts went to the solver. | Planning starts with a filter. Broken, offline or low-battery forklifts are taken out, a loaded forklift keeps its pallet, and racks nobody can reach are set aside. |
| 6 | 1:22–1:50 | Zoom on "Plan solved with FleetMind LNS in … ms". Then a bar chart: greedy +10.3%, 60 at a time +5.4%, FleetMind +0.1%. | Then our own solver plans the whole order at once. It keeps moving pallets to where they cost least: the pallet with the most to lose picks its forklift first, and it works on a few forklifts at a time, so even 300 pallets take a tenth of a second. On real warehouse orders that is within a tenth of a percent of the best plan found; planning 60 at a time was 5 percent worse. |
| 7 | 1:50–2:05 | Close-up in 3D of a forklift stopping at an aisle end, turning on the spot, then two forklifts driving in a line with an empty square between them. | A path-finder, space-time A-star, routes every forklift through squares and time. They stop to turn, never meet head-on, and keep an empty square between them, a rule from an IJCAI 2026 paper, so if the truck ahead breaks down, the one behind never hits it. |
| 8 | 2:05–2:20 | Open **Robot messages**: live traffic scrolling. Point at "MQTT carries the orders" in the top bar. | FleetMind never sees the simulation. Every order and every status report travels as a VDA 5050 message through Mosquitto, an open-source MQTT broker. Swap the simulated forklifts for real ones and nothing above changes. |
| 9 | 2:20–2:40 | Point at the source note on the map. Then **Cause a surprise → Block an aisle**: a forklift stops, a new route appears. | And the simulation is a real building: 2,292 storage positions surveyed in a footwear warehouse, with forklifts the size of a real reach truck. Watch: an aisle is blocked and nobody tells FleetMind. A forklift's sensor reports it, and the fleet re-routes itself. |
| 10 | 2:40–3:00 | Type: `Truck 2 is late, prioritize Truck 3`. Empty forklifts turn round. End on the use-case card (**More → Where else it works**), then the title card again. | Or a truck runs late. One sentence, and empty forklifts turn round at once. The same loop fits hospitals, airports and ports. FleetMind does not replace the routing maths. It replaces the waiting. |

## What each part of the script refers to

| Said in the video | What it is in the project |
|---|---|
| Team of AI agents, the loop | Command, Planner, Monitor, Orchestrator and Reporter agents, run as a LangGraph state machine: understand → decide → plan → act → report. |
| Sets the truck's departure time | "Truck 2 leaves at 16:00", or "leaving at 16:00" inside an order, sets the departure; trucks are loaded in order of departure and the late warning uses the new time. |
| The filter | Done in the Planner before every solve: unusable forklifts are removed, loaded forklifts stay on their pallet, team sizes ("with 3 forklifts") and held trucks are respected, unreachable racks are left out. |
| Our own solver, the whole order at once | FleetMind LNS (large neighbourhood search) in `fleetmind/planning/assignment.py`, given up to 600 pallets per plan. Cost: pallet finish times weighted by truck priority, plus driving time, plus the time the whole job ends. Above 100 pallets it runs alone; below, it runs beside Google OR-Tools and the cheaper plan wins. |
| The pallet with the most to lose picks first | Regret repair: when pallets are put back, the one whose second-best forklift is much worse than its best goes first (Parimi and Williams, 2026). |
| Reworks a few forklifts at a time | Half of the solver's moves take pallets from two or three forklifts and share them out among those only, and no move reworks more than 12 pallets (Santini et al., 2023; Barnhart et al. with Amazon Robotics, 2024). |
| Within a tenth of a percent | 300-pallet orders built from the real site's picking waves, six forklifts: FleetMind +0.1%, 60 pallets at a time +5.4%, greedy +10.3%, against the best plan any method found. |
| Space-time A-star, an empty square between them | `fleetmind/planning/spacetime.py`: searches over square, facing direction and time against the other forklifts' reserved routes. A quarter turn costs one step. The follower rule (no entering a square another truck has not left) is from Nagai and Okumura, IJCAI 2026, and is applied in the path-finder and the simulation. |
| Mosquitto, VDA 5050 | Mosquitto is the MQTT broker `run.sh` starts on port 1883. Messages follow the VDA 5050 layout (order, state, instant actions, connection). |
| Real building | `layouts/footwear.json`, built from the Mendeley order picking dataset. |

## Sources for the claims

- **117,500 logistics robots, +21%, 47% share:** IFR press release for World Robotics 2026 Service
  Robots, 30 September 2026. https://ifr.org/ifr-press-releases/news/global-sales-of-professional-service-robots-surge-24-percent
- **Why VDA 5050 exists:** IFR, "VDA 5050 explained": automated vehicles "only work with their
  manufacturer's own specific fleet management software"; the standard was written by the German
  car industry association (VDA) and the machinery association (VDMA). https://ifr.org/post/vda-5050-explained
- **Follower rule:** Nagai and Okumura, "From Gridworlds to Warehouses: Adapting Lightweight One-shot
  Multi-Agent Pathfinding for AGVs", IJCAI 2026. https://arxiv.org/abs/2605.15799
- **Regret repair:** Parimi and Williams, "Large Neighborhood Search for Multi-Agent Task Assignment
  and Path Finding with Precedence Constraints", 2026. https://arxiv.org/abs/2603.28968
- **Reworking a few vehicles at a time:** Santini, Schneider, Vidal and Vigo, "Decomposition
  Strategies for Vehicle Routing Heuristics", INFORMS Journal on Computing, 2023; Barnhart,
  Jacquillat and Schmid, "Robotic Warehousing Operations: A Learn-then-Optimize Approach to
  Large-Scale Neighborhood Search", 2024. https://arxiv.org/abs/2408.16890
- **Warehouse layout and orders:** Order Picking Dataset from a Warehouse of a Footwear
  Manufacturing Company, Mendeley Data, CC BY 4.0. https://data.mendeley.com/datasets/pf2w725pw3/1
- **Reach truck size:** Jungheinrich ETV 216 data sheet, overall length 2,418 mm; the forklift on
  the real site is drawn about 2.4 m long.
- **Solver figures:** `docs/papers.md` and `docs/solver-benchmark.json`, produced by
  `tools/bench_solvers.py`.
