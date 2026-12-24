// Robot messages: every bus message is kept in memory; only the rows in view exist in the page.
// Blue goes to a robot, orange comes from one. Click a row to read it; copy or pin the JSON.
import { app, schedule, renderer } from "./core.js";
import { $, esc, setHtml, setText } from "./util.js";
import { shown as onScreen } from "./workspace.js";

const ROW = 42, MAX_KEEP = 6000, OVERSCAN = 6;
const box = $("bus"), spacer = box.querySelector(".bus-spacer"), rowsEl = box.querySelector(".bus-rows");
let shown = [];            // indexes into app.st.bus that pass the filters
let selected = null, stick = true, needsFilter = true;
const pins = [];

function summarise(m) {
  const p = m.payload || {}, kind = m.topic.split("/").pop();
  if (kind === "state") return `at (${p.position}) ${p.status}, battery ${p.battery}%` + (p.load ? `, carrying for ${p.load.truck}` : "")
    + (p.obstacle ? `, obstacle at (${p.obstacle})` : "") + (p.events?.length ? `, events: ${p.events.map((e) => e.type).join(", ")}` : "");
  if (kind === "order") return `${p.orderId}: ${p.nodes?.length ?? 0} waypoints, actions: ${(p.nodes || []).flatMap((n) => n.actions.map((a) => a.type)).join(", ") || "none"}`;
  if (kind === "connection") return p.connectionState;
  if (kind === "instantActions") return (p.actions || []).map((a) => a.type).join(", ");
  return JSON.stringify(p);
}

export function addBus(list) {
  for (const m of list) {
    const parts = m.topic.split("/"), kind = parts.pop(), robot = parts.pop();
    const down = kind === "order" || kind === "instantActions", site = robot === "site";
    const quiet = kind === "state" && !(m.payload?.events?.length) && m.payload?.status !== "blocked" && m.payload?.status !== "error";
    app.st.bus.push({ id: m.id, tick: m.tick, topic: m.topic, payload: m.payload, robot, dir: down ? "down" : site ? "site" : "up", quiet, sum: summarise(m) });
  }
  let dropped = 0;
  if (app.st.bus.length > MAX_KEEP) { dropped = app.st.bus.length - MAX_KEEP; app.st.bus.splice(0, dropped); }
  if (dropped || needsFilter) needsFilter = true;
  else {
    const start = app.st.bus.length - list.length;
    for (let i = start; i < app.st.bus.length; i++) if (pass(app.st.bus[i])) shown.push(i);
  }
  if (visible()) schedule("bus");
  app.emit("bus-rows", app.st.bus.slice(-list.length));
}
export function clearBus() { app.st.bus = []; shown = []; selected = null; $("busInspect").hidden = true; needsFilter = true; schedule("bus"); }
export function setBusCount(n) { setText($("busCount"), n.toLocaleString()); }
const visible = () => onScreen("bus") && !document.hidden;

const letterOf = (id) => { const f = app.st.snap?.fleet.robots.find((x) => x.id === id); return f ? f.name.split(" ").pop() : id; };
function pass(r) {
  if (r.quiet && !$("showState").checked) return false;
  const f = $("busRobot").value;
  return !f || r.robot === f;
}

