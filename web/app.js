// FleetMind control room: wiring. The parts live in web/ui/*.js; this file owns the views,
// the socket, the controls and the states of the whole page (offline, connecting, end of shift).
// Where things stand is the workspace's business (ui/workspace.js).
import { MapView } from "./render.js";
import { app, schedule, renderer } from "./ui/core.js";
import { $, esc, setText } from "./ui/util.js";
import { initTheme } from "./ui/theme.js";
import { initMenus, closeMenus } from "./ui/menus.js";
import { startConnection } from "./ui/conn.js";
import { focusTruck, truckInfo } from "./ui/fleet.js";
import { resetLoop } from "./ui/status.js";
import { say, addChat, clearChat } from "./ui/chat.js";
import { addTimeline, clearTimeline } from "./ui/trace.js";
import { addBus, clearBus, setBusCount, setBusRobots } from "./ui/bus.js";
import { onAlerts, resetAlerts, reseed } from "./ui/alerts.js";
import { initWorkspace, openPanel, togglePanel, resetWorkspace, setFloor, floorMode, shown, rectOf, wsClass, PANELS } from "./ui/workspace.js";
import { briefingLive, briefingState, frontAlert, inSight, ringOn3d, setMode, getMode, MODES } from "./ui/briefing.js";
import { logsState } from "./ui/logs.js";
import "./ui/solver.js";
import "./ui/edges.js";
import { setPaletteSource, openDialog } from "./ui/keys.js";
import { stopDemo, runDemo } from "./ui/demo.js";

const params = new URLSearchParams(location.search);
if (params.has("mock")) { const { installMock } = await import("./ui/mock.js"); installMock(app); }

// ------------------------------------------------------------------ views
// Two views of the same data, equal choices: 3D, a 2D top view, or both side by side.
app.views["2d"] = new MapView($("map"));
try {
  const { MapView3D } = await import("./render3d.js");
  const v = app.views["3d"] = new MapView3D($("map3d"));
  // a hidden window has no size to measure
  const resize = v.resize.bind(v); v.resize = (f) => { if (!$("p-floor3d").hidden) resize(f); };
} catch (err) { console.warn("3D view unavailable, using 2D:", err); $("floorSeg").querySelector('[data-floor="3d"]').disabled = $("floorSeg").querySelector('[data-floor="both"]').disabled = true; }
app.view = app.views["3d"] || app.views["2d"];
window.fleetmindViews = app.views; window.fleetmindState = () => app.st; window.fleetmindApp = app;   // handy from the browser console
app.debug = { brief: briefingState, logs: logsState };

