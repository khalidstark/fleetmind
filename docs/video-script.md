# FleetMind: 3-minute hackathon video script

The video is a voiceover on top of pictures, with the team on camera at three moments: typing the order, explaining the agents, and the ending. Each shot says which kind of picture it uses: **CAMERA** (us, filmed), **3D TWIN** (a camera move inside our 3D warehouse), **SCREEN** (a screen recording of the app), **PAPER** (a research paper, standard or data sheet on screen), **PHOTO** (a photo or stock clip) or **CARD** (text on a plain background).

| # | Time | On screen | Voice |
|---|---|---|---|
| 1 | 0:00–0:13 | **3D TWIN, the hook.** Start outside the building. The camera flies in through a truck door, low, between the racks, and stops in front of a parked forklift. Big text, one line at a time: "300 pallets." "2 trucks." "2 hours."<br>*Tip: this is the shot judges remember. No logo, no title before it. Start on movement.* | It is half past one. Three hundred pallets must be on two trucks in two hours. In most warehouses that means a planner, a phone and a lot of shouting. Here, it takes one sentence. |
| 2 | 0:13–0:26 | **CAMERA.** One of us at a laptop, face lit by the screen, typing. Cut to **SCREEN**: `move 300 pallets, 150 to truck 2 and 150 to truck 4, from shelf e,f,g,n,k, the trucks leave in 2 hours`. Enter. Cut to **3D TWIN**: ten forklifts pull out of parking together.<br>*Tip: film the face from the side of the screen, not from behind. Judges should see a person, then the product.* | This is FleetMind: a digital twin of a real warehouse, run by AI agents. You say what to load. It runs the forklifts. |
| 3 | 0:26–0:39 | **PHOTO.** Three quick clips: a truck stuck in traffic, a blocked aisle, a broken forklift. Then **CARD**: "Today: stop the fleet. Re-plan by hand. Start again."<br>*Tip: free clips from Pexels or Pixabay; under 3 seconds each.* | Because the morning plan never survives the day. A truck is late, an aisle is blocked, a forklift breaks down, and each time a person stops everything and plans again. |
| 4 | 0:39–0:52 | **PAPER.** The IFR press release with "117,500" highlighted. Then the cover of the VDA 5050 standard.<br>*Tip: show the real page and zoom slowly on one highlighted line.* | And the robots keep coming: 117,500 logistics robots sold in 2025, up 21 percent. They even share a common language now, the VDA 5050 standard. What is missing is something that decides. |
| 5 | 0:52–1:10 | **CAMERA.** One of us beside a screen or whiteboard showing the loop: Understand → Plan → Act → Watch → Re-plan, and says the first sentence to the camera. Then **SCREEN**: the five steps light up; the **How it decided** tab scrolls.<br>*Tip: one sentence on camera is enough. Look at the lens, not at the screen.* | *(on camera)* We built FleetMind as five AI agents working in a loop. *(voiceover)* A Command agent reads your sentence with a language model. A Planner decides. A Monitor watches every forklift. An Orchestrator, built with LangGraph, keeps the loop running and re-plans when anything changes. |
| 6 | 1:10–1:35 | **SCREEN.** Zoom on "Plan solved with FleetMind LNS in … ms". Then **CARD**: a bar chart growing: "Simple rule +5.6%", "60 pallets at a time +5.9%", "FleetMind +0.1%". **PAPER** covers slide in beside it (Parimi & Williams 2026; Santini et al. 2023).<br>*Tip: animate the bars. Put the words "Operations research" and "Large neighbourhood search" on screen as they are spoken.* | The planning is operations research. Who carries which pallet, in what order, is a vehicle routing problem, far too big to try every answer. So we wrote our own solver, a large neighbourhood search: it keeps pulling pallets out of the plan and putting them back where they cost least. It plans all three hundred in a tenth of a second, within a tenth of a percent of the best plan we found, and it is checked against Google OR-Tools. |
| 7 | 1:35–1:50 | **3D TWIN, close-ups.** A forklift turns on the spot. Two drive in a line with a gap. One waits at the mouth of a narrow aisle. **PAPER** corner: Nagai & Okumura, IJCAI 2026.<br>*Tip: drag the 3D view slowly. Put "Space-time A*" on screen.* | Then a path-finder, space-time A-star, gives every forklift a route through space and time. They stop to turn, keep a safe gap, a rule from a 2026 research paper, and enter a narrow aisle one at a time. |
| 8 | 1:50–2:05 | **SCREEN.** The **Robot messages** tab: live messages scrolling; click one to open it. Top bar: "MQTT carries the orders". Small **PAPER**: VDA 5050 cover.<br>*Tip: zoom on the topic name `fleet/forkliftA/order` so the judges see it is a real message.* | FleetMind never touches the simulation directly. Every order is a VDA 5050 message, sent over MQTT through a Mosquitto broker, exactly what real forklifts understand. Replace the simulated trucks with real ones and nothing above changes. |
| 9 | 2:05–2:22 | **3D TWIN** from above with the "150 m" and "70 m" lines. Then **PAPER**: the forklift data sheet, speed and battery rows highlighted. Then **SCREEN**: the truck card "Ready by 15:03".<br>*Tip: data sheet and app side by side for one second: "this number comes from here".* | And nothing is guessed. The building is a real warehouse, 150 metres by 70. Speed, battery and aisle width come from a real forklift's data sheet. A queueing model forecasts the finish: it said 93 minutes, and it took 94. |
| 10 | 2:22–2:38 | **SCREEN.** **Cause a surprise → Block an aisle**: a forklift stops; a new route appears. Then type `Truck 2 is late, prioritize Truck 4`: empty forklifts turn round.<br>*Tip: 2× speed, and cut the waiting.* | Now the day goes wrong. An aisle is blocked and nobody tells FleetMind. A forklift's sensor reports it and the fleet re-routes itself. A truck runs late? One sentence, and the forklifts switch trucks. |
| 11 | 2:38–3:00 | **SCREEN, fast-forward.** The truck cards reach "150/150"; the clock shows 15:04. Cut to **3D TWIN**: the camera pulls back out through the same door. Cut to **CAMERA**: all five of us together, the app on a screen behind. Names appear under each face. Last **CARD**: "You say what to load. The forklifts do it." and the link.<br>*Tip: end on faces, then the line. Hold the last card for 3 seconds of silence.* | Three hundred pallets. Two trucks. Done with time to spare. Today a warehouse, tomorrow a hospital, an airport, a port. *(on camera, together)* We are FleetMind. *(voiceover)* You say what to load. The forklifts do it. |

