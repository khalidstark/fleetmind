import { MapView } from "./render.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

const view = new MapView($("map"));
// Only touch the DOM when the markup really changed, so clicks are never lost to a redraw.
const lastHtml = {};
function setHtml(id, html) { if (lastHtml[id] !== html) { lastHtml[id] = html; $(id).innerHTML = html; } }
const st = { init: null, snap: null, ws: null, timeline: [], bus: [], generation: 0, waiting: 0, demo: null };

// ------------------------------------------------------------------ connection
function connect() {
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  st.ws = ws;
  ws.onmessage = (e) => onMessage(JSON.parse(e.data));
  ws.onclose = () => { $("siteDesc").textContent = "Connection lost. Reconnecting…"; setTimeout(connect, 800); };
}
function send(msg) { if (st.ws && st.ws.readyState === 1) st.ws.send(JSON.stringify(msg)); }

function onMessage(m) {
  if (m.type === "ack") return onAck(m);
  if (m.type !== "state") return;
  if (m.init) applyInit(m.init);
  if (m.grid) view.setGrid(m.grid);
  st.snap = m;
  view.update(m, m.tick_ms);
  if (m.chat.length) addChat(m.chat);
  if (m.timeline.length) addTimeline(m.timeline);
  if (m.messages.length) addBus(m.messages);
  $("busCount").textContent = m.bus_count.toLocaleString();
  renderTop(m); renderTrucks(m.fleet); renderFleet(m); renderKpis(m.fleet.kpi);
}

function onAck(m) {
  if (m.for === "event" && m.kind === "urgent_order") return;
  if (m.for === "event" && m.ok === false) flashHint("Nothing to do that to right now. Give the forklifts a job first.");
  if (m.for === "event" && m.kind === "block_route" && m.ok) flashHint(`Obstacle dropped${m.aisle ? " in " + m.aisle : ""}. FleetMind has not been told.`);
  if (m.for === "edit" && m.ok === false) flashHint("That square cannot be changed.");
}

function applyInit(init) {
  st.init = init; st.generation = init.generation;
  st.timeline = []; st.bus = [];
  $("chatLog").innerHTML = ""; $("activity").innerHTML = ""; $("bus").innerHTML = "";
  view.setLayout(init);
  $("siteDesc").textContent = init.description;
  const sel = $("layoutSel");
  sel.innerHTML = init.layouts.map((l) => `<option value="${l.id}" ${l.id === init.id ? "selected" : ""}>${esc(l.name)}</option>`).join("");
  const bus = $("busBadge"), llm = $("llmBadge");
  const mqtt = init.bus.startsWith("MQTT");
  bus.textContent = mqtt ? "Messages: MQTT broker" : "Messages: in-process bus";
  bus.className = "badge " + (mqtt ? "good" : "warn"); bus.title = init.bus;
  const model = init.llm_mode !== "rules";
  llm.textContent = "Language: " + ({ muse: "Muse Spark", claude: "Claude" }[init.llm_mode] || "rule parser");
  llm.className = "badge " + (model ? "good" : "warn");
  llm.title = model ? init.llm : "No API key found, so commands are parsed by built-in rules. Set MODEL_API_KEY (Muse) or ANTHROPIC_API_KEY (Claude).";
  $("chips").innerHTML = (init.scenario.commands || []).map((c) => `<button type="button">${esc(c)}</button>`).join("");
}

// ------------------------------------------------------------------ top bar
function renderTop(m) {
  $("clock").textContent = m.fleet.time;
  $("pauseBtn").textContent = m.running ? "Pause" : "Resume";
  $("pauseBtn").classList.toggle("on", !m.running);
  document.querySelectorAll(".speed").forEach((b) => b.classList.toggle("on", Number(b.dataset.speed) === m.speed));
}

