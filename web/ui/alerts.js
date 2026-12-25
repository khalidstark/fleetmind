// Alerts: what is open, what the supervisor did about it, the Alerts panel, and (only once the user switches
// them on) a sound and a browser notification for critical ones. The element that puts a problem in front of
// the supervisor is the briefing (briefing.js); this module only says which problems there are.
import { app, schedule, renderer } from "./core.js";
import { $, cap, esc, setHtml, setText, store, sevIcon } from "./util.js";
import { suggestionHtml } from "./suggest.js";
import { openPanel, setCount, shown, togglePanel } from "./workspace.js";

const SEV_RANK = { critical: 0, warning: 1, info: 2 };
const seen = new Map();          // id -> { escalated, severity }
const localState = new Map();    // id -> "acked" | "resolved" (optimistic until the server agrees)
let seeded = false, filterSev = "all";
const prefs = { sound: store.get("fleetmind.alerts.sound") === "1", notify: store.get("fleetmind.alerts.notify") === "1" };

export const alertsOf = () => (app.st.snap?.fleet.alerts || []).map((a) => localState.has(a.id) && a.state !== "resolved" ? { ...a, state: localState.get(a.id) } : a);
const sevOK = (a) => a.severity === "warning" || a.severity === "critical";
const asks = (a) => (a.suggestion && (a.suggestion.state || "open") === "open" ? 0 : 1);
// Problems nobody has answered yet, the most important first: critical before warning, a decision before a notice, new before old.
export const problems = () => alertsOf().filter((a) => a.state === "raised" && sevOK(a))
  .sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity] || asks(a) - asks(b) || (b.first_tick ?? 0) - (a.first_tick ?? 0));

export function entityText(e) {
  if (!e) return "";
  if (e.kind === "robot") return app.st.snap?.fleet.robots.find((r) => r.id === e.id)?.name || e.id;
  if (e.kind === "cell" && e.cell) return `square (${e.cell.join(", ")})`;
  if (e.kind === "system") return "System";
  return e.id || "";
}
// "Forklift A at 13:34, 2 times": where, when and how often, in plain words
export function whereWhen(a) {
  const where = entityText(a.entity);
  let s = where && a.last_seen ? `${where} at ${a.last_seen}` : where || (a.last_seen ? `At ${a.last_seen}` : "");
  if (a.count > 1) s += `${s ? ", " : ""}${a.count} times`;
  return s;
}

// ------------------------------------------------------------------ incoming state
export function onAlerts(m) {
  const list = m.fleet.alerts; if (!Array.isArray(list)) return;
  for (const a of list) {
    if (a.state === "resolved" || a.state === "acked") localState.delete(a.id);
    const prev = seen.get(a.id), raised = a.state === "raised" && !localState.has(a.id);
    const fire = raised && (!prev ? seeded && sevOK(a) : (a.escalated && !prev.escalated) || (a.severity === "critical" && prev.severity !== "critical"));
    seen.set(a.id, { escalated: !!a.escalated, severity: a.severity });
    if (fire && a.severity === "critical") alarm(a);
  }
  seeded = true; recount();
}
export function resetAlerts() { seen.clear(); localState.clear(); seeded = false; }
// After a reconnect the alerts already there are not news: no sound for them.
export function reseed() { seeded = false; }
function recount() {
  const open = problems();
  app.emit("problems"); countUp(open); schedule("alerts");
}
// the count turns solid only for a critical problem the briefing is not already showing: loud once, not twice
function countUp(open = problems()) {
  setCount("alerts", open.length, open.some((a) => a.severity === "critical" && a.id !== app.st.front), "waiting for you");
  document.body.classList.toggle("alarm", open.some((a) => a.severity === "critical"));      // Logs steps back in the light theme
}
app.on("brief", () => countUp());