## Technical tips for making it

**The opening and the ending**

- Open on movement and a number, not on a logo. Judges decide in the first ten seconds whether to pay attention.
- The ending repeats the opening on purpose: same door, same numbers, now finished. That loop is what makes a video feel complete.
- Say the closing line once, slowly, then stay silent on the last card.

**The CAMERA shots (us)**

- Three short moments only: typing the order (shot 2), one sentence about the agents (shot 5), and all five of us at the end (shot 11).
- Film near a window with the light on your face, never behind you. Hold the phone sideways (landscape) at eye level, on something steady.
- Clip a microphone on, or record close in a quiet room: bad sound loses a judge faster than a bad picture.
- Learn the on-camera sentence by heart and say it to the lens. Do not read it.
- In the last shot stand close together, with the app visible on a screen behind you. Put each name on screen under the face: Khalid Osam Mohamed, Yassin Abdelmoneim, Lamar Kamar, Raghda Sadaawy, Abdallah Saad.

**Technical words on screen**

- When the voice says a concept, show the word as a caption for two seconds: Digital twin, VDA 5050, AI agents (LangGraph), Operations research, Vehicle routing problem, Large neighbourhood search, Google OR-Tools, Space-time A*, MQTT / Mosquitto, Queueing model.
- One caption at a time, same place on the screen every time.

**Recording the app (SCREEN shots)**

- Record at 1920 × 1080, 30 frames per second, with the browser in full screen (no bookmarks bar, no other tabs).
- Zoom the browser to 125% so small text survives video compression.
- Start the app with `./run.sh` so the top bar reads "MQTT carries the orders".
- Choose **Footwear DC (real site)** and restart the warehouse before each take, so the clock starts at 13:30.
- Record shot 10 from a clean run with no surprises: blocking an aisle or delaying a truck (shot 9) changes the finish time, so film shot 9 in a separate take.
- The app has 1× (real time), 5× and 20× speed buttons. Type at 5×, then switch to 20× for the long loading and cut in the edit.
- Move the mouse slowly and stop it before you click. A jumping cursor is the most common fault in demo videos.

**The 3D TWIN shots**

- They are recorded in our own app: press **3D**, scroll to zoom in until the camera is between the racks, and drag slowly.
- For the fly-in through the door, start zoomed out behind the trucks and scroll in steadily while recording. Do several takes and keep the smoothest.
- Slow every 3D clip to 50% in the editor if it looks nervous.

**Papers and photos (PAPER, PHOTO shots)**

- Show the real first page, then highlight one line in yellow. Never show a whole page of small text.
- Put the source in small text in a corner (name and year). It makes the video look checked.
- The pages to use are listed under "Sources" below; the PDFs are in `~/Downloads/fleetmind-papers`.

**The voice**

- Record the voice separately from the pictures, in a quiet room, close to the microphone.
- Speak clearly: the script is about 440 words, a steady pace for three minutes. If it runs long, shorten shot 3 first.
- Record each shot as its own file. If one line goes wrong you redo only that line.
- Add quiet music under the voice, and lower it further while numbers are spoken.