app.select = (id) => {
  app.eachView((v) => (v.selected = id));
  if (!id && app.st.following) { app.st.following = null; app.views["3d"]?.follow?.(null); }
  schedule("fleet");
};
// which floor views are on screen decides which of them run
let wasOn = {};
function syncViews() {
  const on = { "3d": shown("floor3d"), "2d": shown("floor2d") };
  for (const [k, v] of Object.entries(app.views)) if (on[k] !== wasOn[k]) v.activate(on[k]);
  if (on["3d"] || on["2d"]) app.view = app.views[on["3d"] ? "3d" : "2d"];
  wasOn = on;
  truckWords();
  const mode = floorMode(), seg = $("floorSeg"), line = seg.querySelector(".line");
  for (const b of seg.querySelectorAll("button")) { const is = b.dataset.floor === mode; b.classList.toggle("on", is); b.setAttribute("aria-pressed", String(is)); if (is) { line.style.width = b.offsetWidth - 20 + "px"; line.style.transform = `translateX(${b.offsetLeft + 10}px)`; } }
  line.style.opacity = mode ? 1 : 0;
  placeLayer(); schedule("fleet");
}
// the Trucks panel owns the figures: the floor repeats them only while that panel is out of sight
const truckWords = () => { const on = !inSight("trucks"); app.eachView((v) => v.setTruckWords(on)); };
app.on("ws-moved", truckWords); app.on("brief", truckWords);
// What there is to know about the site stands behind one link in the floor's head: its size and the measure lines, where the
// drawing comes from, how to move the view. It opens by itself for the first seconds, then steps back.
let noteTimer = 0;
const aboutOpen = () => { const n = $("sourceNote"); return !n.classList.contains("gone") && n.checkVisibility(); };
function showAbout(on, asked = true) {
  const note = $("sourceNote"); clearTimeout(noteTimer); if (note.hidden || (!asked && $("floorLayer").classList.contains("tight"))) on = false;
  note.classList.toggle("gone", !on); note.classList.toggle("asked", on && asked);
  for (const b of document.querySelectorAll("[data-about]")) b.setAttribute("aria-expanded", String(on));
  app.eachView((v) => v.setDims?.(on)); app.emit("about", on);
  if (on && !asked) noteTimer = setTimeout(() => showAbout(false), 9000);
}
app.on("brief", (f) => { if (f?.kind === "problem" && aboutOpen() && !$("sourceNote").classList.contains("asked")) showAbout(false); });      // a problem needs the room more
for (const b of document.querySelectorAll("[data-about]")) b.addEventListener("click", () => showAbout(!aboutOpen()));
// captions, the source note and the card stand on whichever floor view is on screen
function placeLayer() {
  const r = rectOf("floor3d") || rectOf("floor2d"), l = $("floorLayer");
  l.style.cssText = r ? `left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px` : "inset:0";
  l.classList.toggle("tight", !r || r.w < 560 || r.h < 260);
  $("floorLayer").classList.toggle("no3d", !shown("floor3d"));      // the bars are drawn in 3D only
  document.body.classList.toggle("both3d2d", floorMode() === "both");      // one link is enough for the two floors
}
app.on("ws", syncViews);
app.on("ws-moved", () => { placeLayer(); const v = app.views["3d"]; if (v && shown("floor3d") && !document.querySelector(".resizing-x, .resizing-y")) v.resize(); });
app.toggleView = () => { if (app.views["3d"]) setFloor(floorMode() === "3d" ? "2d" : "3d"); };
app.showBoth = () => setFloor(floorMode() === "both" ? "3d" : "both");
$("floorSeg").addEventListener("click", (e) => { const b = e.target.closest("[data-floor]"); if (b) setFloor(b.dataset.floor); });
$("camSeg").addEventListener("click", (e) => { const b = e.target.closest("[data-cam]"); if (b) app.views["3d"]?.setCameraPreset?.(b.dataset.cam); });
$("tools-floor2d").addEventListener("click", (e) => { const b = e.target.closest("[data-zoom]"), v = app.views["2d"]; if (!b) return; if (b.dataset.zoom === "fit") v.fit(); else v.zoomAt(b.dataset.zoom === "in" ? 1.3 : 1 / 1.3); });
const v3 = app.views["3d"];
if (v3?.labels) {      // what stands over the floor, for the 3D labels to stay clear of
  v3.labels.over = "#brief, #floatCard > *, .sourcenote:not(.gone), .caption, .hint:not(:empty), .err";
  v3.labels.ringOf = () => { const r = ringOn3d(); if (!r) return null; const o = v3.canvas.getBoundingClientRect(); return [r.left - o.left, r.top - o.top, r.right - o.left, r.bottom - o.top]; };
}
if (v3?.setQuality) {
  $("qualityRow").hidden = false;
  const mark = () => { const q = v3.quality; for (const b of document.querySelectorAll("[data-quality]")) { const on = b.dataset.quality === q; b.classList.toggle("on", on); b.setAttribute("aria-checked", String(on)); } };
  $("qualityRow").addEventListener("click", (e) => { const b = e.target.closest("[data-quality]"); if (b) { v3.setQuality(b.dataset.quality); mark(); } });
  mark(); $("qualityRow").closest(".menu")?.addEventListener("click", mark);  // the view settles its own tier, per warehouse
}

