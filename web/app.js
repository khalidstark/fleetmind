// FleetMind control room: wiring. The parts live in web/ui/*.js; this file owns the views,
// the socket, the controls and the layout states (drawer, phone screens, offline, connecting).
import { MapView } from "./render.js";
import { app, schedule, renderer } from "./ui/core.js";
import { $, esc, setText, store, sevIcon } from "./ui/util.js";
import { initTheme } from "./ui/theme.js";
import { initTabs, setTab } from "./ui/tabs.js";
import { initMenus, closeMenus } from "./ui/menus.js";
import { startConnection } from "./ui/conn.js";
import { focusTruck, truckInfo } from "./ui/fleet.js";
import { resetLoop } from "./ui/status.js";
import { say, addChat, clearChat } from "./ui/chat.js";
import { addTimeline, clearTimeline } from "./ui/trace.js";
import { addBus, clearBus, setBusCount, setBusRobots } from "./ui/bus.js";
import { onAlerts, resetAlerts, reseed, openCentre } from "./ui/alerts.js";
import { setPaletteSource, openDialog } from "./ui/keys.js";
import { stopDemo, runDemo } from "./ui/demo.js";

const params = new URLSearchParams(location.search);
if (params.has("mock")) { const { installMock } = await import("./ui/mock.js"); installMock(app); }

// ------------------------------------------------------------------ views
// Two views of the same data. 3D is the default; 2D is the fallback and a top-down option.
app.views["2d"] = new MapView($("map"));
try {
  const { MapView3D } = await import("./render3d.js");
  app.views["3d"] = new MapView3D($("map3d"));
} catch (err) { console.warn("3D view unavailable, using 2D:", err); }
app.view = app.views["2d"];
window.fleetmindViews = app.views; window.fleetmindState = () => app.st; window.fleetmindApp = app;   // handy from the browser console

app.select = (id) => {
  app.eachView((v) => (v.selected = id));
  if (!id && app.st.following) { app.st.following = null; app.views["3d"]?.follow?.(null); }
  schedule("fleet");
};
function setView(name) {
  if (!app.views[name]) name = "2d";
  app.view = app.views[name];
  for (const [k, v] of Object.entries(app.views)) v.activate(k === name);
  $("map3d").hidden = name !== "3d"; $("map").hidden = name !== "2d";
  $("viewHint").hidden = name !== "3d";
  for (const b of document.querySelectorAll("#viewSeg button")) { const on = b.dataset.view === name; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); }
  $("camSeg").hidden = !(name === "3d" && app.views["3d"]?.setCameraPreset);
  store.set("fleetmind.view", name);
  schedule("fleet");
}
app.toggleView = () => { if (app.views["3d"]) setView(app.view === app.views["3d"] ? "2d" : "3d"); };
for (const b of document.querySelectorAll("#viewSeg button")) b.addEventListener("click", () => setView(b.dataset.view));
$("camSeg").addEventListener("click", (e) => { const b = e.target.closest("[data-cam]"); if (b) app.views["3d"]?.setCameraPreset?.(b.dataset.cam); });
const v3 = app.views["3d"];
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
  setBusCount(m.bus_count);
  onAlerts(m);
  schedule("top", "trucks", "fleet", "kpis", "chips", "tray", "stage", "shift");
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
  note.hidden = !src && !init.size_m;
  if (!src && init.size_m) note.innerHTML = `Drawn site, about ${init.size_m.x} m × ${init.size_m.y} m, at the real site's square size.`;
  if (src) {
    const [bw, bh] = init.scale.building_m;
    note.innerHTML = `Real site, ${bw} m × ${bh} m: racks, aisles and pick rates from <a href="${esc(src.url)}" target="_blank" rel="noopener">`
      + `${esc(src.title)}</a> (${esc(src.licence)}). Doors, chargers and forklifts are added.`
      + `<br>Bar on each rack: never picked <i></i> picked most in 2023`;
  }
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
  $("map").style.cursor = tool === "select" ? "default" : "crosshair";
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
  const el = document.createElement("div");
  el.className = "toast critical"; el.setAttribute("role", "alert");
  el.innerHTML = `<div class="toast-head">${sevIcon("critical")}<div class="toast-title">${esc(text.charAt(0).toUpperCase() + text.slice(1))}</div></div>
    <button class="iconbtn toast-x" aria-label="Close"><svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg></button>`;
  const close = () => { el.classList.add("out"); setTimeout(() => el.remove(), 220); };
  el.querySelector("button").addEventListener("click", close);
  $("toasts").prepend(el); setTimeout(close, 7000);
}
app.on("toast-error", errorToast);

