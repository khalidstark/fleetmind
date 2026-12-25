// "How it decided": every decision told in full, newest at the end. Each run opens with what set it off and
// how it ended; the chain between them is the same drawing the live briefing uses. Raw rows live in Logs.
// Rows are kept in memory and only drawn while the panel is on screen.
import { app, schedule, renderer } from "./core.js";
import { $, esc } from "./util.js";
import { openPanel, setCount, shown } from "./workspace.js";
import { lightSteps, setPlanNote } from "./status.js";
import { addToRuns, resetRuns, runOf, chainHtml, outcomeOf, causeOf, kindOf, stepCount, tell, nameOf, AGENTS } from "./chain.js";

const MAX_KEEP = 20000, MAX_RUNS = 60;
const box = $("activity");
const filt = { agents: new Set(AGENTS), routine: false, q: "" };
let rebuild = true, unread = 0, stick = true;
const els = new Map();          // run -> article
const openRuns = new Map();     // run -> true/false once the user has chosen; else the newest three are open

const STEP_OF = (e, incident) => {
  if (e.agent === "command") return "understand";
  if (e.agent === "monitor" || e.agent === "advisor") return "watch";
  if (e.agent === "planner") return e.title.startsWith("Plan solved") ? (incident ? "replan" : "plan") : (e.title.includes("rerouted") ? "replan" : "act");
  if (e.agent === "orchestrator") return /orders? sent/.test(e.title) ? "act" : e.title.startsWith("Monitor") ? "replan" : null;
  return null;
};
const incidentRuns = new Set(), seenRuns = new Set(), ids = new Set();

const hay = (e) => `${e.agent} ${e.title} ${e.detail} ${e.thought?.say || ""} ${e.thought?.why || ""} ${e.data?.intents ? JSON.stringify(e.data.intents) : ""}`.toLowerCase();
function rowOk(e) {
  if (AGENTS.includes(e.agent) && !filt.agents.has(e.agent)) return false;
  if (e.level === "routine" && !filt.routine) return false;
  if (filt.q && !hay(e).includes(filt.q)) return false;
  return !(app.st.focusTruck && !hay(e).includes(app.st.focusTruck.toLowerCase()));
}
const runOk = (r) => r.rows.some(rowOk) && (filt.routine || r.steps.length > 0);

// Every row by id, live or from the full history, in order and without gaps or repeats.
export function mergeTimeline(list) {
  const fresh = list.filter((e) => !ids.has(e.id)); if (!fresh.length) return [];
  for (const e of fresh) ids.add(e.id);
  const t = app.st.timeline, late = t.length && fresh[0].id < t[t.length - 1].id;
  t.push(...fresh); if (late) t.sort((a, b) => a.id - b.id);
  return fresh;
}
export function addTimeline(list) {
  list = mergeTimeline(list); if (!list.length) return;
  const steps = [], changed = addToRuns(list);
  for (const e of list) {
    if ((e.agent === "monitor" || e.agent === "advisor") && e.run) incidentRuns.add(e.run);
    const step = STEP_OF(e, incidentRuns.has(e.run)); if (step && e.level !== "routine") steps.push(step);
    const solved = e.agent === "planner" && /^Plan solved with (.+) in ([\d.]+) ms/.exec(e.title);
    if (solved) setPlanNote(`${solved[1]} answered in ${Math.round(solved[2])} ms`);
    // the count is what a supervisor would look for: their own orders and alerts, not every re-plan
    if (!visible() && (e.level === "alert" || (e.run != null && !seenRuns.has(e.run) && e.agent === "command"))) unread++;
    if (e.run != null) seenRuns.add(e.run);
  }
  if (steps.length) lightSteps(steps);
  if (app.st.timeline.length > MAX_KEEP) for (const e of app.st.timeline.splice(0, app.st.timeline.length - MAX_KEEP)) ids.delete(e.id);
  if (visible() && !rebuild) draw(changed); else rebuild = true;
  setCount("decided", unread);
  app.emit("rows", list, changed);
}
// The session's earlier rows, from /api/log: they fill the record without lighting anything up as news.
export function addHistory(list) { const fresh = mergeTimeline(list); for (const r of addToRuns(fresh)) r.rows.sort((a, b) => a.id - b.id); for (const e of fresh) if (e.run != null) seenRuns.add(e.run); if (fresh.length) rebuild = true; }
export function clearTimeline() {
  app.st.timeline = []; ids.clear(); incidentRuns.clear(); seenRuns.clear(); resetRuns(); openRuns.clear();
  rebuild = true; unread = 0; setCount("decided", 0); schedule("trace"); app.emit("rows-cleared");
}
const visible = () => shown("decided") && !document.hidden;

