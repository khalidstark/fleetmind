# Research papers behind FleetMind

Which paper was used for what. The PDFs are in `~/Downloads/fleetmind-papers/`, numbered as below.
FleetMind's problem is known in research as **multi-agent pickup and delivery** (MAPD), a branch of
**multi-agent path finding** (MAPF).

## Used in the code

| # | Paper | What we took from it | Where it is in FleetMind |
|---|---|---|---|
| 07 | Nagai, Okumura. *From Gridworlds to Warehouses: Adapting Lightweight One-shot Multi-Agent Pathfinding for AGVs.* IJCAI 2026. [arXiv 2605.15799](https://arxiv.org/abs/2605.15799) | The **follower rule**: a robot may not enter a square another robot stood on at the start of the step, in case that robot breaks down and never leaves. | `Reservations.too_close` in `fleetmind/planning/spacetime.py` (path-finder) and the follower block in `World.step` in `fleetmind/sim/world.py` (simulation). Forklifts in a line now keep one empty square between them. Cost measured on the demo orders: about 1% more time (250 instead of 247 steps on the real site). |
| 05 | Parimi, Williams. *Large Neighborhood Search for Multi-Agent Task Assignment and Path Finding with Precedence Constraints.* arXiv 2026. [arXiv 2603.28968](https://arxiv.org/abs/2603.28968) | **Regret repair**: when pallets are put back into the plan, place next the one that would lose most if it missed its best forklift (second-best cost minus best cost). | `insert_all(..., by_regret=True)` in `_solve_lns`, `fleetmind/planning/assignment.py`. On real picking waves the plans came out up to 0.1% cheaper at 60 pallets and no worse on small orders. |

The same paper by Nagai and Okumura also describes two rules FleetMind already had before we read
it, which confirms they are the right ones: robots only drive straight or turn on the spot, and a
quarter turn costs a full step.

## Used for large orders (300 pallets and more)

Orders of several hundred pallets are the normal case, so FleetMind now plans the whole order at
once instead of 60 pallets at a time.

| # | Paper | What we took from it | Where it is in FleetMind |
|---|---|---|---|
| 16 | Santini, Schneider, Vidal, Vigo. *Decomposition Strategies for Vehicle Routing Heuristics.* INFORMS Journal on Computing, 2023. | **Route-based decomposition**: improve a large plan by reworking a few vehicles' routes at a time. The paper finds this kind of sub-problem works better than grouping customers. | `LNS_FOCUS` in `fleetmind/planning/assignment.py`: half of the solver's moves take pallets from two or three forklifts' lists and put them back among those forklifts only. |
| 15 | Barnhart, Jacquillat, Schmid. *Robotic Warehousing Operations: A Learn-then-Optimize Approach to Large-Scale Neighborhood Search.* INFORMS Journal on Optimization, 2024, with Amazon Robotics. [arXiv 2408.16890](https://arxiv.org/abs/2408.16890) | **Small sub-problems on a huge plan**: the exact model is far too large to solve whole, so only a small, well-chosen piece is re-optimised each round. | `LNS_CAP`: one move reworks at most 12 pallets, whatever the order size. Their way of *choosing* the piece (a trained predictor) is not used; ours picks at random. |
| 02 | Li et al. *Lifelong Multi-Agent Path Finding in Large-Scale Warehouses.* AAAI 2021. | The idea we moved **away** from for assignment: planning only a window of the work. | The planner's limit went from the 60 most urgent pallets to 600 (`MAX_WORK` in `fleetmind/agents/planner.py`). |

### What we measured

How big the exact model gets (the mixed-integer model in `tools/bench_solvers.py`, six forklifts):

| Pallets in the order | Yes/no decisions | Constraints |
|---|---|---|
| 14 | 356 | 1,096 |
| 60 | 4,266 | 12,918 |
| 200 | 42,206 | 127,018 |
| 400 | 164,406 | 494,018 |
| 1,000 | 1,011,006 | 3,035,018 |

An exact solver already fails to prove the best plan at 14 pallets within 15 seconds, so at
half a million constraints it is not an option. What the other methods do on a 300-pallet order
with six forklifts, as extra cost over the best plan found (mean of three orders built from real
picking waves):

| Method | Extra cost |
|---|---|
| Greedy | +10.3% |
| 60 pallets at a time (what FleetMind did before) | +5.4% |
| 120 pallets at a time | +0.8% |
| Whole order, 90 ms (what FleetMind does now) | +0.1% |
| Whole order, 5 s | best found |

OR-Tools with the same 90 ms was more than six times the cost at 100 pallets and left pallets
unplanned at 400, so above 100 pallets FleetMind's own solver runs alone. In the running
simulation, a 300-pallet order from one rack delivered 120 pallets in 1,500 steps instead of 102,
and a plan takes about 60 ms.

Planning whole orders exposed a traffic jam in a dead-end aisle (three forklifts, the loaded one
at the back). Two planner rules fix it: a forklift that reports "blocked" is counted as standing
still, and an empty forklift with no clear way to its pallet waits at its parking place. These
are our own rules, not from a paper; the papers' answer to this is priority inheritance (PIBT, in
papers 03 and 07), which is not implemented.

## Background for what is already there

These papers describe the method a part of FleetMind follows. No code was copied from them.

| # | Paper | The part of FleetMind it explains |
|---|---|---|
| 01 | Ma, Li, Kumar, Koenig. *Lifelong Multi-Agent Path Finding for Online Pickup and Delivery Tasks.* AAMAS 2017. [arXiv 1705.10868](https://arxiv.org/abs/1705.10868) | The formal definition of our problem: tasks keep arriving, each robot drives to a pick-up and then a delivery without colliding. Cite this one for "the problem". |
| 04 | Li, Chen, Harabor, Stuckey, Koenig. *MAPF-LNS2: Fast Repairing for Multi-Agent Path Finding via Large Neighborhood Search.* AAAI 2022. | Large neighbourhood search (pull part of the plan out, put it back better), the idea our solver uses for assignment. They use it for paths. |
| 06 | Xin, Yuan, D'Ariano, Guo, Liu, Zhou. *Dynamic unbalanced task allocation of warehouse AGVs using integrated adaptive large neighborhood search and Kuhn–Munkres algorithm.* Computers & Industrial Engineering, 2024. | The closest published match to our solver's job: assigning warehouse tasks that arrive in real time with a neighbourhood search. |
| 11 | Rivera et al. *FLEET: Formal Language-Grounded Scheduling for Heterogeneous Robot Teams.* arXiv 2025. [arXiv 2510.07417](https://arxiv.org/abs/2510.07417) | The same split as ours: a language model turns the instruction into tasks, an exact method schedules them. |
| 14 | van Duijkeren, Palmieri, Lange, Kleiner (Bosch). *An Industrial Perspective on Multi-Agent Decision Making for Interoperable Robot Navigation following the VDA5050 Standard.* arXiv 2023. [arXiv 2311.14615](https://arxiv.org/abs/2311.14615) | Why the messages between FleetMind and the forklifts follow VDA 5050. |

## Read, not used yet

| # | Paper | What it could add | Why it is not in yet |
|---|---|---|---|
| 07 | Nagai, Okumura (same paper as above) | **Acceleration**: a truck covers more than one square per step once it is up to speed, and cannot stop at once. | It changes how every forklift moves, how orders are timed and how both views draw them. It also needs a decision on real speed (a reach truck does 11 to 14 km/h; ours does about 5). |
| 02 | Li, Tinka, Kiesel, Durham, Kumar, Koenig. *Lifelong Multi-Agent Path Finding in Large-Scale Warehouses.* AAAI 2021. [arXiv 2005.07371](https://arxiv.org/abs/2005.07371) | **Rolling window**: only resolve collisions for the next few steps and re-plan regularly. The standard way to run hundreds of robots. | With six forklifts, planning whole routes takes a few milliseconds, so there is nothing to gain yet. |
| 03 | Jiang, Zhang, Veerapaneni, Li. *Scaling Lifelong Multi-Agent Path Finding to More Realistic Settings.* SoCS 2024. [arXiv 2404.16162](https://arxiv.org/abs/2404.16162) | A fast greedy plan improved by neighbourhood search, at the scale of thousands of robots. | Same reason: a scale we do not have. |
| 08 | Hönig, Kiesel, Tinka, Durham, Ayanian. *Persistent and Robust Execution of MAPF Schedules in Warehouses.* IEEE RA-L 2019. | Record which robot must pass each square first, so a delayed robot can never cause a crash or a jam. | It would replace how the simulation and the Monitor handle waiting; a larger change than the two above. |
| 09 | Yan, Li, Kang, Smith, Li. *Analyzing Planner Design Trade-offs for MAPF under Realistic Simulation.* ICAPS 2026. [arXiv 2512.09736](https://arxiv.org/abs/2512.09736) | Evidence on whether a better plan on paper is also faster when robots have real motion. | A study to learn from, not a method to add. |
| 10 | Claus, Thielemann, Stark. *A CARLA-based Simulation of Electrically Driven Forklifts.* arXiv 2025. [arXiv 2509.15909](https://arxiv.org/abs/2509.15909) | A physical battery model for electric forklifts. | Only the summary has been read. |
| 12 | Gupta, Asbery, Merchant, Anwar, Thomason. *RobotFleet: An Open-Source Framework for Centralized Multi-Robot Task Planning.* arXiv 2025. [arXiv 2510.10379](https://arxiv.org/abs/2510.10379) | Another language-model fleet planner to compare with. | Only the summary has been read. |
| 13 | Borate, Rai, Pardeshi, Vadali. *LLM-Based Generalizable Hierarchical Task Planning and Execution for Heterogeneous Robot Teams with Event-Driven Replanning* (CoMuRoS). arXiv 2025. [arXiv 2511.22354](https://arxiv.org/abs/2511.22354) | Event-driven re-planning with language models on physical robots. | Only the summary has been read. |
| 17 | Bent, Van Hentenryck. *Spatial, Temporal, and Hybrid Decompositions for Large-Scale Vehicle Routing with Time Windows.* 2010. | Splitting a large plan by area and by time of day. | Our orders have no time windows yet. Worth it once trucks have fixed departure slots. |
| 18, 19 | Wouda, Lan, Kool. *PyVRP.* 2024. [arXiv 2403.13795](https://arxiv.org/abs/2403.13795); Vidal. *Hybrid Genetic Search for the CVRP.* 2022. [arXiv 2012.10384](https://arxiv.org/abs/2012.10384) | The strongest open-source routing solver, to benchmark against or run as a third member of the portfolio. | It minimises distance; our cost is priority-weighted finish times, so it needs adapting first. |
| 20 | Feijen, Schäfer, Dekker, Pieterse. *Learning-Enhanced Neighborhood Selection for the Vehicle Routing Problem with Time Windows.* 2024. [arXiv 2403.08839](https://arxiv.org/abs/2403.08839) | Learn which pallets are worth pulling out, instead of choosing at random. | Needs training data from many solved orders. |
| 21 | Fotedar, Wu et al. *The large-scale charging scheduling problem for fleet batteries: Lagrangian decomposition with time-block reformulations.* arXiv 2025. [arXiv 2505.07047](https://arxiv.org/abs/2505.07047) | Scheduling battery charging for a whole fleet as part of the plan. | Charging is handled by a simple rule today (go when low). |

## Tried and not kept

| # | Paper | What we tried | Result |
|---|---|---|---|
| 25 | Kumagai, Okumura. *Alternating Target–Path Planning for Scalable Multi-Agent Coordination.* arXiv 2026. [arXiv 2605.07744](https://arxiv.org/abs/2605.07744) | After each plan, route every forklift's next job through the real traffic without sending it, find the forklift that would wait longest, charge that waiting to its job and re-solve; keep the new plan only if it is cheaper with the waiting counted. | No measurable gain on four large orders (300 to one truck; 150 + 150; 60 to each of four trucks; megahub 60 + 60), 1,500 steps each: pallets delivered changed by -1 to +1, battery used by -2% to +0.1%, and each plan took about 10 ms longer. Reason: FleetMind re-plans one freed forklift at a time and the pallets of one job are interchangeable, so there is almost nothing to re-assign. The waiting happens in the rack aisle being picked (28–40%), at the truck door, which has 2 drop squares (25–27%), and on the way (34–48%): that is traffic, not assignment. The tried code is kept as `25-tried-traffic-feedback.patch` in the papers folder. |
| 22 | Koenig, Likhachev. *D\* Lite.* AAAI 2002. | Measured only. | A new obstacle makes the next plan about 130 ms slower once (44 distance tables rebuilt at about 2 ms each). Not worth it on a 52 × 30 map. |
| 23 | Botea. *Compressed Path Databases.* AIIDE 2011. | Measured only. | Distance tables are already kept after first use, so a database would save little. |

| # | Paper | Kept for later |
|---|---|---|
| 24 | Liang, Veerapaneni, Harabor, Li, Likhachev. *Real-Time LaCAM for Real-Time MAPF.* SoCS 2025. [arXiv 2504.06091](https://arxiv.org/abs/2504.06091) | Plans all forklifts together and cannot get stuck, within milliseconds. Since the waiting is traffic in aisles and at doors, this is the method that targets it, together with paper 07's adaptation of LaCAM to forklifts that stop to turn. Larger change: it would replace the one-forklift-at-a-time routing. |

## Where to find more

- Accepted papers of the MAPF workshop at AAAI 2026: https://mapf-workshop.github.io/aaai26
- ICAPS proceedings (planning and scheduling): https://ojs.aaai.org/index.php/ICAPS
- SoCS proceedings (search algorithms): https://ojs.aaai.org/index.php/SOCS
