# FleetMind: 3-minute video script

About 430 spoken words, which is 3 minutes at a calm pace. Each row is one shot: what is on
screen, and what the voice says. Everything on screen is the running app (`./run.sh`), except
the two title cards. Numbers quoted are from `docs/solver-benchmark.json` and the dataset.

Before recording: choose **Footwear DC (real site)** in the top bar, press **Restart this
warehouse** in **More**, and keep the speed at 2×.

| Time | On screen | Voice |
|---|---|---|
| 0:00–0:20 | Title card: "A truck is late. An aisle is blocked. Who re-plans?" Then the 3D warehouse, slow turn of the camera. | Warehouses already have software that plans which forklift carries which pallet. The trouble starts when the day stops matching the plan. A truck is late, an aisle is blocked, a forklift breaks down. Then a person has to stop the fleet, re-plan in specialist software, and start it again. |
| 0:20–0:35 | Camera settles on the whole site. Point at the note in the corner of the map. | FleetMind is a team of AI agents that takes over that job. And this is not a toy map. Every rack row and aisle here comes from a published survey of a real footwear warehouse: 2,292 storage positions, about 150 metres long. |
| 0:35–0:55 | Type: `Move 8 pallets from shelf I to Truck 2 with 3 forklifts`. Then `Load 6 pallets from shelf J onto Truck 3`. Forklifts leave the parking area; coloured routes appear. | The supervisor just types what they want. The Command agent turns the sentence into a structured order. If something is missing, it asks instead of guessing. Forklifts are on their way a moment later, and FleetMind says when each truck will be full. |
| 0:55–1:25 | Open **How it decided**. Zoom on the line "Plan solved with … in … ms" and the two costs. | How does it decide that fast? Splitting these pallets over six forklifts has more possible plans than anyone could check. So the Planner runs two solvers side by side, Google's OR-Tools and one we wrote for exactly this problem, and scores both plans with the same cost: urgent trucks first, no forklift idle. The cheaper plan wins, in about a tenth of a second. Then a path-finder gives every forklift a route that avoids the others, even head-on in a narrow aisle. |
| 1:25–1:40 | Benchmark table from the README, full screen, the 60-pallet row highlighted. | We tested this on real orders from the same warehouse. On small orders both solvers land on, or within a third of a percent of, the best plan an exact solver finds in fifteen seconds. On orders of 60 pallets, OR-Tools alone runs out of time, and our solver stays within a tenth of a percent of the best plan found. |
| 1:40–2:05 | Type: `Truck 2 is late, prioritize Truck 3`. Empty forklifts turn round; the chat reply appears. | Now the day changes. Truck 2 is late, so Truck 3 goes first. One sentence. Empty forklifts turn round at once. Loaded ones finish their drop, then switch. FleetMind explains who does what and gives new times for both trucks. |
| 2:05–2:30 | **Cause a surprise → Block an aisle**. The obstacle pulses; a forklift stops in front of it; a new route appears. The Watch and Re-plan steps light up. | Here nobody types anything. An obstacle appears in an aisle, and FleetMind is not told. A forklift's own sensor finds it and reports "blocked". The Monitor agent raises it, the Planner re-routes, and the work carries on. No human was involved. |
| 2:30–2:45 | Open **Robot messages**: live MQTT traffic scrolling. | FleetMind never looks at the simulation directly. It only sees messages, in the format of VDA 5050, the industry standard for mobile robots. Replace the simulated forklifts with real ones that speak it, and nothing above changes. |
| 2:45–3:00 | Switch warehouse in the top bar to another layout; forklifts start working there. End on the use-case card (**More → Where else it works**). | A different warehouse is a different map file, with the same agents. Understand, plan, act, watch, re-plan: the same loop fits factories, hospitals, airports and ports. FleetMind does not replace the routing maths. It replaces the waiting. |

## Notes for whoever records it

- **What is real and what is not.** The building layout and the pick rates are real data. The
  forklifts, truck doors and pallet moves are simulated; the real site picks shoe boxes by hand.
  The voice-over says "comes from a published survey of a real footwear warehouse", which is
  accurate. Do not say the forklifts or orders are real.
- **The benchmark shot (1:25).** The claim is about plan cost at the 90 ms limit, on orders
  built from the real picking waves. It is not a claim about pallets delivered per hour.
- **Language model.** With `MODEL_API_KEY` set, a sentence takes 2 to 4 seconds to be understood.
  Either cut that wait in the edit or leave it in and let the voice cover it. Without a key the
  built-in rule parser answers at once and the top bar says so.
- **The surprise (2:05).** The obstacle is placed on a route a forklift is about to use, so the
  re-route happens within a few seconds at 2× speed.
- **Dataset credit.** Keep the note in the corner of the map visible at least once (0:20), or
  add this line to the end card: "Warehouse layout: Order Picking Dataset from a Warehouse of a
  Footwear Manufacturing Company, Mendeley Data, CC BY 4.0."