renderer("bus", () => {
  if (!visible()) return;
  if (needsFilter) { shown = []; app.st.bus.forEach((r, i) => { if (pass(r)) shown.push(i); }); needsFilter = false; }
  spacer.style.height = shown.length * ROW + "px";
  if (stick) box.scrollTop = box.scrollHeight;
  drawWindow();
});
function drawWindow() {
  if (!shown.length) { setHtml(rowsEl, `<div class="bus-empty">${app.st.bus.length ? "No messages match." : "Orders to the forklifts and their reports appear here as they happen."}</div>`); return; }
  const first = Math.max(0, Math.floor(box.scrollTop / ROW) - OVERSCAN);
  const last = Math.min(shown.length, Math.ceil((box.scrollTop + box.clientHeight) / ROW) + OVERSCAN);
  let html = "";
  for (let k = first; k < last; k++) {
    const i = shown[k], r = app.st.bus[i];
    html += `<div class="busrow ${r.dir}${selected === r ? " sel" : ""}" style="top:${k * ROW}px" data-i="${i}" role="button" tabindex="-1">
      <span class="dir">${r.dir === "down" ? "To" : r.dir === "site" ? "Site" : "From"} ${esc(r.robot === "site" ? "" : letterOf(r.robot))}</span><span class="topic">${esc(r.topic)}</span><span class="sum">${esc(r.sum)}</span></div>`;
  }
  setHtml(rowsEl, html);
}
box.addEventListener("scroll", () => { stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 8; requestAnimationFrame(drawWindow); }, { passive: true });
box.addEventListener("click", (e) => {
  const row = e.target.closest(".busrow"); if (!row) return;
  const r = app.st.bus[Number(row.dataset.i)];
  selected = selected === r ? null : r; inspect(); drawWindow();
});
box.addEventListener("keydown", (e) => {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  e.preventDefault();
  let k = selected ? shown.findIndex((i) => app.st.bus[i] === selected) : shown.length;
  k = Math.max(0, Math.min(shown.length - 1, k + (e.key === "ArrowDown" ? 1 : -1)));
  selected = app.st.bus[shown[k]]; stick = false;
  if (k * ROW < box.scrollTop) box.scrollTop = k * ROW; else if ((k + 1) * ROW > box.scrollTop + box.clientHeight) box.scrollTop = (k + 1) * ROW - box.clientHeight;
  inspect(); drawWindow();
});
function inspect() {
  const el = $("busInspect");
  el.hidden = !selected;
  if (!selected) return;
  el.innerHTML = `<div class="bi-head"><span><code>${esc(selected.topic)}</code></span><button data-bi="copy">Copy</button><button data-bi="pin">Pin</button><button class="ghost" data-bi="close" aria-label="Close">Close</button></div>
    <pre>${esc(JSON.stringify(selected.payload, null, 1))}</pre>`;
}
const copy = (r, btn) => navigator.clipboard?.writeText(JSON.stringify(r.payload, null, 2)).then(() => { btn.textContent = "Copied"; setTimeout(() => (btn.textContent = "Copy"), 1200); }, () => {});
$("busInspect").addEventListener("click", (e) => {
  const b = e.target.closest("[data-bi]"); if (!b || !selected) return;
  if (b.dataset.bi === "copy") copy(selected, b);
  if (b.dataset.bi === "pin") { if (!pins.includes(selected)) { pins.push(selected); if (pins.length > 5) pins.shift(); } drawPins(); }
  if (b.dataset.bi === "close") { selected = null; inspect(); drawWindow(); }
});
function drawPins() {
  const el = $("busPins");
  el.hidden = !pins.length;
  el.innerHTML = pins.map((r, i) => `<div class="pin"><div class="bi-head"><span>Pinned: <code>${esc(r.topic)}</code></span><button data-pin-copy="${i}">Copy</button><button class="ghost" data-unpin="${i}">Unpin</button></div><pre>${esc(JSON.stringify(r.payload, null, 1))}</pre></div>`).join("");
}
$("busPins").addEventListener("click", (e) => {
  const u = e.target.closest("[data-unpin]"), c = e.target.closest("[data-pin-copy]");
  if (u) { pins.splice(Number(u.dataset.unpin), 1); drawPins(); }
  if (c) copy(pins[Number(c.dataset.pinCopy)], c);
});
for (const id of ["showState", "busRobot"]) $(id).addEventListener("change", () => { needsFilter = true; stick = true; schedule("bus"); });
app.on("ws", () => { if (visible()) schedule("bus"); });
new ResizeObserver(() => { if (visible()) drawWindow(); }).observe(box);
export function setBusRobots(robots) {
  const sel = $("busRobot"), cur = sel.value;
  sel.innerHTML = `<option value="">All forklifts</option>` + robots.map((r) => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join("");
  sel.value = robots.some((r) => r.id === cur) ? cur : "";
}
