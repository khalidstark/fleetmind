// "How it decided": the agent timeline grouped into one card per run, with agent filters and search.
// Rows are kept in memory and only drawn while the tab is open; filters apply before the row cap.
import { app, schedule, renderer } from "./core.js";
import { $, esc } from "./util.js";
import { setTab, setBadge } from "./tabs.js";
import { lightSteps, setPlanNote } from "./status.js";

const MAX_KEEP = 4000, MAX_ROWS = 400;
const box = $("activity");
const filt = { agents: new Set(["command", "planner", "orchestrator", "monitor", "reporter", "advisor"]), routine: false, q: "" };
let needsRebuild = true, unread = 0, unreadAlert = false;
const runEls = new Map();    // run -> { el, body, entries }
let rows = 0;

const ORDERS_SENT = /\borders? sent\b/;       // "3 orders sent over the bus"
const STEP_OF = (e, incident) => {
  if (e.agent === "command") return "understand";
  if (e.agent === "monitor" || e.agent === "advisor") return "watch";
  if (e.agent === "planner") return e.title.startsWith("Plan solved") ? (incident ? "replan" : "plan") : (e.title.includes("rerouted") ? "replan" : "act");
  if (e.agent === "orchestrator") return ORDERS_SENT.test(e.title) ? "act" : e.title.startsWith("Monitor") ? "replan" : null;
  return null;
};
const incidentRuns = new Set(), seenRuns = new Set();
const known = (a) => filt.agents.has(a) || !["command", "planner", "orchestrator", "monitor", "reporter", "advisor"].includes(a);

function matches(e) {
  if (!known(e.agent)) return false;
  if (e.level === "routine" && !filt.routine) return false;
  const hay = () => `${e.agent} ${e.title} ${e.detail} ${e.data?.intents ? JSON.stringify(e.data.intents) : ""}`.toLowerCase();
  if (filt.q && !hay().includes(filt.q)) return false;
  if (app.st.focusTruck && !hay().includes(app.st.focusTruck.toLowerCase())) return false;
  return true;
}

export function addTimeline(list) {
  const steps = [];
  for (const e of list) {
    app.st.timeline.push(e);
    if ((e.agent === "monitor" || e.agent === "advisor") && e.run) incidentRuns.add(e.run);
    const step = STEP_OF(e, incidentRuns.has(e.run));
    if (step && e.level !== "routine") steps.push(step);
    const solved = e.agent === "planner" && /^Plan solved with (.+) in ([\d.]+) ms/.exec(e.title);
    if (solved) setPlanNote(`${solved[1]} answered in ${Math.round(solved[2])} ms`);
    // the badge counts new runs (and stray alerts), not every row
    // the badge counts what a supervisor would look for: their own orders and alerts, not every re-plan
    const newRun = e.run != null && !seenRuns.has(e.run);
    if (!visible() && (e.level === "alert" || (newRun && e.agent === "command"))) { unread++; if (e.level === "alert") unreadAlert = true; }
    if (e.run != null) seenRuns.add(e.run);
  }
  if (steps.length) lightSteps(steps);
  if (app.st.timeline.length > MAX_KEEP) app.st.timeline.splice(0, app.st.timeline.length - MAX_KEEP);
  if (visible() && !needsRebuild) appendRows(list.filter(matches));
  else needsRebuild = true;
  setBadge("activity", unread, unreadAlert);
}
export function clearTimeline() { app.st.timeline = []; incidentRuns.clear(); seenRuns.clear(); needsRebuild = true; unread = 0; unreadAlert = false; setBadge("activity", 0); schedule("trace"); }
const visible = () => app.st.tab === "activity" && !document.hidden;

// ------------------------------------------------------------------ drawing
const STEP_LABEL = (e) => e.agent === "command" ? "Command" : e.agent === "planner" ? (e.title.startsWith("Plan solved") ? "Plan" : "Route")
  : e.agent === "monitor" ? "Watch" : e.agent === "advisor" ? "Advise" : e.agent === "reporter" ? "Reply"
  : e.agent === "orchestrator" ? (ORDERS_SENT.test(e.title) ? "Orders" : null) : null;

