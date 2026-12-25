// The top bar's live parts (clock, run controls, status chips, autonomy), the KPI strip and the agent-loop stepper.
import { app, schedule, renderer, everyFrame } from "./core.js";
import { $, esc, setHtml, setText, ICONS } from "./util.js";
import { problems } from "./alerts.js";

// ------------------------------------------------------------------ top bar
renderer("top", () => {
  const m = app.st.snap; if (!m) return;
  const clock = $("clock"); setText(clock, m.fleet.time); clock.classList.remove("loading");
  const pb = $("pauseBtn"), paused = !m.running;
  if (pb.dataset.paused !== String(paused)) {
    pb.dataset.paused = String(paused);
    pb.innerHTML = `${paused ? ICONS.play : ICONS.pause}<span>${paused ? "Resume" : "Pause"}</span>`;
    pb.classList.toggle("on", paused); pb.setAttribute("aria-pressed", String(paused)); pb.setAttribute("aria-label", paused ? "Resume" : "Pause");
  }
  for (const b of document.querySelectorAll(".speed")) {
    const on = Number(b.dataset.speed) === m.speed;
    b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on));
  }
  renderChips(m);
  renderAutonomy(m.fleet.autonomy);
});

function renderChips(m) {
  const init = app.st.init || {}, h = m.fleet.health || {};
  const mode = init.llm_mode;
  const llmName = h.llm || ({ muse: "Muse Spark", claude: "Claude" }[mode]) || "Built-in rules";
  const usesModel = h.llm ? !/rules/i.test(h.llm) : mode && mode !== "rules";
  const llm = $("chipLlm");
  // a plain sentence in More; it stands in the bottom bar only while something is wrong
  let cls = "", val = usesModel ? `${llmName} reads the orders` : "Rules read the orders";
  if (h.llm_fallback) { cls = "degraded"; val = `Rules took over from ${llmName}`; }
  llm.className = "schip " + cls; setText(llm.querySelector(".schip-val"), val);
  llm.dataset.tip = (usesModel ? `${init.llm || llmName} reads the supervisor's orders.` : "No language model key is set, so built-in rules read the orders.\nSet MODEL_API_KEY (Muse) or ANTHROPIC_API_KEY (Claude).")
    + (h.llm_fallback ? "\nThe model did not answer the last time; the rules took over." : "");
  llm.setAttribute("aria-label", val); llm.hidden = !h.llm_fallback; setText($("sysLlm"), val); $("sysLlm").title = llm.dataset.tip;
  const busName = h.bus || ((init.bus || "").startsWith("MQTT") ? "mqtt" : "memory");
  const mqtt = /mqtt/i.test(busName), busOk = h.bus_ok !== false;
  const bus = $("chipBus");
  bus.className = "schip" + (!busOk ? " bad" : "");
  const bval = !busOk ? "Message broker down" : mqtt ? "MQTT message bus" : "In-process message bus";
  setText(bus.querySelector(".schip-val"), bval);
  bus.dataset.tip = !busOk ? "The MQTT broker is not answering. Orders cannot reach the forklifts." : init.bus || "Message bus";
  bus.setAttribute("aria-label", bval); bus.hidden = busOk; setText($("sysBus"), bval); $("sysBus").title = bus.dataset.tip;
}

// ------------------------------------------------------------------ autonomy
const LEVELS = { suggest: "Suggest", notify: "Notify", auto: "Auto" };
const pendingAuto = {};
function renderAutonomy(a) {
  a = { deadline: "suggest", charging: "suggest", ...(a || {}), ...pendingAuto };
  const vals = new Set([a.deadline, a.charging]);
  setText($("autonomyLabel"), vals.size === 1 ? LEVELS[a.deadline] || a.deadline : "Mixed");
  for (const row of document.querySelectorAll(".auto-row")) {
    for (const b of row.querySelectorAll("button")) {
      const on = a[row.dataset.rule] === b.dataset.level;
      b.classList.toggle("on", on); b.setAttribute("aria-checked", String(on));
    }
  }
}
document.querySelector(".autonomy-list").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-level]"); if (!b) return;
  const rule = b.closest(".auto-row").dataset.rule, level = b.dataset.level;
  if (!app.send({ type: "autonomy", rule, level })) return app.emit("toast-error", "Not changed: the warehouse is offline.");
  pendingAuto[rule] = level; renderAutonomy(app.st.snap?.fleet.autonomy);
  setTimeout(() => { delete pendingAuto[rule]; schedule("top"); }, 1500);
});
app.on("ack", (m) => {
  if (m.for === "autonomy" && m.ok === false) {
    for (const k of Object.keys(pendingAuto)) delete pendingAuto[k];
    schedule("top");
    app.emit("toast-error", m.error || "This server cannot change the autonomy level yet.");
  }
});