// ------------------------------------------------------------------ messages from the server
function onMessage(m) {
  if (app.mock) m = app.mock.decorate(m);
  if (m.type === "ack") { app.emit("ack", m); onAck(m); return; }
  if (m.type !== "state") return;
  if (m.init) applyInit(m.init);
  if (m.grid) app.eachView((v) => v.setGrid(m.grid));
  const first = !app.st.snap;
  app.st.snap = m;
  app.eachView((v) => v.update(m, m.tick_ms));
  if (first || m.init) { setBusRobots(m.fleet.robots); $("connecting").hidden = true; }
  if (m.chat.length) addChat(m.chat);
  if (m.timeline.length) addTimeline(m.timeline);
  if (m.messages.length) addBus(m.messages);
  setBusCount(m.bus_count); truckWords();
  onAlerts(m);
  schedule("top", "trucks", "fleet", "kpis", "chips", "tray", "stage", "shift", "ready");
  if (first || m.init) briefingLive();
  if (awayPending) { const a = awayPending; awayPending = null; app.emit("reconnected", a); }
}

function onAck(m) {
  const handled = ["command", "alert", "suggestion", "autonomy", "digest"];
  if (m.for === "event") {
    if (m.kind === "urgent_order") return;
    if (m.ok === false) return flashHint(m.error || "Nothing to do that to right now. Give the forklifts a job first.");
    if (m.kind === "block_route") flashHint(`Obstacle dropped${m.aisle ? " in " + m.aisle : ""}. FleetMind has not been told.`);
    return;
  }
  if (m.for === "edit") { if (m.ok === false) flashHint(m.error || "That square cannot be changed."); return; }
  if (m.ok === false && !handled.includes(m.for)) errorToast(m.error || "That did not work.");
}

function applyInit(init) {
  app.st.init = init; app.st.generation = init.generation;
  clearChat(); clearTimeline(); clearBus(); resetLoop(); resetAlerts();
  app.st.focusTruck = null; app.emit("focusTruck", null);
  app.eachView((v) => v.setLayout(init));
  shiftShown = null; $("shiftDone").hidden = true;
  const sel = $("layoutSel");
  sel.innerHTML = init.layouts.map((l) => `<option value="${esc(l.id)}" ${l.id === init.id ? "selected" : ""}>${esc(l.name)}</option>`).join("");
  sel.title = init.description;
  const src = init.source, note = $("sourceNote");
  note.hidden = false;
  const move = `<span class="howto"><br>Drag to turn the view, scroll to zoom</span>`;
  if (!src && !init.size_m) note.innerHTML = esc(init.description) + move;
  if (!src && init.size_m) {
    const drawn = `Drawn site, about ${init.size_m.x} m × ${init.size_m.y} m, at the real site's square size.`;
    note.innerHTML = esc(drawn) + move; sel.title = `${init.description} ${drawn}`;
  }
  if (src) {
    const [bw, bh] = init.scale.building_m;
    note.innerHTML = `Real site, ${bw} m × ${bh} m: racks, aisles and pick rates from <a href="${esc(src.url)}" target="_blank" rel="noopener">`
      + `${esc(src.title)}</a> (${esc(src.licence)}). Doors, chargers and forklifts are added.`
      + `<span class="racklegend"><br>Bar on each rack: never picked <i></i> picked most in 2023</span>` + move;
  }
  showAbout(true, false);
}
app.say = (text) => say(text);