// ------------------------------------------------------------------ map pointer input
const cellOf = (e) => { const r = e.currentTarget.getBoundingClientRect(); return app.view.cellAt(e.clientX - r.left, e.clientY - r.top); };
let painting = false, painted = new Set();
function applyTool(cell) {
  if (!cell) return;
  const key = cell.join(",");
  if (painted.has(key)) return; painted.add(key);
  if (app.view.tool === "select") {
    const r = app.view.robotAt(cell);
    app.select(r ? (app.view.selected === r.id ? null : r.id) : null);
  } else if (app.view.tool === "obstacle") app.send({ type: "event", kind: "toggle_obstacle", cell });
  else app.send({ type: "edit", cell, kind: app.view.tool });
}
for (const cv of [$("map"), $("map3d")]) {
  cv.addEventListener("mousemove", (e) => { app.view.hover = cellOf(e); });
  cv.addEventListener("mouseleave", () => { app.view.hover = null; });
}
$("map").addEventListener("mousedown", (e) => { painting = true; painted = new Set(); applyTool(cellOf(e)); });
$("map").addEventListener("mousemove", (e) => { if (painting && app.view.tool !== "select" && app.view.tool !== "obstacle") applyTool(cellOf(e)); });
window.addEventListener("mouseup", () => { painting = false; });
let downAt = null;   // 3D: dragging turns the camera, so only a click that did not move counts
$("map3d").addEventListener("pointerdown", (e) => { downAt = [e.clientX, e.clientY]; $("viewHint").classList.add("gone"); });
$("map3d").addEventListener("pointerup", (e) => {
  if (downAt && e.button === 0 && Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) < 5) { painted = new Set(); applyTool(cellOf(e)); }
  downAt = null;
});
$("map3d").addEventListener("fm:pick", (e) => { if (e.detail?.kind === "robot") app.select(app.view.selected === e.detail.id ? null : e.detail.id); });
setTimeout(() => $("viewHint").classList.add("gone"), 9000);
$("map3d").addEventListener("wheel", () => $("viewHint").classList.add("gone"), { passive: true });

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