// ------------------------------------------------------------------ dock board
function renderTrucks(fleet) {
  const active = fleet.trucks.filter((t) => t.needed > 0 && t.loaded < t.needed && !t.hold);
  setHtml("trucks", fleet.trucks.map((t) => {
    const pips = Array.from({ length: t.needed }, (_, i) => `<i class="pip ${i < t.loaded ? "full" : ""}"></i>`).join("");
    const done = t.needed > 0 && t.loaded >= t.needed;
    let tags = "";
    if (done) tags += `<span class="tag done">loaded</span>`;
    else if (t.hold) tags += `<span class="tag hold">on hold</span>`;
    else if (active[0] && active[0].id === t.id && active.length > 1) tags += `<span class="tag first">first</span>`;
    if (t.late && !done) tags += `<span class="tag late">late</span>`;
    if (t.at_risk) tags += `<span class="tag risk">will miss ${t.departs}</span>`;
    let note;
    if (!t.needed) note = "Nothing ordered";
    else if (done) note = `All ${t.needed} pallets on board at <b>${t.done || ""}</b>`;
    else if (t.eta) note = `<b>${t.loaded}/${t.needed}</b> loaded, ready by <b>${t.eta}</b>`;
    else note = `<b>${t.loaded}/${t.needed}</b> loaded, waiting for a forklift`;
    return `<div class="truck"><div class="truck-head"><span class="truck-prio" title="Loading order">${t.priority}</span>
      <span class="truck-name">${esc(t.id)}</span><span class="truck-dep">departs ${t.departs}</span></div>
      ${tags ? `<div class="tags">${tags}</div>` : ""}
      <div class="pips">${pips}</div><div class="truck-note">${note}</div></div>`;
  }).join(""));
}

// ------------------------------------------------------------------ fleet cards
const STATUS = { idle: "idle", moving: "driving", loading: "picking up", unloading: "dropping", charging: "charging",
  blocked: "blocked", error: "broken down", offline: "no signal", paused: "paused" };

function renderFleet(m) {
  const truth = Object.fromEntries(m.world.robots.map((r) => [r.id, r]));
  const tasks = Object.fromEntries(m.fleet.tasks.map((t) => [t.id, t]));
  setHtml("fleet", m.fleet.robots.map((f) => {
    const w = truth[f.id] || {};
    const status = !f.online ? "offline" : w.status || f.status;
    let job = "Parked";
    const t = tasks[f.task];
    if (!f.online) job = "Not reporting. Tasks paused.";
    else if (f.broken) job = "Needs a technician";
    else if (f.load) job = `Carrying a pallet to ${f.load.truck}`;
    else if (status === "charging") job = "On the charger";
    else if (f.wants_charge) job = "Heading to a charger";
    else if (t) job = `Shelf ${t.shelf} to ${t.truck}` + (f.queue.length > 1 ? `, ${f.queue.length - 1} more queued` : "");
    else if (f.purpose === "home") job = "Returning to parking";
    const sel = view.selected === f.id;
    const b = Math.round(w.battery ?? f.battery);
    return `<div class="robot ${sel ? "sel" : ""}" data-id="${f.id}">
      <div class="robot-head"><span class="dot" style="background:${view.colours[f.id] || "#ccc"}">${esc(f.name.split(" ").pop())}</span>
        <span class="robot-name">${esc(f.name)}</span><span class="robot-status ${status}">${STATUS[status] || status}</span></div>
      <div class="robot-job">${esc(job)}</div>
      <div class="batt"><div class="batt-bar"><i class="${b < 25 ? "low" : ""}" style="width:${b}%"></i></div>${b}%</div>
      <div class="robot-actions">
        <button data-ev="${w.broken ? "repair" : "breakdown"}">${w.broken ? "Repair" : "Break down"}</button>
        <button data-ev="${w.offline ? "reconnect" : "disconnect"}">${w.offline ? "Reconnect" : "Cut connection"}</button>
        <button data-ev="drain">Drain battery</button>
      </div></div>`;
  }).join(""));
}