// ------------------------------------------------------------------ connection and offline state
let awayPending = null;
const conn = startConnection({
  onMessage,
  onOpen: ({ away }) => {
    document.body.classList.remove("is-offline");
    $("offline").hidden = true;
    for (const el of document.querySelectorAll("[data-needs-conn]")) el.disabled = false;
    app.eachView((v) => v.setConnected?.(true));
    reseed();
    app.emit("connection", true);
    // ask for "while you were away" once the first state after the reconnect has been drawn
    if (away && app.st.snap) awayPending = { away, tick: app.st.snap.fleet.tick };
  },
  onClose: () => {
    document.body.classList.add("is-offline");
    for (const el of document.querySelectorAll("[data-needs-conn]")) el.disabled = true;
    closeMenus();
    if (app.st.everConnected) $("offline").hidden = false;
    else setText($("connecting").querySelector("b"), "Still trying to reach the warehouse…");
    app.eachView((v) => v.setConnected?.(false));
    app.emit("connection", false);
  },
  onRetryIn: (s) => setText($("offlineText"), s > 0 ? `Reconnecting in ${s} s…` : "Reconnecting…"),
});
$("retryBtn").addEventListener("click", () => conn.retryNow());

// ------------------------------------------------------------------ controls
app.control = (action, value) => {
  const m = app.st.snap; if (!m) return;
  if (action === "toggle") app.send({ type: "control", action: m.running ? "pause" : "resume" });
  else if (action === "speed") app.send({ type: "control", action: "speed", value });
  else app.send({ type: "control", action });
};
$("pauseBtn").addEventListener("click", () => app.control("toggle"));
$("stepBtn").addEventListener("click", () => app.control("step"));
for (const b of document.querySelectorAll(".speed")) b.addEventListener("click", () => app.control("speed", Number(b.dataset.speed)));
$("resetBtn").addEventListener("click", () => { stopDemo(); app.send({ type: "control", action: "reset" }); });
$("layoutSel").addEventListener("change", (e) => { stopDemo(); app.send({ type: "control", action: "layout", value: e.target.value }); });

app.busyRobot = (pred = () => true) => {
  const s = app.st.snap; if (!s) return null;
  const truth = Object.fromEntries(s.world.robots.map((r) => [r.id, r]));
  if (app.view.selected && truth[app.view.selected] && pred(truth[app.view.selected])) return app.view.selected;
  const ok = s.fleet.robots.filter((f) => f.online && !f.broken && truth[f.id] && pred(truth[f.id]));
  const pick = ok.find((f) => f.task && !f.load) || ok.find((f) => f.task) || ok[0];
  return pick ? pick.id : null;
};
function robotEvent(kind, pred) {
  const id = app.busyRobot(pred);
  if (!id) return flashHint("No forklift available for that.");
  app.send({ type: "event", kind, robot: id });
}
const SURPRISES = {
  block: () => app.send({ type: "event", kind: "block_route" }),
  urgent: () => app.send({ type: "event", kind: "urgent_order" }),
  break: () => robotEvent("breakdown", (r) => !r.broken),
  silent: () => robotEvent("disconnect", (r) => !r.offline),
  drain: () => robotEvent("drain", (r) => r.battery > 25 && r.status !== "charging"),
  clear: () => {
    const s = app.st.snap; if (!s) return;
    app.send({ type: "event", kind: "clear_obstacles" });
    for (const r of s.world.robots) {
      if (r.broken) app.send({ type: "event", kind: "repair", robot: r.id });
      if (r.offline) app.send({ type: "event", kind: "reconnect", robot: r.id });
    }
  },
};
$("evBlock").addEventListener("click", SURPRISES.block);
$("evUrgent").addEventListener("click", SURPRISES.urgent);
$("evBreak").addEventListener("click", SURPRISES.break);
$("evSilent").addEventListener("click", SURPRISES.silent);
$("evDrain").addEventListener("click", SURPRISES.drain);
$("evClear").addEventListener("click", SURPRISES.clear);