// ------------------------------------------------------------------ drawing
function runHtml(r, open) {
  const o = outcomeOf(r), cause = causeOf(r), order = kindOf(r) === "order" && !/^You /.test(cause), first = r.rows[0];
  const steps = filt.agents.size < AGENTS.length ? r.steps.filter((s) => filt.agents.has(s.from) || !AGENTS.includes(s.from)) : r.steps;
  const intents = r.rows.find((e) => e.data?.intents)?.data.intents;
  return `<header class="rh"><button class="rt" aria-expanded="${open}"><time>${esc(first.time)}</time><span class="cause">${order ? `“${esc(cause)}”` : esc(cause)}</span></button></header>
    ${open ? `${chainHtml(steps)}${intents ? kv(intents) : ""}` : ""}
    ${o ? `<p class="outcome ${esc(o.level)}">${esc(tell(o, { live: false }))}</p>` : ""}
    ${open ? `<footer class="rf"><span>${steps.length ? stepCount(r) : "Routine traffic"}</span><button class="linkish" data-logs="${r.run}">Exact lines in Logs</button></footer>` : ""}`;
}
function kv(intents) {
  const list = Array.isArray(intents) ? intents : [intents];
  return `<details class="understood"><summary>What the order was read as</summary>${list.map((it) => `<dl>${Object.entries(it || {}).filter(([, v]) => v !== null && v !== "" && v !== undefined)
    .map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(typeof v === "object" ? JSON.stringify(v) : v)}</dd></div>`).join("")}</dl>`).join("")}</details>`;
}
function soloHtml(e) { return `<time>${esc(e.time)}</time><span><b>${esc(e.title)}</b>${e.detail ? ` <span class="why">${esc(e.detail)}</span>` : ""} <span class="why">${esc(nameOf(e.agent))}</span></span>`; }
let auto = new Set();         // the newest three are told in full, older ones show how they ended
function paintRun(r) {
  let el = els.get(r.run);
  if (!el) { el = document.createElement("article"); el.className = "run"; el.dataset.run = r.run; els.set(r.run, el); box.appendChild(el); }
  const open = openRuns.has(r.run) ? openRuns.get(r.run) : auto.has(r.run) || !!filt.q;
  const html = runHtml(r, open); if (el._h !== html) { el._h = html; el.innerHTML = html; }
  el.classList.toggle("open", open); el.classList.toggle("bad", r.rows.some((e) => e.level === "alert"));
}
function draw(changed) {
  const add = changed.filter(runOk);
  if (add.length) box.querySelector(".empty")?.remove();
  const before = auto; auto = new Set([...els.keys(), ...add.map((r) => r.run).filter((k) => !els.has(k))].slice(-3));
  for (const r of add) paintRun(r);
  for (const k of before) if (!auto.has(k) && els.has(k)) paintRun(runOf(k));
  while (els.size > MAX_RUNS) { const [k, el] = els.entries().next().value; el.remove(); els.delete(k); }
  if (stick) box.scrollTop = box.scrollHeight;
}
renderer("trace", () => {
  if (!visible() || !rebuild) return;
  rebuild = false; box.innerHTML = ""; els.clear();
  const seen = new Set(), items = [];
  for (let i = app.st.timeline.length - 1; i >= 0 && items.length < MAX_RUNS; i--) {
    const e = app.st.timeline[i];
    if (e.run == null) { if (rowOk(e)) items.push(e); continue; }
    if (seen.has(e.run)) continue; seen.add(e.run);
    const r = runOf(e.run); if (r && runOk(r)) items.push(r);
  }
  items.reverse();
  auto = new Set(items.filter((i) => i.rows).slice(-3).map((i) => i.run));
  for (const it of items) {
    if (it.rows) { paintRun(it); continue; }
    const d = document.createElement("div"); d.className = `solo ${it.level}`; d.innerHTML = soloHtml(it); box.appendChild(d);
  }
  if (!items.length) box.innerHTML = `<div class="empty">${app.st.timeline.length ? "Nothing matches these filters." : "Every decision appears here as it is made: who noticed, what was compared, what was chosen and why."}</div>`;
  box.scrollTop = box.scrollHeight; stick = true;
});
box.addEventListener("scroll", () => { stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 40; }, { passive: true });
box.addEventListener("click", (e) => {
  const l = e.target.closest("[data-logs]"); if (l) { app.emit("show-log-run", Number(l.dataset.logs)); return; }
  const t = e.target.closest(".rt"); if (!t) return;
  const run = Number(t.closest(".run").dataset.run), r = runOf(run); if (!r) return;
  openRuns.set(run, !t.closest(".run").classList.contains("open")); paintRun(r); els.get(run).querySelector(".rt").focus();
});
app.on("ws", () => { if (visible()) { unread = 0; setCount("decided", 0); schedule("trace"); } });

// ------------------------------------------------------------------ filters
const refilter = () => { rebuild = true; schedule("trace"); };
$("agentFilter").addEventListener("click", (e) => {
  const b = e.target.closest("[data-agent]"); if (!b) return;
  const a = b.dataset.agent, on = !filt.agents.has(a);
  if (on) filt.agents.add(a); else filt.agents.delete(a);
  b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); refilter();
});
$("showRoutine").addEventListener("change", (e) => { filt.routine = e.target.checked; refilter(); });
let qTimer;
$("traceSearch").addEventListener("input", (e) => { clearTimeout(qTimer); qTimer = setTimeout(() => { filt.q = e.target.value.trim().toLowerCase(); refilter(); }, 120); });
app.on("focusTruck", refilter);

// "Why?", the briefing and a run number in Logs all come here.
app.on("show-run", (run, step) => {
  run = Number(run); openRuns.set(run, true); openPanel("decided");
  const go = () => {
    const el = els.get(run); if (!el) return false;
    const r = runOf(run); if (r) paintRun(r);
    const to = (step && el.querySelector(`[data-step="${CSS.escape(String(step))}"]`)) || el;
    box.scrollTop += to.getBoundingClientRect().top - box.getBoundingClientRect().top - 24; stick = false;
    to.classList.remove("flash"); void to.offsetWidth; to.classList.add("flash"); return true;
  };
  rebuild = true; schedule("trace");
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (go()) return;
    // filtered out: clear the filters and look again
    filt.q = ""; $("traceSearch").value = ""; filt.routine = true; $("showRoutine").checked = true;
    for (const b of $("agentFilter").querySelectorAll("[data-agent]")) { filt.agents.add(b.dataset.agent); b.classList.add("on"); b.setAttribute("aria-pressed", "true"); }
    refilter(); requestAnimationFrame(() => requestAnimationFrame(go));
  }));
});