// ------------------------------------------------------------------ drawer (tablet) and screens (phone)
const tablet = matchMedia("(max-width: 1024px)"), phone = matchMedia("(max-width: 640px)");
function panelVisible() { return phone.matches ? document.body.dataset.phone === "chat" : tablet.matches ? document.body.classList.contains("drawer-open") : true; }
function syncPanel() {
  app.st.panelVisible = panelVisible();
  $("drawerBtn").setAttribute("aria-expanded", String(document.body.classList.contains("drawer-open")));
  $("side").toggleAttribute("inert", tablet.matches && !phone.matches && !document.body.classList.contains("drawer-open"));
  app.emit("panel", app.st.panelVisible);
  schedule("trace", "bus");
}
function setDrawer(open) {
  document.body.classList.toggle("drawer-open", open);
  $("scrim").hidden = !open;
  syncPanel();
  if (open) requestAnimationFrame(() => document.querySelector(".tab.on")?.focus());
  else if (document.activeElement && $("side").contains(document.activeElement)) $("drawerBtn").focus();
}
function setPhone(screen) {
  document.body.dataset.phone = screen;
  for (const b of document.querySelectorAll(".phonenav button")) { const on = b.dataset.phone === screen; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); }
  syncPanel();
  if (screen === "map") requestAnimationFrame(() => app.eachView((v) => v.resize?.()));
}
$("drawerBtn").addEventListener("click", () => setDrawer(!document.body.classList.contains("drawer-open")));
$("drawerClose").addEventListener("click", () => setDrawer(false));
$("scrim").addEventListener("click", () => setDrawer(false));
for (const b of document.querySelectorAll(".phonenav button")) b.addEventListener("click", () => setPhone(b.dataset.phone));
tablet.addEventListener("change", () => { if (!tablet.matches) setDrawer(false); syncPanel(); });
phone.addEventListener("change", syncPanel);
app.on("close-panel", () => setDrawer(false));
app.on("open-panel", () => { if (phone.matches) setPhone("chat"); else if (tablet.matches) setDrawer(true); });
app.on("show-map", () => { if (phone.matches) setPhone("map"); else if (tablet.matches) setDrawer(false); });
app.on("focus-chat", () => { app.emit("open-panel"); setTab("chat"); requestAnimationFrame(() => $("chatInput").focus()); });
setPhone("chat");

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
    <div class="row"><a href="/api/log" download><button class="ghost" tabindex="-1">Download the decision log</button></a><button class="primary" id="shiftClose">Back to the floor</button></div>`;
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
  for (const n of [1, 2, 4]) add("Simulation", `Speed ${n}×`, () => app.control("speed", n), String(n));
  add("Simulation", "Step one tick", () => app.control("step"), ".");
  add("Simulation", "Restart this warehouse", () => { stopDemo(); app.send({ type: "control", action: "reset" }); });
  add("View", app.view === app.views["3d"] ? "Switch to the 2D plan" : "Switch to 3D", () => app.toggleView(), "V");
  add("View", "Switch light or dark theme", () => $("themeBtn").click());
  if (app.views["3d"]?.setCameraPreset) for (const [id, l] of [["overview", "Overview"], ["docks", "Docks"], ["aisles", "Aisles"], ["top", "Top-down"]])
    add("View", `Camera: ${l}`, () => { setView("3d"); app.views["3d"].setCameraPreset(id); });
  for (const f of s?.fleet.robots || []) add("Forklifts", `Select ${f.name}`, () => { app.emit("show-map"); app.select(f.id); }, f.name.split(" ").pop());
  for (const t of s?.fleet.trucks || []) add("Trucks", `Focus ${t.id}`, () => { app.emit("show-map"); focusTruck(t.id); });
  for (const [tool, l] of [["select", "Select forklifts"], ["obstacle", "Drop obstacles"], ["shelf", "Add shelves"], ["aisle", "Remove shelves"]]) add("Map tools", l, () => setTool(tool));
  for (const c of [...new Set([...(s?.fleet.chips || []), ...(init?.scenario?.commands || [])])]) add("Example orders", c, () => say(c));
  add("Alerts", "Open the alert centre", openCentre, "Shift A");
  for (const [rule, l] of [["all", "everything"], ["deadline", "deadlines"], ["charging", "charging"]])
    for (const level of ["suggest", "notify", "auto"]) add("Autonomy", `${level[0].toUpperCase() + level.slice(1)} for ${l}`, () => app.send({ type: "autonomy", rule, level }));
  add("Help", "Keyboard shortcuts", () => openDialog("keys"), "?");
  add("Help", "Where else it works", () => openDialog("uses"));
  add("Help", app.st.demo ? "Stop the guided demo" : "Play the guided demo", () => (app.st.demo ? stopDemo() : runDemo()));
  add("Help", "Download the decision log", () => { location.href = "/api/log"; });
  return out;
});

// ------------------------------------------------------------------ start
initTabs(); initMenus(); initTheme();
$("kpiStrip").classList.add("loading");
$("kpiStrip").innerHTML = ["Pallets loaded", "Open tasks", "Utilisation", "Incidents", "Auto-resolved", "Avg plan time"].map((l) => `<div class="kpi"><span class="v">00</span><span class="l">${l}</span></div>`).join("");
for (const el of document.querySelectorAll("[data-needs-conn]")) el.disabled = true;
setView(app.views["3d"] && store.get("fleetmind.view") !== "2d" ? "3d" : "2d");
syncPanel();