// edit-map tools
const TOOL_LABEL = { select: "Edit map", obstacle: "Dropping obstacles", shelf: "Adding shelves", aisle: "Removing shelves" };
function setTool(tool) {
  for (const t of document.querySelectorAll(".tool")) { const on = t.dataset.tool === tool; t.classList.toggle("on", on); t.setAttribute("aria-checked", String(on)); }
  app.eachView((v) => (v.tool = tool));
  setText($("toolBtn").querySelector("span"), TOOL_LABEL[tool]);
  $("toolBtn").classList.toggle("armed", tool !== "select");
  $("map").style.cursor = tool === "select" ? "" : "crosshair";
}
for (const b of document.querySelectorAll(".tool")) b.addEventListener("click", () => setTool(b.dataset.tool));

// ------------------------------------------------------------------ hints and error toasts
let hintTimer;
function flashHint(text) {
  const h = $("hint"); h.textContent = text; h.classList.add("show");
  clearTimeout(hintTimer); hintTimer = setTimeout(() => h.classList.remove("show"), 3600);
}
app.flashHint = flashHint;
function errorToast(text) {
  const el = document.createElement("div"); el.className = "err"; el.setAttribute("role", "alert");
  el.innerHTML = `<span>${esc(text.charAt(0).toUpperCase() + text.slice(1))}</span><button aria-label="Close this message">Close</button>`;
  const close = () => el.remove(); el.querySelector("button").addEventListener("click", close);
  $("errs").replaceChildren(el); setTimeout(close, 7000);
}
app.on("toast-error", errorToast);

// ------------------------------------------------------------------ floor pointer input: the same for both views
const viewOf = (cv) => app.views[cv.id === "map" ? "2d" : "3d"];
const at = (e) => { const r = e.currentTarget.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
let painting = false, painted = new Set();
const pick = (id) => app.select(app.view.selected === id ? null : id);
function applyTool(v, cell, [x, y]) {
  if (v.tool === "select") {
    const r = v.robotNear?.(x, y) || v.robotAt(cell); if (r) return pick(r.id);
    const d = v.dockAt?.(x, y); if (d) return focusTruck(app.st.focusTruck === d.id ? null : d.id);
    return app.select(null);
  }
  if (!cell) return;
  const key = cell.join(","); if (painted.has(key)) return; painted.add(key);
  if (v.tool === "obstacle") app.send({ type: "event", kind: "toggle_obstacle", cell });
  else app.send({ type: "edit", cell, kind: v.tool });
}
for (const cv of [$("map"), $("map3d")]) {
  const v = viewOf(cv); if (!v) continue;
  let down = null;                                   // dragging moves the view, so only a press that did not travel is a click
  cv.addEventListener("pointermove", (e) => {
    const c = v.cellAt(...at(e)); app.eachView((o) => (o.hover = c));            // both views point at the same square
    if (painting && cv.id === "map" && v.tool !== "select" && v.tool !== "obstacle") applyTool(v, c, at(e));
  });
  cv.addEventListener("pointerleave", () => app.eachView((o) => (o.hover = null)));
  cv.addEventListener("pointerdown", (e) => { down = [e.clientX, e.clientY]; painted = new Set(); if (cv.id === "map" && v.tool !== "select" && e.button === 0) { painting = true; applyTool(v, v.cellAt(...at(e)), at(e)); down = null; } });
  cv.addEventListener("pointerup", (e) => { if (down && e.button === 0 && Math.hypot(e.clientX - down[0], e.clientY - down[1]) < 5) { painted = new Set(); applyTool(v, v.cellAt(...at(e)), at(e)); } down = null; });
}
window.addEventListener("pointerup", () => { painting = false; });
$("map3d").addEventListener("fm:pick", (e) => { const { kind, id } = e.detail || {}; if (kind === "robot") pick(id); else if (kind === "truck") focusTruck(app.st.focusTruck === id ? null : id); });

$("autonomyMenuBtn").addEventListener("click", () => setTimeout(() => document.querySelector("#autonomyMenu > [data-menu]").click()));      // phone: the bar has no room for it

// ------------------------------------------------------------------ voice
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
      if (e.results[e.results.length - 1].isFinal && say(text)) $("chatInput").value = "";
    };
    rec.onerror = (e) => flashHint(e.error === "not-allowed" ? "Microphone access was refused." : "Could not hear that. Try again.");
    rec.onend = () => { rec = null; mic.classList.remove("on"); mic.textContent = "Speak"; };
    rec.start();
  });
}