$("fleet").addEventListener("mousedown", (e) => {
  const card = e.target.closest(".robot"); if (!card) return;
  const ev = e.target.closest("button[data-ev]");
  if (ev) { send({ type: "event", kind: ev.dataset.ev, robot: card.dataset.id }); return; }
  view.selected = view.selected === card.dataset.id ? null : card.dataset.id;
  if (st.snap) renderFleet(st.snap);
});

function renderKpis(k) {
  const items = [[k.delivered, "pallets loaded"], [k.replans, "plans made"], [k.auto_resolved, "surprises handled, no human"],
    [k.plan_ms + " ms", "average time to plan"], [k.utilisation + "%", "forklift time in use"], [k.open, "pallets still to move"]];
  setHtml("kpis", items.map(([v, l]) => `<div class="kpi"><b>${v}</b><span>${l}</span></div>`).join(""));
}

// ------------------------------------------------------------------ chat
function addChat(list) {
  const log = $("chatLog");
  log.querySelectorAll(".thinking").forEach((n) => n.remove());
  for (const m of list) {
    if (m.role === "supervisor") st.waiting = Math.max(0, st.waiting);
    else st.waiting = 0;
    const div = document.createElement("div");
    div.className = `msg ${m.role} ${m.kind}`;
    div.innerHTML = `<time>${m.role === "supervisor" ? "You" : "FleetMind"}, ${m.time}</time>${esc(m.text)}`;
    log.appendChild(div);
  }
  const last = list[list.length - 1];
  if (last.role === "supervisor") {
    const t = document.createElement("div"); t.className = "msg thinking"; t.textContent = "FleetMind is working on it…";
    log.appendChild(t);
  }
  log.scrollTop = log.scrollHeight;
}
function say(text) { text = text.trim(); if (text) send({ type: "command", text }); }
$("chatForm").addEventListener("submit", (e) => { e.preventDefault(); say($("chatInput").value); $("chatInput").value = ""; });
$("chips").addEventListener("click", (e) => { if (e.target.tagName === "BUTTON") say(e.target.textContent); });

// ------------------------------------------------------------------ activity + loop strip
const STEP_OF = (e, incidentRun) => {
  if (e.agent === "command") return "understand";
  if (e.agent === "monitor") return "watch";
  if (e.agent === "planner") return e.title.startsWith("Plan solved") ? (incidentRun ? "replan" : "plan") : (e.title.includes("rerouted") ? "replan" : "act");
  if (e.agent === "orchestrator") return e.title.includes("order(s) sent") ? "act" : e.title.startsWith("Monitor") ? "replan" : null;
  return null;
};
const incidentRuns = new Set();
function light(step) {
  const li = document.querySelector(`.loop li[data-step="${step}"]`); if (!li) return;
  li.classList.add("lit"); clearTimeout(li._t); li._t = setTimeout(() => li.classList.remove("lit"), 900);
}
let lastRun = null;
function addTimeline(list) {
  const box = $("activity"), stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 30;
  const showRoutine = $("showRoutine").checked;
  let delay = 0;
  for (const e of list) {
    st.timeline.push(e);
    if (e.agent === "monitor" && e.run) incidentRuns.add(e.run);
    const step = STEP_OF(e, incidentRuns.has(e.run));
    if (step && e.level !== "routine") { setTimeout(() => light(step), delay); delay += 230; }
    const row = document.createElement("div");
    row.className = `act ${e.level}` + (e.run && e.run !== lastRun ? " runstart" : "");
    if (e.run) lastRun = e.run;
    if (e.level === "routine" && !showRoutine) row.hidden = true;
    row.innerHTML = `<time>${e.time}</time><span class="who ${e.agent}">${e.agent[0].toUpperCase() + e.agent.slice(1)}</span>
      <span><span class="act-title">${esc(e.title)}</span><span class="act-detail">${esc(e.detail)}</span>${
        e.data && e.data.intents ? `<span class="act-detail"><code>${esc(JSON.stringify(e.data.intents.length === 1 ? e.data.intents[0] : e.data.intents))}</code></span>` : ""}</span>`;
    box.appendChild(row);
  }
  while (box.children.length > 400) box.firstChild.remove();
  if (stick) box.scrollTop = box.scrollHeight;
}
$("showRoutine").addEventListener("change", (e) => {
  document.querySelectorAll(".act.routine").forEach((r) => (r.hidden = !e.target.checked));
});