**Editing**

- Cut on the voice: change the picture when a new sentence starts.
- One idea per shot. If a shot needs two captions, split it.
- Add subtitles. Many judges watch without sound first.

## What each part of the script refers to

| Said in the video | What it is in the project |
|---|---|
| One sentence | The Command agent (a language model, with a built-in parser as backup) turns the sentence into two orders, one per truck, shares the pallets between the five shelves and sets both departures two hours from the clock. |
| Digital twin | The simulated warehouse is built from a real site's surveyed rack positions and a real forklift's data sheet, and exchanges the same messages a real fleet would. |
| Five AI agents in a loop, LangGraph | Command, Planner, Monitor, Orchestrator and Reporter agents; the Orchestrator runs them as a LangGraph state machine. |
| Operations research, vehicle routing problem | Assigning and ordering pallets per forklift is a multi-vehicle routing problem with priority-weighted finish times. |
| Checked against Google OR-Tools | Below 100 pallets both solvers run and the cheaper plan is used; `tools/bench_solvers.py` compares them, and two exact solvers, on real orders. |
| Space-time A-star | `fleetmind/planning/spacetime.py`: a search over square, facing direction and time against the other forklifts' reserved routes. |
| VDA 5050, MQTT, Mosquitto | VDA 5050 is the German industry standard for talking to automated vehicles. FleetMind publishes its order, state, instant-action and connection messages over MQTT; Mosquitto is the open-source broker that `run.sh` starts on port 1883. |
| Our own solver, a tenth of a second | FleetMind LNS (large neighbourhood search) in `fleetmind/planning/assignment.py`, about 90 ms per plan, up to 600 pallets at once. |
| The pallet with the most to lose chooses first | Regret repair (Parimi and Williams, 2026). Working on a few forklifts at a time comes from Santini et al. (2023) and Barnhart et al. with Amazon Robotics (2024). |
| Within a tenth of a percent | 300-pallet orders from the real site's picking data, ten forklifts: FleetMind +0.1%, 60 pallets at a time +5.9%, a simple greedy rule +5.6%, against the best plan any method found. |
| They keep a gap | The follower rule from Nagai and Okumura, IJCAI 2026. |
| One in a narrow aisle | Rack corridors are found on the map; each holds as many trucks as its width has 2.71 m working aisles (forklift data sheet). |
| None of it is guessed | `data/sources.json` lists every published number with its reference; `fleetmind/physics.py` derives the simulation from them. Ten forklifts come from Yale's rule of 80 to 100 per million square feet. |
| "Ready in 93 minutes", and it took 94 | The forecast is a queueing model of the site (mean value analysis). On this order it said 93 minutes (15:03) and the simulation took 94 (15:04). Over 13 different orders the real time was between 13% shorter and 16% longer than the forecast. |
| Never more work than its battery can finish | Each forklift has an energy budget from its battery level and the data-sheet consumption; the solver respects it. |
| A sensor reports it | The simulated forklift reports its next square blocked; the Monitor agent marks it and the Planner re-routes. |

## Sources

- **117,500 logistics robots, +21%:** IFR press release for World Robotics 2026 Service Robots, 30 September 2026. https://ifr.org/ifr-press-releases/news/global-sales-of-professional-service-robots-surge-24-percent
- **One language for robots:** VDA 5050 version 2.0; IFR, "VDA 5050 explained". https://ifr.org/post/vda-5050-explained
- **Follower rule:** Nagai and Okumura, "From Gridworlds to Warehouses", IJCAI 2026. https://arxiv.org/abs/2605.15799
- **Regret repair:** Parimi and Williams, 2026. https://arxiv.org/abs/2603.28968
- **Working on a few vehicles at a time:** Santini, Schneider, Vidal and Vigo, INFORMS Journal on Computing, 2023; Barnhart, Jacquillat and Schmid, 2024. https://arxiv.org/abs/2408.16890
- **Queueing forecast:** Reiser and Lavenberg, "Mean-Value Analysis of Closed Multichain Queuing Networks", Journal of the ACM, 1980.
- **Forklift speed, battery and aisle width:** Jungheinrich ETV 210-216 data sheet (VDI 2198). https://media.prod.shop.jungheinrichcloud.com/PCMSS/en/96d670d99c92f9c6217c02e401c288ab9931778f.pdf
- **Handling time:** G. Hoyur, "A Simulation Model for Distribution Warehouses", Bogazici University.
- **Fleet size:** Yale, "A practical approach to implementing automated lift trucks" (white paper).
- **The warehouse:** Order Picking Dataset from a Warehouse of a Footwear Manufacturing Company, Mendeley Data, CC BY 4.0. https://data.mendeley.com/datasets/pf2w725pw3/1