// ------------------------------------------------------------------ getting somewhere
app.on("show-map", () => { if (!shown("floor3d") && !shown("floor2d")) setFloor(wsClass() === "phone" ? "2d" : "3d"); });
app.on("focus-chat", () => { openPanel("chat"); requestAnimationFrame(() => $("chatInput").focus()); });
document.querySelector(".skip").addEventListener("click", (e) => { e.preventDefault(); app.emit("focus-chat"); });
$("layoutResetBtn").addEventListener("click", resetWorkspace);
const markMode = () => { for (const b of $("briefRow").querySelectorAll("button")) { const on = b.dataset.briefMode === getMode(); b.classList.toggle("on", on); b.setAttribute("aria-checked", String(on)); } };
$("briefRow").addEventListener("click", (e) => { const b = e.target.closest("[data-brief-mode]"); if (b) setMode(b.dataset.briefMode); });
app.on("brief-mode", markMode);
app.on("brief", () => { const id = frontAlert()?.entity?.id ?? null; app.eachView((v) => { v.announce?.(id, frontAlert()?.id ?? null, frontAlert()?.entity?.cell); }); });

// ------------------------------------------------------------------ end of shift
let shiftShown = null;
renderer("shift", () => {
  const m = app.st.snap; if (!m) return;
  const ordered = m.fleet.trucks.filter((t) => t.needed > 0);
  const done = ordered.length && ordered.every((t) => t.loaded >= t.needed);
  const key = `${app.st.generation}:${ordered.map((t) => t.id + t.needed).join(",")}`;
  if (!done) { if (shiftShown && shiftShown !== key) shiftShown = null; return; }
  if (shiftShown === key) return;
  shiftShown = key;
  const k = m.fleet.kpi;
  const late = ordered.filter((t) => { const i = truckInfo(t); return t.done && t.departs && t.done > t.departs || i.risk === "late"; }).length;
  const card = $("shiftDone");
  card.innerHTML = `<h3 id="shiftTitle">Shift complete</h3>
    <p>${ordered.length === 1 ? `${esc(ordered[0].id)} is` : `All ${ordered.length} trucks are`} loaded.</p>
    <div class="sumgrid">
      <div><b>${k.delivered}</b><span>Pallets</span></div>
      <div><b>${late}</b><span>Late trucks</span></div>
      <div><b>${k.incidents}</b><span>Incidents</span></div>
      <div><b>${k.utilisation}%</b><span>Utilisation</span></div>
    </div>
    <div class="row"><a class="btn" href="/api/log" download>Download the decision log</a><button class="go" id="shiftClose">Back to the floor</button></div>`;
  card.hidden = false;
  // take the focus only when nobody is using it: the card must not interrupt a half-typed order
  if (!document.activeElement || document.activeElement === document.body) $("shiftClose").focus({ preventScroll: true });
});
$("shiftDone").addEventListener("click", (e) => { if (e.target.id === "shiftClose") $("shiftDone").hidden = true; });
$("shiftDone").addEventListener("keydown", (e) => { if (e.key === "Escape") $("shiftDone").hidden = true; });

