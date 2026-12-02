# FleetMind: 3-minute hackathon video script

The video is a voiceover on top of pictures. Nobody talks to the camera. Each shot says which kind of picture it uses: **3D TWIN** (a camera move inside our 3D warehouse), **SCREEN** (a screen recording of the app), **PAPER** (a research paper or data sheet on screen), **PHOTO** (a photo or stock clip) or **CARD** (text on a plain background).

| # | Time | On screen | Voice |
|---|---|---|---|
| 1 | 0:00–0:14 | **3D TWIN, the hook.** Start outside the building. The camera flies in through a truck door, low, between the racks, and stops in front of a parked forklift. Big text appears one line at a time: "300 pallets." "2 trucks." "2 hours."<br>*Tip: this is the shot judges remember. No logo, no title, no music intro before it. Start on movement.* | It is half past one. Three hundred pallets must be on two trucks in two hours. In most warehouses that means a planner, a phone and a lot of shouting. Here, it takes one sentence. |
| 2 | 0:14–0:26 | **SCREEN.** Type slowly, so it can be read: `move 300 pallets, 150 to truck 2 and 150 to truck 4, from shelf e,f,g,n,k, the trucks leave in 2 hours`. Press Enter. Cut to **3D TWIN**: ten forklifts pull out of parking together.<br>*Tip: zoom the browser to 125% so the text is readable on a phone.* | This is FleetMind. You say what to load. It runs the forklifts. |
| 3 | 0:26–0:42 | **PHOTO.** Three quick clips: a truck stuck in traffic, a blocked aisle, a broken forklift. Then **CARD**: "Today: stop the fleet. Re-plan by hand. Start again."<br>*Tip: free clips from Pexels or Pixabay are fine; keep each under 3 seconds.* | Because the plan made in the morning never survives the day. A truck is late. An aisle is blocked. A forklift breaks down. Each time, a person stops everything and plans again, while the robots wait. |
| 4 | 0:42–0:56 | **PAPER.** The IFR press release with "117,500" highlighted. Then the cover of VDA 5050 with one line highlighted.<br>*Tip: show the real page, zoom slowly on the highlighted line. Two seconds each is enough.* | And there are more robots every year: 117,500 logistics robots were sold in 2025, up 21 percent. They even share one language now, so one system can run any maker's robots. What is missing is something that decides. |
| 5 | 0:56–1:12 | **SCREEN.** The five steps under the map light up one after another. Then open **How it decided** and scroll slowly.<br>*Tip: record at 1× speed here so the steps light up in order.* | FleetMind decides. It is a team of AI agents in a loop: understand the sentence, plan, send the orders, watch every forklift, and plan again when something changes. And it shows you every step it took. |
| 6 | 1:12–1:36 | **SCREEN.** Zoom on "Plan solved with FleetMind LNS in … ms". Then **CARD**: a bar chart growing: "Simple rule +5.6%", "60 pallets at a time +5.9%", "FleetMind +0.1%". Small **PAPER** covers slide in beside it (Parimi & Williams 2026; Santini et al. 2023).<br>*Tip: animate the bars; a moving chart is remembered, a table is not.* | The planning is our own solver. It plans all three hundred pallets at once, in a tenth of a second. The pallet with the most to lose chooses its forklift first. We took that idea, and others, from recent research papers, and measured each one before keeping it. The result is within a tenth of a percent of the best plan we could find. |
| 7 | 1:36–1:54 | **3D TWIN, close-ups.** A forklift stops and turns on the spot. Two forklifts drive in a line with a gap between them. One waits at the mouth of a narrow aisle while another works inside. **PAPER** corner: Nagai & Okumura, IJCAI 2026.<br>*Tip: drag the 3D view slowly; fast camera moves look like a game, slow ones look like a film.* | On the floor, the forklifts behave like real ones. They stop to turn. They keep a gap, so if one breaks down the next one does not hit it. And only one enters a narrow aisle at a time. |
| 8 | 1:54–2:14 | **3D TWIN** from above, with the "150 m" and "70 m" lines visible. Then **PAPER**: the forklift data sheet with speed and battery rows highlighted. Then **SCREEN**: the truck card "Ready by 15:03".<br>*Tip: put the data sheet and the app side by side for one second: "this number comes from here".* | And none of it is guessed. The building is a real warehouse, 150 metres by 70. Speed, battery and aisle width come from a real forklift's data sheet. So when FleetMind said "ready in 93 minutes", it took 94. And it never gives a forklift more work than its battery can finish. |
| 9 | 2:14–2:36 | **SCREEN.** Menu **Cause a surprise → Block an aisle**. The obstacle pulses; a forklift stops; a new route appears. Then type `Truck 2 is late, prioritize Truck 4`: empty forklifts turn round.<br>*Tip: use 2× speed and cut the waiting; show only the moment things change.* | Now the day goes wrong. An aisle is blocked, and nobody tells FleetMind. A forklift's sensor reports it, and the whole fleet takes a new route by itself. A truck runs late? One sentence, and the forklifts switch trucks. Nobody stopped. Nobody re-planned by hand. |
| 10 | 2:36–3:00 | **SCREEN, fast-forward.** The two truck cards count up to "150/150". The clock shows 15:04, before the 15:30 departure. Cut to **3D TWIN**: the camera pulls back out through the same door it came in by, up and away from the building. **CARD**: "You say what to load. The forklifts do it." Then the team names and the link.<br>*Tip: end on the same door as the opening. Leave the last card on screen for a full 3 seconds of silence.* | Three hundred pallets. Two trucks. Done at four minutes past three, with time to spare. Today a warehouse, tomorrow a hospital, an airport, a port. FleetMind. You say what to load. The forklifts do it. |

## Technical tips for making it

**The opening and the ending**

- Open on movement and a number, not on a logo. Judges decide in the first ten seconds whether to pay attention.
- The ending repeats the opening on purpose: same door, same numbers, now finished. That loop is what makes a video feel complete.
- Say the closing line once, slowly, then stay silent on the last card.

**Recording the app (SCREEN shots)**

- Record at 1920 × 1080, 30 frames per second, with the browser in full screen (no bookmarks bar, no other tabs).
- Zoom the browser to 125% so small text survives video compression.
- Start the app with `./run.sh` so the top bar reads "MQTT carries the orders".
- Choose **Footwear DC (real site)** and restart the warehouse before each take, so the clock starts at 13:30.
- Record shot 10 from a clean run with no surprises: blocking an aisle or delaying a truck (shot 9) changes the finish time, so film shot 9 in a separate take.
- The app has 1×, 2× and 4× speed buttons. Type at 1×, then switch to 4× for the long loading and cut in the edit.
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
- Speak slowly: the script is about 420 words, which is a calm pace for three minutes.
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
| A team of AI agents in a loop | Command, Planner, Monitor, Orchestrator and Reporter agents, run as a LangGraph state machine. |
| One language for any maker's robots | VDA 5050 messages sent through Mosquitto, an open-source MQTT broker. |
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
