// Explainer recording: when OR-Tools finishes, when orders go out, when forklifts move.
// Every number shown is read from the live decision trace of this run.
import puppeteer from "puppeteer-core";
const out = process.argv[2] || "explain.webm";
const b = await puppeteer.launch({ executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", headless: "new" });
const p = await b.newPage(); await p.setViewport({ width: 1600, height: 900 });
const errs = []; p.on("pageerror", (e) => errs.push("PAGEERROR " + e.message));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await p.goto("http://localhost:8790", { waitUntil: "networkidle2" });
await sleep(1200);

await p.evaluate(() => {
  const css = document.createElement("style");
  css.textContent = `
  main.grid { transition: transform 1.1s cubic-bezier(.4,0,.2,1); transform-origin: 0 0; }
  #xo { position: fixed; inset: 0; pointer-events: none; z-index: 999; font-family: "Barlow", sans-serif; color: #1c2430; }
  #xcap { position: absolute; left: 24px; bottom: 96px; width: 560px; background: #1c2430; color: #fff; border-left: 9px solid #f2b705;
    border-radius: 6px; padding: 14px 20px 16px; box-shadow: 0 10px 34px rgba(0,0,0,.45); transition: opacity .35s; }
  #xcap small { display: block; font: 600 17px "Barlow Condensed", sans-serif; color: #f2b705; margin-bottom: 3px; }
  #xcap b.t { display: block; font: 700 30px/1.08 "Barlow Condensed", sans-serif; margin-bottom: 6px; }
  #xcap p { margin: 0; font-size: 18.5px; line-height: 1.36; color: #e7eaee; }
  #xcap em { font-style: normal; color: #f2b705; font-weight: 600; }
  #xpause { position: absolute; left: 600px; top: 7px; background: #e4572e; color: #fff; font: 700 22px "Barlow Condensed", sans-serif;
    padding: 5px 14px 6px; border-radius: 5px; box-shadow: 0 4px 14px rgba(0,0,0,.35); }
  #xpipe { position: absolute; left: 284px; top: 70px; display: flex; gap: 0; background: #f6f5f1;
    border: 2px solid #1c2430; border-radius: 7px; overflow: hidden; box-shadow: 0 8px 26px rgba(0,0,0,.35); }
  #xpipe div { padding: 8px 16px 9px; border-left: 1.5px solid #cfccc4; min-width: 150px; opacity: .38; transition: opacity .3s, background .3s; }
  #xpipe div:first-child { border-left: 0; }
  #xpipe div.on { opacity: 1; background: #fff3c4; }
  #xpipe div.done { opacity: 1; }
  #xpipe div.skip { opacity: .7; }
  #xpipe span { display: block; font-size: 13.5px; color: #56606e; }
  #xpipe b { display: block; font: 700 27px/1.05 "Barlow Condensed", sans-serif; font-variant-numeric: tabular-nums; }
  #xpipe i { display: block; font-style: normal; font-size: 12.5px; color: #56606e; }
  .xmark { position: absolute; border: 4px solid #e4572e; border-radius: 8px; box-shadow: 0 0 0 4px rgba(255,255,255,.75), 0 0 22px rgba(228,87,46,.6);
    animation: xpulse 1.1s ease-in-out infinite; }
  .xmark.round { border-radius: 50%; }
  .xmark span { position: absolute; left: -4px; bottom: calc(100% + 8px); background: #e4572e; color: #fff; font: 600 18px "Barlow Condensed", sans-serif;
    padding: 3px 10px 4px; border-radius: 4px; white-space: nowrap; }
  .xmark.below span { bottom: auto; top: calc(100% + 8px); }
  @keyframes xpulse { 50% { box-shadow: 0 0 0 7px rgba(255,255,255,.75), 0 0 34px rgba(228,87,46,.9); } }
  #xcard { position: absolute; inset: 0; background: rgba(28,36,48,.93); display: grid; place-items: center; transition: opacity .5s; }
  #xcard > div { width: 980px; color: #fff; }
  #xcard h1 { font: 700 64px/1 "Barlow Condensed", sans-serif; margin: 0 0 14px; }
  #xcard h1 em { font-style: normal; color: #f2b705; }
  #xcard p { font-size: 23px; line-height: 1.4; color: #d9dde3; margin: 0 0 8px; }
  #xcard table { border-collapse: collapse; width: 100%; margin-top: 16px; font-size: 21px; }
  #xcard td, #xcard th { text-align: left; padding: 10px 14px 10px 0; border-top: 1px solid #47505d; vertical-align: top; }
  #xcard th { font: 600 24px "Barlow Condensed", sans-serif; color: #f2b705; white-space: nowrap; }
  #xcard td.n { font: 700 28px "Barlow Condensed", sans-serif; white-space: nowrap; font-variant-numeric: tabular-nums; }
  `;
  document.head.appendChild(css);
  const o = document.createElement("div"); o.id = "xo";
  o.innerHTML = `<div id="xpause" hidden>Paused to explain</div><div id="xpipe" hidden></div><div id="xcap" style="opacity:0"></div><div id="xcard" hidden></div>`;
  document.body.appendChild(o);
  const $ = (id) => document.getElementById(id);
  const X = (window.X = {});
  X.api = (m) => fetch("/api/action", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(m) }).then((r) => r.json());
  X.cap = (step, title, body) => { const c = $("xcap"); if (!title) { c.style.opacity = 0; return; }
    c.innerHTML = `<small>${step}</small><b class="t">${title}</b><p>${body}</p>`; c.style.opacity = 1; };
  X.paused = (on) => { $("xpause").hidden = !on; };
  X.clear = () => document.querySelectorAll(".xmark").forEach((m) => m.remove());
  X.box = (x, y, w, h, label, cls = "") => { const m = document.createElement("div"); m.className = "xmark " + cls;
    Object.assign(m.style, { left: x + "px", top: y + "px", width: w + "px", height: h + "px" });
    if (label) m.innerHTML = `<span>${label}</span>`; o.appendChild(m); };
  X.markEl = (el, label, cls = "", pad = 6) => { if (typeof el === "string") el = document.querySelector(el); if (!el) return false;
    const r = el.getBoundingClientRect(); X.box(r.left - pad, r.top - pad, r.width + pad * 2, r.height + pad * 2, label, cls); return true; };
  X.row = (text) => [...document.querySelectorAll("#activity .act")].reverse().find((r) => !r.hidden && r.textContent.includes(text));
  X.view = () => window.fleetmindViews["3d"];
  X.world = (cell, y = 0) => { const v = X.view(); return [cell[0] + 0.5 - v.layout.w / 2, y, cell[1] + 0.5 - v.layout.h / 2]; };
  X.screen = (cell, y = 0.5) => { const v = X.view(), T = v.camera.position.clone().set(...X.world(cell, y)).project(v.camera);
    const r = v.canvas.getBoundingClientRect(); return [r.left + (T.x + 1) / 2 * r.width, r.top + (1 - T.y) / 2 * r.height]; };
  X.markCell = (cell, label, size = 90, cls = "round") => { const [x, y] = X.screen(cell); X.box(x - size / 2, y - size / 2, size, size, label, cls); };
  // camera: keep the viewing direction, glide the target and the distance
  X.home = null;
  X.fly = (cell, dist, ms = 1400) => new Promise((done) => {
    const v = X.view(), c = v.controls, cam = v.camera; v.moved = true;
    if (!X.home) X.home = { t: c.target.clone(), p: cam.position.clone() };
    const t0 = c.target.clone(), p0 = cam.position.clone();
    let t1, p1;
    if (!cell) { t1 = X.home.t.clone(); p1 = X.home.p.clone(); }
    else { t1 = t0.clone().set(...X.world(cell)); const dir = X.home.p.clone().sub(X.home.t).normalize(); p1 = t1.clone().addScaledVector(dir, dist); }
    const s = performance.now();
    const step = () => { let k = Math.min(1, (performance.now() - s) / ms); k = k * k * (3 - 2 * k);
      c.target.lerpVectors(t0, t1, k); cam.position.lerpVectors(p0, p1, k); c.update();
      k < 1 ? requestAnimationFrame(step) : done(); };
    step();
  });
  // whole-screen zoom onto a part of the page
  X.zoom = (sel, scale) => { const g = document.querySelector("main.grid");
    if (!sel) { g.style.transform = ""; return; }
    g.style.transform = ""; const gr = g.getBoundingClientRect(), r = document.querySelector(sel).getBoundingClientRect();
    const cx = r.left + r.width / 2 - gr.left, cy = r.top + r.height / 2 - gr.top;
    let tx = gr.width / 2 - cx * scale, ty = gr.height / 2 - cy * scale;
    tx = Math.min(0, Math.max(gr.width - gr.width * scale, tx)); ty = Math.min(0, Math.max(gr.height - gr.height * scale, ty));
    g.getBoundingClientRect(); g.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`; };
  const ms = (v) => v == null ? "none" : v >= 1000 ? (v / 1000).toFixed(1) + " s" : Math.round(v) + " ms";
  X.ms = ms;
  X.pipe = (stages) => { const el = $("xpipe"); if (!stages) { el.hidden = true; return; } el.hidden = false;
    el.innerHTML = stages.map((s) => `<div class="${s.cls || ""}"><span>${s.name}</span><b>${s.value}</b><i>${s.note}</i></div>`).join(""); };
  X.traces = () => window.fleetmindState().timeline.filter((e) => e.data && e.data.trace).map((e) => ({ ...e.data.trace, time: e.time, detail: e.detail }));
  X.card = (html) => { const c = $("xcard"); if (!html) { c.style.opacity = 0; setTimeout(() => (c.hidden = true), 500); return; }
    c.hidden = false; c.style.opacity = 1; c.innerHTML = `<div>${html}</div>`; };
  X.snap = () => window.fleetmindState().snap;
});

const X = (fn, ...a) => p.evaluate(fn, ...a);
const cap = (s, t, body) => X((s, t, b) => window.X.cap(s, t, b), s, t, body);
const waitFor = async (fn, ms, ...a) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await p.evaluate(fn, ...a)) return true; await sleep(60); } return false; };
const stagesFor = (tr, state) => {
  const S = [
    { name: "1  Understand", value: tr ? (tr.understand_ms == null ? "skipped" : null) : "…", note: tr && tr.understand_ms == null ? "no sentence to read" : "language model reads it" },
    { name: "2  Assign", value: "…", note: "OR-Tools: who carries what" },
    { name: "3  Routes", value: "…", note: "A* path per forklift" },
    { name: "4  Deploy", value: "…", note: "orders sent over MQTT" },
    { name: "5  Move", value: "…", note: "forklifts start driving" },
  ];
  return [S, state];
};

// ---------------------------------------------------------------- scene 0: title
await X(async () => { const X = window.X;
  await X.api({ type: "control", action: "layout", value: "crossdock" });
  await X.api({ type: "control", action: "speed", value: 1 });
  await X.api({ type: "control", action: "pause" });
  document.querySelector('[data-view="3d"]').click();
  document.getElementById("viewHint").classList.add("gone");
  X.card(`<h1>From one sentence to moving forklifts:<br><em>what happens, and exactly when</em></h1>
    <p>Five steps. We pause the warehouse between them, and every time shown is measured live in this run.</p>`);
});
await sleep(1500);
const rec = await p.screencast({ path: out });
await sleep(5200);
await X(() => window.X.card(null));
await sleep(900);

// ---------------------------------------------------------------- scene 1: frozen start
const homes = await X(() => window.X.snap().world.robots.map((r) => r.pos));
await X((homes) => { const X = window.X; X.paused(true); homes.forEach((c, i) => X.markCell(c, i === 0 ? "3 forklifts, parked" : "", 64)); }, homes);
await cap("Before anything happens", "The warehouse clock is stopped",
  "We paused it on purpose. While it is paused <em>no forklift can move</em>, so we can see what the software does on its own.");
await sleep(7000);
await X(() => window.X.clear());

// ---------------------------------------------------------------- scene 2: the sentence
await cap("Step 1 of 5: Understand", "The supervisor types one sentence",
  "It goes to the language model (Muse Spark), which turns it into a structured order. This is the <em>only slow step</em>.");
await X(() => window.X.pipe([
  { name: "1  Understand", value: "…", note: "language model reads it", cls: "on" },
  { name: "2  Assign", value: "", note: "OR-Tools: who carries what" },
  { name: "3  Routes", value: "", note: "A* path per forklift" },
  { name: "4  Deploy", value: "", note: "orders sent over MQTT" },
  { name: "5  Move", value: "", note: "forklifts start driving" }]));
await sleep(1500);
await p.click("#chatInput");
await p.type("#chatInput", "Move 12 pallets from shelf A to Truck 2 and 8 pallets from shelf H to Truck 3", { delay: 42 });
await sleep(700);
const tSend = Date.now();
await p.keyboard.press("Enter");
// live counter on stage 1 until the trace arrives
const got = await (async () => { while (Date.now() - tSend < 20000) {
  const tr = await X(() => window.X.traces()[0] || null);
  if (tr) return tr;
  await X((t) => { const b = document.querySelector("#xpipe div b"); if (b) b.textContent = (t / 1000).toFixed(1) + " s"; }, Date.now() - tSend);
  await sleep(90);
} return null; })();
if (!got) { console.log("no trace arrived"); await rec.stop(); await b.close(); process.exit(1); }
console.log("command trace", JSON.stringify(got));
const full = (tr, upto, moveNote) => X((tr, upto, moveNote) => { const X = window.X, c = (i) => (i < upto ? "done" : i === upto ? "on" : "");
  X.pipe([
    { name: "1  Understand", value: tr.understand_ms == null ? "skipped" : X.ms(tr.understand_ms), note: tr.understand_ms == null ? "no sentence to read" : "language model reads it", cls: tr.understand_ms == null ? "skip" : c(0) },
    { name: "2  Assign", value: upto >= 1 ? X.ms(tr.assign_ms) : "", note: "OR-Tools: who carries what", cls: c(1) },
    { name: "3  Routes", value: upto >= 2 ? X.ms(Math.max(1, tr.routes_ms)) : "", note: "A* path per forklift", cls: c(2) },
    { name: "4  Deploy", value: upto >= 3 ? tr.orders + " orders" : "", note: "orders sent over MQTT", cls: c(3) },
    { name: "5  Move", value: upto >= 4 ? moveNote : "", note: "forklifts start driving", cls: c(4) }]); }, tr, upto, moveNote);
await full(got, 0);
await X(() => window.X.markEl("#xpipe div:nth-child(1)", "", "below", 2));
await cap("Step 1 of 5: Understand", `Understood in ${(got.understand_ms / 1000).toFixed(1)} seconds`,
  "That wait was the language model reading the sentence. Planning has <em>not started yet</em>. OR-Tools only begins once the order is understood.");
await sleep(8000);
await X(() => window.X.clear());

// ---------------------------------------------------------------- scene 3: OR-Tools
await full(got, 1);
await X(() => { document.querySelector('[data-tab="activity"]').click(); });
await sleep(400);
await X(() => { const r = window.X.row("Plan solved"); if (r) r.scrollIntoView({ block: "center" }); window.X.zoom(".side", 1.55); });
await sleep(1500);
await X(() => { const X = window.X; X.markEl(X.row("Plan solved"), "OR-Tools started and finished here"); });
await cap("Step 2 of 5: Assign", `OR-Tools finished in ${Math.round(got.assign_ms)} milliseconds`,
  `${got.tasks} pallets over ${got.vehicles} forklifts can be arranged in about <em>${got.options.replace("x 10^", "× 10^")}</em> ways. It does not try them all. It builds one sensible plan, improves it by swapping pallets between forklifts, and <em>stops when its 90 ms search budget runs out</em>, keeping the best plan so far.`);
await sleep(12500);
await cap("Step 2 of 5: Assign", "What OR-Tools decided, and what it did not",
  "It decided <em>who carries which pallet, in which order</em>. It does not choose the path through the aisles. That is the next step.");
await sleep(8000);
await X(() => window.X.clear());

// ---------------------------------------------------------------- scene 4: routes + deploy
await full(got, 3);
await X(() => { const r = window.X.row("order(s) sent"); if (r) r.scrollIntoView({ block: "center" }); });
await sleep(700);
await X(() => { const X = window.X; X.markEl(X.row("order(s) sent"), "This is the moment the agent deploys"); });
await cap("Steps 3 and 4 of 5: Routes, then deploy", `Paths in ${Math.max(1, Math.round(got.routes_ms))} ms, then ${got.orders} orders go out`,
  "A path-finder (space-time A*) gives each forklift a route that avoids the others. Then the Orchestrator <em>sends one order per forklift over MQTT</em>. Deciding is over.");
await sleep(11000);
await X(() => { window.X.clear(); window.X.zoom(null); });
await sleep(1300);

// ---------------------------------------------------------------- scene 5: map still frozen
const info = await X(() => { const s = window.X.snap();
  return { robots: s.world.robots.map((r) => r.pos), slots: s.fleet.tasks.filter((t) => t.robot).slice(0, 1).map((t) => t.slot), time: s.fleet.time,
           routeEnd: s.fleet.robots.filter((r) => r.route && r.route.length > 1).map((r) => r.route[r.route.length - 1]) }; });
await X(() => document.querySelector('[data-tab="chat"]').click());
await X((c) => window.X.fly(c, 17, 1600), [info.robots[1][0] - 4, info.robots[1][1]]);
await sleep(300);
await X((info) => { const X = window.X; info.robots.forEach((c, i) => X.markCell(c, i === 0 ? "Still parked: nothing has moved" : "", 110));
  X.markEl("#clock", "Clock has not advanced", "below", 4); }, info);
await cap("Look at the map", "The whole plan exists before a single wheel turns",
  "The dashed lines are the finished routes. The coloured racks are the pallets each forklift will fetch. <em>OR-Tools is already done</em>, and the forklifts are still parked.");
await sleep(11000);
await X(() => window.X.clear());

// ---------------------------------------------------------------- scene 6: resume
await cap("Step 5 of 5: Move", "Now we let the clock run",
  "From here on you are watching forklifts <em>carry out</em> the plan. This is not OR-Tools thinking. That ended before they left their parking spots.");
await sleep(3500);
await X(() => { window.X.paused(false); window.X.api({ type: "control", action: "resume" }); });
await full(got, 4, "next tick");
await sleep(2500);
await X(() => window.X.fly(null, 0, 2200));
await sleep(9000);
await X(() => window.X.pipe(null));

// ---------------------------------------------------------------- scene 7: a surprise, no sentence
await cap("Second case: a surprise", "Nobody types anything this time",
  "Someone leaves a pallet in an aisle. FleetMind is <em>not told</em>. It can only find out when a forklift's sensor reports it.");
await sleep(2500);
const blk = await X(() => window.X.api({ type: "event", kind: "block_route" }));
console.log("block", JSON.stringify(blk));
if (blk.ok) {
  const before = await X(() => window.X.traces().length);
  await X((c) => window.X.fly(c, 15, 1500), blk.cell);
  await sleep(1700);
  await X((c) => window.X.markCell(c, "Obstacle: FleetMind does not know yet", 100), blk.cell);
  const found = await waitFor((c) => window.X.snap().fleet.known_obstacles.some((o) => o[0] === c[0] && o[1] === c[1]), 45000, blk.cell);
  await X(() => window.X.api({ type: "control", action: "pause" }));
  await X(() => { window.X.paused(true); window.X.clear(); });
  await sleep(500);
  const tr2 = await X((n) => window.X.traces().slice(n).find((t) => t.trigger === "incident") || null, before);
  console.log("found", found, "incident trace", JSON.stringify(tr2));
  await X((c) => window.X.markCell(c, "Found by a forklift's sensor", 100), blk.cell);
  if (tr2) {
    await full(tr2, 3);
    const total = (tr2.assign_ms || 0) + tr2.routes_ms;
    await cap("Paused at the moment it was found", `Re-planned in ${Math.round(total)} milliseconds, with no human`,
      `The Monitor agent raised the alarm. No sentence means <em>no language model</em>, so step 1 is skipped. ${tr2.assign_ms != null ? `OR-Tools re-assigned the work in ${Math.round(tr2.assign_ms)} ms, ` : ""}new routes took ${Math.max(1, Math.round(tr2.routes_ms))} ms, and ${tr2.orders} new order${tr2.orders === 1 ? " was" : "s were"} already sent before we could pause.`);
  } else {
    await cap("Paused at the moment it was found", "The fleet has already been re-routed",
      "The Monitor agent raised the alarm and new routes went out with no sentence and no language model.");
  }
  await sleep(13000);
  await X(() => { window.X.clear(); window.X.paused(false); window.X.api({ type: "control", action: "resume" }); });
  await cap("Back to work", "The forklifts drive round it",
    "Again, what you see moving is the <em>result</em> of a decision that took about a tenth of a second.");
  await sleep(2000);
  await X(() => window.X.fly(null, 0, 2200));
  await sleep(8000);
  await X(() => window.X.pipe(null));

  // -------------------------------------------------------------- summary
  await X(() => window.X.api({ type: "control", action: "pause" }));
  await cap("", "", "");
  await X((a, b2) => { const X = window.X;
    X.card(`<h1>So, <em>when</em> does each thing finish?</h1>
    <table>
      <tr><th>1  Understand</th><td class="n">${X.ms(a.understand_ms)}</td><td>The language model reads the sentence. The only slow step, and only when a person speaks.</td></tr>
      <tr><th>2  Assign</th><td class="n">${X.ms(a.assign_ms)}</td><td>OR-Tools picks who carries what. The search is capped at 90 ms; it never tries every option.</td></tr>
      <tr><th>3  Routes</th><td class="n">${X.ms(Math.max(1, a.routes_ms))}</td><td>A* finds a path per forklift that avoids the others.</td></tr>
      <tr><th>4  Deploy</th><td class="n">instant</td><td>Orders go out over MQTT. Deciding is finished here.</td></tr>
      <tr><th>5  Move</th><td class="n">minutes</td><td>Forklifts drive. Everything you watch on the map is this step.</td></tr>
    </table>
    <p style="margin-top:18px">A surprise skips step 1${b2 ? `: this one was re-planned in <b style="color:#f2b705">${Math.round((b2.assign_ms || 0) + b2.routes_ms)} ms</b>` : ""}. These are the times measured in this recording.</p>`); }, got, tr2);
  await sleep(14000);
}
await rec.stop();
await X(() => window.X.api({ type: "control", action: "resume" }));
console.log(errs.length ? errs.join("\n") : "no page errors");
await b.close();