// ------------------------------------------------------------------ bus inspector
function summarise(m) {
  const p = m.payload, kind = m.topic.split("/").pop();
  if (kind === "state") return `at (${p.position}) ${p.status}, battery ${p.battery}%` + (p.load ? `, carrying for ${p.load.truck}` : "")
    + (p.obstacle ? `, obstacle at (${p.obstacle})` : "") + (p.events.length ? `, events: ${p.events.map((e) => e.type).join(", ")}` : "");
  if (kind === "order") {
    const acts = p.nodes.flatMap((n) => n.actions.map((a) => a.type));
    return `${p.orderId}: ${p.nodes.length} waypoints, actions: ${acts.join(", ") || "none"}`;
  }
  if (kind === "connection") return p.connectionState;
  if (kind === "instantActions") return p.actions.map((a) => a.type).join(", ");
  return JSON.stringify(p);
}
function addBus(list) {
  const box = $("bus"), stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 30;
  const showState = $("showState").checked;
  for (const m of list) {
    const kind = m.topic.split("/").pop();
    const quiet = kind === "state" && !m.payload.events.length && m.payload.status !== "blocked" && m.payload.status !== "error";
    const down = kind === "order" || kind === "instantActions";
    const row = document.createElement("div");
    row.className = `busrow ${down ? "down" : "up"}` + (quiet ? " quiet" : "");
    if (quiet && !showState) row.hidden = true;
    row._payload = m.payload;
    row.innerHTML = `<span class="dir">${down ? "to robot" : m.topic.includes("/site/") ? "site" : "from robot"}</span><span class="topic">${esc(m.topic)}</span><span class="sum">${esc(summarise(m))}</span>`;
    box.appendChild(row);
  }
  while (box.children.length > 500) box.firstChild.remove();
  if (stick) box.scrollTop = box.scrollHeight;
}
$("bus").addEventListener("click", (e) => {
  const row = e.target.closest(".busrow"); if (!row) return;
  const pre = row.querySelector("pre");
  if (pre) pre.remove();
  else { const p = document.createElement("pre"); p.textContent = JSON.stringify(row._payload, null, 1); row.appendChild(p); }
});
$("showState").addEventListener("change", (e) => {
  document.querySelectorAll(".busrow.quiet").forEach((r) => (r.hidden = !e.target.checked));
});
document.querySelectorAll(".tab").forEach((tab) => tab.addEventListener("click", () => {
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("on", t === tab));
  const bus = tab.dataset.tab === "bus";
  $("bus").hidden = !bus; $("activity").hidden = bus;
  $("stateWrap").hidden = !bus; $("routineWrap").hidden = bus;
  const box = bus ? $("bus") : $("activity"); box.scrollTop = box.scrollHeight;
}));

// ------------------------------------------------------------------ controls
$("pauseBtn").addEventListener("click", () => send({ type: "control", action: st.snap && st.snap.running ? "pause" : "resume" }));
document.querySelectorAll(".speed").forEach((b) => b.addEventListener("click", () => send({ type: "control", action: "speed", value: Number(b.dataset.speed) })));
$("resetBtn").addEventListener("click", () => { stopDemo(); send({ type: "control", action: "reset" }); });
$("layoutSel").addEventListener("change", (e) => { stopDemo(); send({ type: "control", action: "layout", value: e.target.value }); });