// ------------------------------------------------------------------ actions
export function ack(id) {
  if (!app.send({ type: "alert", action: "ack", id })) return app.emit("toast-error", "Not acknowledged: the warehouse is offline.");
  localState.set(id, "acked"); recount();
}
export function resolve(id) {
  if (!app.send({ type: "alert", action: "resolve", id })) return app.emit("toast-error", "Not resolved: the warehouse is offline.");
  localState.set(id, "resolved"); recount();
}
export function showMe(a) {
  const e = a.entity || {};
  app.emit("show-map");
  if (e.kind === "robot") app.select(e.id);
  if (e.kind === "truck") import("./fleet.js").then((m) => { if (app.st.focusTruck !== e.id) m.focusTruck(e.id); });
  app.eachView((v) => v.flyTo?.(e));
}
app.on("ack", (m) => {
  if (m.for !== "alert" || m.ok !== false) return;
  if (m.id) localState.delete(m.id); else localState.clear();
  recount(); app.emit("toast-error", m.error || "The alert could not be changed.");
});
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-alert-act]"); if (!b) return;
  const a = alertsOf().find((x) => x.id === b.dataset.id); if (!a) return;
  if (b.dataset.alertAct === "show") showMe(a);
  if (b.dataset.alertAct === "ack") ack(a.id);
  if (b.dataset.alertAct === "resolve") resolve(a.id);
});

// ------------------------------------------------------------------ sound and browser notifications (opt-in)
let audio = null;
function beep() {
  try {
    audio ||= new (window.AudioContext || window.webkitAudioContext)();
    const t0 = audio.currentTime;
    for (const [f, at] of [[880, 0], [660, 0.18]]) {
      const o = audio.createOscillator(), g = audio.createGain();
      o.type = "sine"; o.frequency.value = f; o.connect(g); g.connect(audio.destination);
      g.gain.setValueAtTime(0.0001, t0 + at); g.gain.exponentialRampToValueAtTime(0.18, t0 + at + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t0 + at + 0.16);
      o.start(t0 + at); o.stop(t0 + at + 0.18);
    }
  } catch {}
}
function alarm(a) {
  if (prefs.sound) beep();
  if (prefs.notify && "Notification" in window && Notification.permission === "granted" && (document.hidden || !document.hasFocus())) {
    try {
      const n = new Notification(`FleetMind: ${a.title}`, { body: [a.detail, whereWhen(a)].filter(Boolean).join("\n"), tag: a.id });
      n.onclick = () => { window.focus(); showMe(a); n.close(); };
    } catch {}
  }
}
$("acSound").checked = prefs.sound;
$("acNotify").checked = prefs.notify && "Notification" in window && Notification.permission === "granted";
$("acSound").addEventListener("change", (e) => {
  prefs.sound = e.target.checked; store.set("fleetmind.alerts.sound", prefs.sound ? "1" : "0");
  if (prefs.sound) beep();   // a sample, and it unlocks audio on this click
});
$("acNotify").addEventListener("change", async (e) => {
  const box = e.target;
  if (!box.checked) { prefs.notify = false; store.set("fleetmind.alerts.notify", "0"); return; }
  if (!("Notification" in window)) { box.checked = false; return app.emit("toast-error", "This browser cannot show notifications."); }
  let p = Notification.permission;
  if (p === "default") p = await Notification.requestPermission().catch(() => "denied");
  if (p !== "granted") { box.checked = false; prefs.notify = false; store.set("fleetmind.alerts.notify", "0"); return app.emit("toast-error", "Notifications are blocked for this site in the browser settings."); }
  prefs.notify = true; store.set("fleetmind.alerts.notify", "1");
});

