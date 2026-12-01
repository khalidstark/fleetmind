# FleetMind: 3-minute hackathon video script

| # | Time | On screen | Voice |
|---|---|---|---|
| 1 | 0:00–0:15 | Title card: "You say what to load. The forklifts do it." Then the 3D warehouse, slow camera turn. | FleetMind is software that runs a warehouse's forklifts. You tell it in plain words what has to go on which truck. It decides which forklift moves which pallet, drives them without collisions, and when something goes wrong, it re-plans by itself. |
| 2 | 0:15–0:35 | Card: "Today: stop the fleet, re-plan by hand, restart." Then a truck card turning red. | Today a truck arrives late, an aisle gets blocked, a forklift breaks down, and a person has to stop the fleet, re-plan and start again. And real orders run to hundreds of pallets. |
| 3 | 0:35–0:50 | Card with two facts and their sources: "117,500 logistics robots sold in 2025, +21% (IFR World Robotics 2026)" and "VDA 5050: one language for robots of any maker". | This problem is growing. 117,500 transport and logistics robots were sold in 2025, up 21 percent. And robots have started talking: VDA 5050 lets one controller run robots from any maker. The language exists. What is missing is something that decides. |
| 4 | 0:50–1:08 | Type: `Move 300 pallets from shelf I to Truck 2, leaving at 18:00`. The five steps under the map light up; the Truck 2 card shows 0/300 and departs 18:00. | FleetMind is that something: a team of AI agents. The supervisor types one sentence. The Command agent turns it into an order and sets the truck's departure time,, and FleetMind warns if the order cannot make it. Then a loop runs: understand, plan, act, watch, re-plan. |
| 5 | 1:08–1:18 | Open **How it decided**. Highlight the line listing how many pallets and forklifts went to the solver. | Planning starts with a filter. Broken, offline or low-battery forklifts are taken out, and a loaded forklift keeps its pallet. |
| 6 | 1:18–1:44 | Zoom on "Plan solved with FleetMind LNS in … ms". Then a bar chart: greedy +5.6%, 60 at a time +5.9%, FleetMind +0.1%. | Then our own solver plans the whole order at once. It keeps moving pallets to where they cost least: the pallet with the most to lose picks its forklift first, and it works on a few forklifts at a time, so 300 pallets take a tenth of a second. On real warehouse orders that is within a tenth of a percent of the best plan found; planning 60 at a time was 6 percent worse. |
| 7 | 1:44–2:00 | Close-up in 3D: a forklift turns on the spot; two drive in a line with an empty square between them; one waits outside a narrow aisle while another works inside. | A path-finder, space-time A-star, routes every forklift through squares and time. They stop to turn, keep an empty square between them, and only one truck enters a narrow aisle at a time, because the real truck needs 2.7 metres to work. |
| 8 | 2:00–2:14 | Open **Robot messages**: live traffic scrolling. Point at "MQTT carries the orders" in the top bar. | FleetMind never sees the simulation. Every order and every status report travels as a VDA 5050 message through Mosquitto, an open-source MQTT broker. Swap the simulated forklifts for real ones and nothing above changes. |
| 9 | 2:14–2:36 | Point at the "150 m" and "70 m" lines and the source note. Then **Cause a surprise → Block an aisle**: a forklift stops, a new route appears. | And nothing here is a guess. The building is a real warehouse, 150 by 70 metres. Speed, battery and aisle width come from a real reach truck's data sheet, and the ten forklifts from an industry rule. Watch: an aisle is blocked and nobody tells FleetMind. A forklift's sensor reports it, and the fleet re-routes itself. |
| 10 | 2:36–3:00 | Type: `Truck 2 is late, prioritize Truck 3`. Empty forklifts turn round. End on the use-case card (**More → Where else it works**), then the title card again. | Or a truck runs late. One sentence, and empty forklifts turn round at once. The same loop fits hospitals, airports and ports. FleetMind does not replace the routing maths. It replaces the waiting. |

## What each part of the script refers to

| Said in the video | What it is in the project |
|---|---|
| Team of AI agents, the loop | Command, Planner, Monitor, Orchestrator and Reporter agents, run as a LangGraph state machine: understand → decide → plan → act → report. |
| Sets the truck's departure time | "Truck 2 leaves at 16:00", or "leaving at 16:00" inside an order, sets the departure; trucks are loaded in order of departure and the late warning uses the new time. |
| The filter | Done in the Planner before every solve: unusable forklifts are removed, loaded forklifts stay on their pallet, team sizes ("with 3 forklifts") and held trucks are respected, unreachable racks are left out. |
| Our own solver, the whole order at once | FleetMind LNS (large neighbourhood search) in `fleetmind/planning/assignment.py`, given up to 600 pallets per plan. Cost: pallet finish times weighted by truck priority, plus driving time, plus the time the whole job ends. Above 100 pallets it runs alone; below, it runs beside Google OR-Tools and the cheaper plan wins. |
| The pallet with the most to lose picks first | Regret repair: when pallets are put back, the one whose second-best forklift is much worse than its best goes first (Parimi and Williams, 2026). |
| Reworks a few forklifts at a time | Half of the solver's moves take pallets from two or three forklifts and share them out among those only, and no move reworks more than 12 pallets (Santini et al., 2023; Barnhart et al. with Amazon Robotics, 2024). |
| Within a tenth of a percent | 300-pallet orders built from the real site's picking waves, ten forklifts, sourced handling time: FleetMind +0.1%, 60 pallets at a time +5.9%, greedy +5.6%, against the best plan any method found. In the running simulation the 300 pallets were loaded in 3.0 hours. |
| Warns if the order cannot make that time | Pallets × round trip ÷ forklifts is compared with the departure time; the supervisor is asked to confirm an order that would be late. |
| One truck in a narrow aisle | Rack corridors are found on the map; each holds as many trucks as its width has 2.71 m working aisles (ETV 216 data sheet): one in a 3 m aisle, two in the 6 m centre aisle. |
| Nothing here is a guess | `data/sources.json` lists every published value with its reference and `fleetmind/physics.py` derives the simulation from them: one step is 1.49 s (10 m in 5.4 s), a pick or drop is about 17 s, the battery lasts 5 working hours and takes an 8-hour shift to charge, and a forklift counts as offline after 30 s of silence (VDA 5050). |
| Ten forklifts | 80 to 100 forklifts per million square feet (Yale); 150 m × 70 m is about 113,000 sq ft. Seven chargers follow from the share of time spent charging. |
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
- **Reach truck speed, battery, aisle width and size:** Jungheinrich ETV 210-216 data sheet (VDI 2198):
  10 m in 5.4 s laden, 48 V / 465 Ah, 3.6 kWh/h, working aisle 2,709 mm, length 2,418 mm.
  https://media.prod.shop.jungheinrichcloud.com/PCMSS/en/96d670d99c92f9c6217c02e401c288ab9931778f.pdf
- **Handling time:** G. Hoyur, "A Simulation Model for Distribution Warehouses", Bogazici University:
  34.5 s fixed time per pallet trip, from 60 measured trips.
- **Fleet size:** Yale white paper, "A practical approach to implementing automated lift trucks":
  every million square feet typically requires 80 to 100 forklifts.
- **Battery rules:** Toyota Material Handling (charge at 80% depth of discharge); OSHA eTool (one shift
  of work, charged on the next).
- **State message every 30 s:** VDA 5050 version 2.0, section 6.10.
- **Solver figures:** `docs/papers.md` and `docs/solver-benchmark.json`, produced by
  `tools/bench_solvers.py`.