// ------------------------------------------------------------------ the command palette's actions
setPaletteSource(() => {
  const out = [];
  const add = (group, label, run, hint) => out.push({ group, label, run, hint });
  const s = app.st.snap, init = app.st.init;
  add("Surprises", "Block an aisle", SURPRISES.block, "FleetMind is not told");
  add("Surprises", "Break a forklift", SURPRISES.break, "selected or busy");
  add("Surprises", "New urgent order", SURPRISES.urgent);
  add("Surprises", "Cut a forklift's connection", SURPRISES.silent);
  add("Surprises", "Drain a battery", SURPRISES.drain);
  add("Surprises", "Fix everything", SURPRISES.clear);
  for (const l of init?.layouts || []) add("Warehouses", `Open ${l.name}`, () => { stopDemo(); app.send({ type: "control", action: "layout", value: l.id }); }, l.id === init.id ? "current" : "");
  add("Simulation", s?.running ? "Pause" : "Resume", () => app.control("toggle"), "Space");
  [1, 5, 20].forEach((n, i) => add("Simulation", n === 1 ? "Speed 1×, real time" : `Speed ${n}×`, () => app.control("speed", n), String(i + 1)));
  add("Simulation", "Step one tick", () => app.control("step"), ".");
  add("Simulation", "Restart this warehouse", () => { stopDemo(); app.send({ type: "control", action: "reset" }); });
  if (app.views["3d"]) for (const [f, l, k] of [["3d", "Floor in 3D", "V"], ["2d", "Floor from above in 2D", "V"], ["both", "Floor in 3D and 2D side by side", "Shift V"]]) add("View", l, () => setFloor(f), floorMode() === f ? "current" : k);
  for (const [id, p] of Object.entries(PANELS)) if (id !== "floor3d" && id !== "floor2d") add("Panels", `${shown(id) ? "Close" : "Open"} ${p.name}`, () => togglePanel(id), { logs: "L", alerts: "Shift A", decided: "Shift H" }[id]);
  add("Shift", "Prepare the handover", () => window.open("/handover", "_blank", "noopener"));
  add("View", "About this site", () => showAbout(true));
  add("Panels", "Reset the layout", resetWorkspace);
  for (const [k, l] of Object.entries(MODES)) add("Show the agents thinking", l, () => setMode(k), getMode() === k ? "current" : "");
  add("View", "Switch light or dark theme", () => $("themeBtn").click());
  if (app.views["3d"]?.setCameraPreset) for (const [id, l] of [["overview", "Overview"], ["docks", "Docks"], ["aisles", "Aisles"], ["top", "Top-down"]])
    add("View", `Camera: ${l}`, () => { if (!shown("floor3d")) setFloor("3d"); app.views["3d"].setCameraPreset(id); });
  for (const f of s?.fleet.robots || []) add("Forklifts", `Select ${f.name}`, () => { app.emit("show-map"); app.select(f.id); }, f.name.split(" ").pop());
  for (const t of s?.fleet.trucks || []) add("Trucks", `Focus ${t.id}`, () => { app.emit("show-map"); focusTruck(t.id); });
  for (const [tool, l] of [["select", "Select forklifts"], ["obstacle", "Drop obstacles"], ["shelf", "Add shelves"], ["aisle", "Remove shelves"]]) add("Map tools", l, () => setTool(tool));
  for (const c of [...new Set([...(s?.fleet.chips || []), ...(init?.scenario?.commands || [])])]) add("Example orders", c, () => say(c));
  for (const [rule, l] of [["all", "everything"], ["deadline", "deadlines"], ["charging", "charging"]])
    for (const level of ["suggest", "notify", "auto"]) add("Autonomy", `${level[0].toUpperCase() + level.slice(1)} for ${l}`, () => app.send({ type: "autonomy", rule, level }));
  add("Help", "Keyboard shortcuts", () => openDialog("keys"), "?");
  add("Help", "Where else it works", () => openDialog("uses"));
  add("Help", app.st.demo ? "Stop the guided demo" : "Play the guided demo", () => (app.st.demo ? stopDemo() : runDemo()));
  add("Help", "Download the decision log", () => { location.href = "/api/log"; });
  return out;
});

// ------------------------------------------------------------------ start
initMenus(); initTheme(); initWorkspace(); markMode();
for (const el of document.querySelectorAll("[data-needs-conn]")) el.disabled = true;
syncViews();