// ------------------------------------------------------------------ KPI strip
renderer("kpis", () => {
  const m = app.st.snap; if (!m) return;
  const k = m.fleet.kpi, trucks = m.fleet.trucks;
  const need = trucks.reduce((s, t) => s + t.needed, 0), loaded = trucks.reduce((s, t) => s + Math.min(t.loaded, t.needed), 0);
  const alerts = Array.isArray(m.fleet.alerts) ? problems().length : null;      // the one rule for counting: warning or critical, not answered yet
  const items = [
    { v: k.delivered, sub: need ? `of ${need}` : "", l: "Pallets loaded", bar: need ? loaded / need : null },
    { v: k.open, l: "Open tasks" },
    { v: `${k.utilisation}<small>%</small>`, l: "Utilisation", bar: k.utilisation / 100 },
    { v: k.incidents, l: "Incidents" },
    { v: k.auto_resolved, l: "Auto-resolved", cls: "optional" },
  ];
  if (alerts !== null) items.push({ v: alerts, l: "New alerts", cls: "clickable", id: "kpiAlerts" });
  items.push({ v: `${k.plan_ms}<small>ms</small>`, l: "Avg plan time", cls: "optional" });
  setHtml("kpiStrip", items.map((i) => `<div class="kpi ${i.cls || ""}"${i.id ? ` id="${i.id}" role="button" tabindex="0" aria-label="${i.v} new alerts. Open Alerts"` : ""}>
    <span class="v">${i.v}${i.sub ? `<small>${esc(i.sub)}</small>` : ""}</span><span class="l">${i.l}</span>
    </div>`).join(""));
  $("kpiStrip").classList.remove("loading");
});
$("kpiStrip").addEventListener("click", (e) => { if (e.target.closest("#kpiAlerts")) app.emit("open-alerts"); });
$("kpiStrip").addEventListener("keydown", (e) => { if ((e.key === "Enter" || e.key === " ") && e.target.closest("#kpiAlerts")) { e.preventDefault(); app.emit("open-alerts"); } });

// ------------------------------------------------------------------ agent loop stepper
// One queue and one frame callback for the lights, not a timer per event. The last step stays marked.
const queue = [];
let lastQueued = 0, lastReplan = null, stopTicker = null;
export function lightSteps(steps) {
  const now = performance.now();
  for (const step of steps) {
    lastQueued = Math.max(now, lastQueued + 230);
    queue.push({ step, at: lastQueued });
  }
  if (!stopTicker) stopTicker = everyFrame(tick);
}
const lit = new Map();   // step -> until
function tick(now) {
  while (queue.length && queue[0].at <= now) {
    const { step } = queue.shift();
    const li = document.querySelector(`.loop li[data-step="${step}"]`); if (!li) continue;
    document.querySelectorAll(".loop li.last").forEach((n) => n.classList.remove("last"));
    li.classList.add("lit", "last"); lit.set(li, now + 900);
    if (step === "replan") { lastReplan = Date.now(); updateAgo(); }
  }
  for (const [li, until] of lit) if (until <= now) { li.classList.remove("lit"); lit.delete(li); }
  if (!queue.length && !lit.size) { stopTicker = null; return false; }
}
function updateAgo() {
  if (!lastReplan) return setText($("replanAgo"), "");
  const s = Math.round((Date.now() - lastReplan) / 1000);
  setText($("replanAgo"), s < 2 ? "re-planned just now" : s < 90 ? `last re-plan ${s} s ago` : `last re-plan ${Math.round(s / 60)} min ago`);
}
setInterval(updateAgo, 1000);
export function setPlanNote(text) { setText($("planNote"), text); }
export function resetLoop() {
  queue.length = 0; lastReplan = null; updateAgo();
  document.querySelectorAll(".loop li").forEach((n) => n.classList.remove("lit", "last"));
  setPlanNote("Planner and two solvers");
}
