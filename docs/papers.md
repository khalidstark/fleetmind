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

## Where to find more

- Accepted papers of the MAPF workshop at AAAI 2026: https://mapf-workshop.github.io/aaai26
- ICAPS proceedings (planning and scheduling): https://ojs.aaai.org/index.php/ICAPS
- SoCS proceedings (search algorithms): https://ojs.aaai.org/index.php/SOCS