function busyRobot(pred = () => true) {
  if (!st.snap) return null;
  const truth = Object.fromEntries(st.snap.world.robots.map((r) => [r.id, r]));
  if (view.selected && pred(truth[view.selected])) return view.selected;
  const ok = st.snap.fleet.robots.filter((f) => f.online && !f.broken && pred(truth[f.id]));
  const pick = ok.find((f) => f.task && !f.load) || ok.find((f) => f.task) || ok[0];
  return pick ? pick.id : null;
}
function robotEvent(kind, pred) {
  const id = busyRobot(pred);
  if (!id) return flashHint("No forklift available for that.");
  send({ type: "event", kind, robot: id });
}
$("evBlock").addEventListener("click", () => send({ type: "event", kind: "block_route" }));
$("evUrgent").addEventListener("click", () => send({ type: "event", kind: "urgent_order" }));
$("usesBtn").addEventListener("click", () => { $("uses").hidden = !$("uses").hidden; });
$("usesClose").addEventListener("click", () => { $("uses").hidden = true; });

// voice: the supervisor can speak instead of typing (browser speech recognition, where available)
const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
if (Speech) {
  const mic = $("micBtn"); mic.hidden = false;
  let rec = null;
  mic.addEventListener("click", () => {
    if (rec) { rec.stop(); return; }
    rec = new Speech(); rec.lang = "en-US"; rec.interimResults = true;
    mic.classList.add("on"); mic.textContent = "Listening";
    rec.onresult = (e) => {
      const text = [...e.results].map((r) => r[0].transcript).join(" ");
      $("chatInput").value = text;
      if (e.results[e.results.length - 1].isFinal) { say(text); $("chatInput").value = ""; }
    };
    rec.onerror = (e) => flashHint(e.error === "not-allowed" ? "Microphone access was refused." : "Could not hear that. Try again.");
    rec.onend = () => { rec = null; mic.classList.remove("on"); mic.textContent = "Speak"; };
    rec.start();
  });
}
$("evBreak").addEventListener("click", () => robotEvent("breakdown", (r) => !r.broken));
$("evSilent").addEventListener("click", () => robotEvent("disconnect", (r) => !r.offline));
$("evDrain").addEventListener("click", () => robotEvent("drain", (r) => r.battery > 25 && r.status !== "charging"));
$("evClear").addEventListener("click", () => {
  if (!st.snap) return;
  send({ type: "event", kind: "clear_obstacles" });
  for (const r of st.snap.world.robots) {
    if (r.broken) send({ type: "event", kind: "repair", robot: r.id });
    if (r.offline) send({ type: "event", kind: "reconnect", robot: r.id });
  }
});

document.querySelectorAll(".tool").forEach((b) => b.addEventListener("click", () => {
  document.querySelectorAll(".tool").forEach((t) => t.classList.toggle("on", t === b));
  view.tool = b.dataset.tool;
  $("map").style.cursor = view.tool === "select" ? "default" : "crosshair";
}));

let hintTimer;
function flashHint(text) {
  const h = $("hint"); h.textContent = text; h.classList.add("show");
  clearTimeout(hintTimer); hintTimer = setTimeout(() => h.classList.remove("show"), 3200);
}

const canvas = $("map");
const cellOf = (e) => { const r = canvas.getBoundingClientRect(); return view.cellAt(e.clientX - r.left, e.clientY - r.top); };
canvas.addEventListener("mousemove", (e) => { view.hover = cellOf(e); });
canvas.addEventListener("mouseleave", () => { view.hover = null; });
let painting = false, painted = new Set();
function applyTool(cell) {
  if (!cell) return;
  const key = cell.join(",");
  if (painted.has(key)) return; painted.add(key);
  if (view.tool === "select") {
    const r = view.robotAt(cell);
    view.selected = r ? (view.selected === r.id ? null : r.id) : null;
    if (st.snap) renderFleet(st.snap);
  } else if (view.tool === "obstacle") send({ type: "event", kind: "toggle_obstacle", cell });
  else send({ type: "edit", cell, kind: view.tool });
}
canvas.addEventListener("mousedown", (e) => { painting = true; painted = new Set(); applyTool(cellOf(e)); });
canvas.addEventListener("mousemove", (e) => { if (painting && view.tool !== "select" && view.tool !== "obstacle") applyTool(cellOf(e)); });
window.addEventListener("mouseup", () => { painting = false; });