// ------------------------------------------------------------------ the panel
export const toggleAlerts = () => togglePanel("alerts");
app.on("open-alerts", () => openPanel("alerts", { focus: true }));
app.on("ws", () => schedule("alerts"));
$("acFilters").addEventListener("click", (e) => {
  const b = e.target.closest("[data-sev]"); if (!b) return;
  filterSev = b.dataset.sev;
  for (const x of $("acFilters").querySelectorAll("[data-sev]")) { const on = x === b; x.classList.toggle("on", on); x.setAttribute("aria-pressed", String(on)); }
  schedule("alerts");
});
$("acResolved").addEventListener("change", () => schedule("alerts"));
$("acAckAll").addEventListener("click", () => { for (const a of alertsOf()) if (a.state === "raised") ack(a.id); });

const STATE_WORD = { raised: "New", acked: "Acknowledged", resolved: "Resolved" };
renderer("alerts", () => {
  if (!shown("alerts")) return;
  const raw = app.st.snap?.fleet.alerts, list = alertsOf(), showResolved = $("acResolved").checked;
  const rows = list.filter((a) => (filterSev === "all" || a.severity === filterSev) && (showResolved || a.state !== "resolved"))
    .sort((a, b) => (a.state === "resolved") - (b.state === "resolved") || (a.state === "acked") - (b.state === "acked")
      || (SEV_RANK[a.severity] ?? 3) - (SEV_RANK[b.severity] ?? 3) || String(b.last_seen).localeCompare(String(a.last_seen)));
  const open = list.filter((a) => a.state === "raised" && sevOK(a)).length, acked = list.filter((a) => a.state === "acked").length;
  setText($("acCount"), !raw ? "" : !open && !acked ? "" : acked ? `${open} new and ${acked} acknowledged` : `${open} new`);
  $("acAckAll").disabled = !open;
  let html;
  if (!Array.isArray(raw)) html = `<div class="empty"><b>No alerts from this server</b>This warehouse server does not send alerts yet. Problems still appear in the chat and in How it decided.</div>`;
  else if (!rows.length) html = `<div class="empty"><b>${list.length ? "Nothing matches" : "All clear"}</b>${list.length ? "Try another filter, or show resolved alerts." : "FleetMind is watching batteries, deadlines, aisles and the forklifts' signals. Anything that needs you appears on the floor and here."}</div>`;
  else html = rows.map((a) => `<div class="alert-row ${esc(a.severity)} ${esc(a.state)}" data-id="${esc(a.id)}">
      <div class="ar-head">${sevIcon(a.severity)}<span class="ar-title"><span class="sr">${esc(a.severity)}: </span>${esc(cap(a.title))}</span><span class="ar-state ${esc(a.state)}">${STATE_WORD[a.state] || esc(a.state)}</span></div>
      ${a.detail ? `<div class="ar-detail">${esc(a.detail)}</div>` : ""}
      <div class="ar-meta"><span>${esc(entityText(a.entity))}</span><span>${esc(a.first_seen || "")}${a.last_seen && a.last_seen !== a.first_seen ? ` to ${esc(a.last_seen)}` : ""}</span>
        ${a.count > 1 ? `<span>${a.count} times</span>` : ""}${a.escalated ? `<span class="esc">Escalated</span>` : ""}
        ${a.state === "acked" && a.acked_by ? `<span>by ${esc(a.acked_by)}</span>` : ""}${a.resolved_at ? `<span>resolved ${esc(a.resolved_at)}</span>` : ""}</div>
      ${a.suggestion && a.state !== "resolved" ? suggestionHtml(a.suggestion, { titled: true }) : ""}
      ${a.state !== "resolved" ? `<div class="ar-actions">
        ${a.entity && a.entity.kind !== "system" ? `<button class="small" data-alert-act="show" data-id="${esc(a.id)}">Show me</button>` : ""}
        ${a.state === "raised" ? `<button class="small" data-alert-act="ack" data-id="${esc(a.id)}">Acknowledge</button>` : ""}
        <button class="small" data-alert-act="resolve" data-id="${esc(a.id)}">Resolve</button></div>` : ""}
    </div>`).join("");
  setHtml("acList", html);
});