function kv(intents) {
  const list = Array.isArray(intents) ? intents : [intents];
  return list.map((it) => `<div class="kv">${Object.entries(it || {}).filter(([, v]) => v !== null && v !== "" && v !== undefined)
    .map(([k, v]) => k === "action" ? `<span class="action"><b>${esc(v)}</b></span>` : `<span>${esc(k)} <b>${esc(typeof v === "object" ? JSON.stringify(v) : v)}</b></span>`).join("")}</div>`).join("");
}
function rowHtml(e) {
  const who = String(e.agent || "");
  return `<span class="act-who">${esc(who.charAt(0).toUpperCase() + who.slice(1))}</span><span><span class="act-title">${esc(e.title)}</span>
    ${e.detail ? `<span class="act-detail">${esc(e.detail)}</span>` : ""}${e.data?.intents ? kv(e.data.intents) : ""}</span>`;
}
function headHtml(entries) {
  const steps = [];
  for (const e of entries) { const s = STEP_LABEL(e); if (s && steps[steps.length - 1] !== s) steps.push(s); }
  let ms = null;
  for (const e of entries) { const m = e.agent === "planner" && /in ([\d.]+) ms/.exec(e.title); if (m) ms = (ms || 0) + Number(m[1]); }
  // the steps in order, as plain words: "Watch, plan, reply"
  const words = steps.map((s, i) => (i ? s.toLowerCase() : s)).join(", ");
  return `<time>${esc(entries[0].time)}</time><span class="run-steps">${esc(words)}</span>
    ${ms !== null ? `<span class="run-ms">${Math.round(ms)} ms</span>` : ""}`;
}
function appendRows(list) {
  if (!list.length) return;
  const stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 40;
  box.querySelector(".activity-empty")?.remove();
  for (const e of list) {
    const row = document.createElement("div");
    row.className = `act ${e.level}`; row.innerHTML = rowHtml(e);
    if (e.run == null) { row.classList.add("solo"); box.appendChild(row); rows++; continue; }
    let g = runEls.get(e.run);
    if (!g || !g.el.isConnected) {
      const el = document.createElement("article");
      el.className = "run"; el.dataset.run = e.run;
      el.innerHTML = `<header class="run-head"></header><div class="run-body"></div>`;
      g = { el, head: el.firstChild, body: el.lastChild, entries: [] };
      runEls.set(e.run, g); box.appendChild(el);
    }
    g.entries.push(e); g.body.appendChild(row); rows++;
    if (e.level === "alert") g.el.classList.add("alert");
    g.head.innerHTML = headHtml(g.entries);
  }
  while (rows > MAX_ROWS && box.firstElementChild) {
    const first = box.firstElementChild;
    rows -= first.classList.contains("run") ? first.querySelectorAll(".act").length : 1;
    first.remove();
  }
  if (stick) box.scrollTop = box.scrollHeight;
}
renderer("trace", () => {
  if (!visible()) return;
  if (!needsRebuild) return;
  needsRebuild = false;
  box.innerHTML = ""; runEls.clear(); rows = 0;
  const pick = [];
  for (let i = app.st.timeline.length - 1; i >= 0 && pick.length < MAX_ROWS; i--) if (matches(app.st.timeline[i])) pick.push(app.st.timeline[i]);
  pick.reverse();
  appendRows(pick);
  if (!pick.length) box.innerHTML = `<div class="activity-empty">${app.st.timeline.length ? "Nothing matches these filters." : "Every decision the agents make appears here, grouped by run: what was understood, the plan, and the orders sent."}</div>`;
  box.scrollTop = box.scrollHeight;
});
app.on("tab", (t) => { if (t === "activity") { unread = 0; unreadAlert = false; setBadge("activity", 0); schedule("trace"); } });

// ------------------------------------------------------------------ filters
const refilter = () => { needsRebuild = true; schedule("trace"); };
$("agentFilter").addEventListener("click", (e) => {
  const b = e.target.closest("[data-agent]"); if (!b) return;
  const a = b.dataset.agent, on = !filt.agents.has(a);
  if (on) filt.agents.add(a); else filt.agents.delete(a);
  b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on));
  refilter();
});
$("showRoutine").addEventListener("change", (e) => { filt.routine = e.target.checked; refilter(); });
let qTimer;
$("traceSearch").addEventListener("input", (e) => { clearTimeout(qTimer); qTimer = setTimeout(() => { filt.q = e.target.value.trim().toLowerCase(); refilter(); }, 120); });
app.on("focusTruck", refilter);

// "Why?" and "How it decided" links jump to the run.
app.on("show-run", (run) => {
  setTab("activity");
  if (app.st.panelVisible === false) app.emit("open-panel");
  const find = () => box.querySelector(`.run[data-run="${CSS.escape(String(run))}"]`);
  schedule("trace");
  requestAnimationFrame(() => requestAnimationFrame(() => {
    let el = find();
    if (!el) {           // filtered out: clear the filters and look again
      filt.q = ""; $("traceSearch").value = ""; filt.routine = true; $("showRoutine").checked = true;
      for (const b of $("agentFilter").querySelectorAll("[data-agent]")) { filt.agents.add(b.dataset.agent); b.classList.add("on"); b.setAttribute("aria-pressed", "true"); }
      needsRebuild = true; schedule("trace");
      return requestAnimationFrame(() => requestAnimationFrame(() => { const e2 = find(); if (e2) flash(e2); }));
    }
    flash(el);
  }));
});
function flash(el) { el.scrollIntoView({ block: "center", behavior: "smooth" }); el.classList.remove("flash"); void el.offsetWidth; el.classList.add("flash"); }