// ------------------------------------------------------------------ guided demo
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function caption(step, text) {
  const c = $("caption");
  if (!text) { c.hidden = true; return; }
  c.hidden = false; c.innerHTML = `<small>Guided demo, step ${step} of 6</small>${esc(text)}`;
}
async function until(pred, maxMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) { if (st.snap && pred(st.snap)) return true; await sleep(150); }
  return false;
}
function stopDemo() {
  if (st.demo) st.demo.cancelled = true;
  st.demo = null; caption(0, ""); $("demoBtn").textContent = "Play guided demo";
}
async function runDemo() {
  const me = { cancelled: false }; st.demo = me; $("uses").hidden = true;
  const alive = () => !me.cancelled;
  const pause = async (ms) => { await sleep(ms); return alive(); };
  $("demoBtn").textContent = "Stop demo";
  send({ type: "control", action: "layout", value: "crossdock" });
  await until((s) => s.fleet.tick < 3 && st.init && st.init.id === "crossdock", 4000);
  send({ type: "control", action: "speed", value: 1 });
  caption(1, "The supervisor types two orders in plain English. No routing software, no engineer.");
  if (!(await pause(2000))) return;
  say("Move 8 pallets from shelf A to Truck 2 with 2 forklifts");
  if (!(await pause(2400))) return;
  say("Load 5 pallets from shelf H onto Truck 3");
  await until((s) => s.fleet.kpi.delivered >= 1, 25000);
  if (!alive()) return;
  caption(2, "Plans change: Truck 2's driver is stuck in traffic. One sentence re-plans the whole fleet.");
  if (!(await pause(1800))) return;
  say("Truck 2 is late, prioritize Truck 3");
  if (!(await pause(7000))) return;
  caption(3, "Someone leaves a pallet in an aisle. Nobody tells FleetMind. Watch a forklift find it and the plan change.");
  if (!(await pause(1200))) return;
  send({ type: "event", kind: "block_route" });
  const before = st.snap.fleet.known_obstacles.length;
  await until((s) => s.fleet.known_obstacles.length > before, 20000);
  if (!(await pause(6000))) return;
  caption(4, "A forklift breaks down mid-shift. Its pallets are shared out and the others drive around it.");
  if (!(await pause(1200))) return;
  const victim = busyRobot((r) => !r.broken && !r.load) || busyRobot((r) => !r.broken);
  if (victim) send({ type: "event", kind: "breakdown", robot: victim });
  if (!(await pause(8000))) return;
  caption(5, "The supervisor can simply ask.");
  if (!(await pause(800))) return;
  say("When will Truck 3 be ready?");
  if (!(await pause(8000))) return;
  caption(6, "A completely different warehouse: only the map file changes. Same agents, no code changes.");
  if (!(await pause(2200))) return;
  send({ type: "control", action: "layout", value: "megahub" });
  await until(() => st.init && st.init.id === "megahub", 4000);
  if (!(await pause(1500))) return;
  for (const c of st.init.scenario.commands.slice(0, 3)) { say(c); if (!(await pause(1600))) return; }
  if (!(await pause(9000))) return;
  say(st.init.scenario.commands[3]);
  if (!(await pause(5000))) return;
  send({ type: "event", kind: "block_route" });
  if (!(await pause(14000))) return;
  if (alive()) { stopDemo(); $("uses").hidden = false; }
}
$("demoBtn").addEventListener("click", () => (st.demo ? stopDemo() : runDemo()));

connect();
