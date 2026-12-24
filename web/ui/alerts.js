// The alert centre: bell and count, the panel with filters, toasts over the map with Show me and Acknowledge,
// and (only once the user switches them on) a sound and a browser notification for critical alerts.
import { app, schedule, renderer } from "./core.js";
import { $, esc, setHtml, setText, store, ICONS, sevIcon } from "./util.js";
import { suggestionHtml } from "./suggest.js";

const SEV_RANK = { critical: 0, warning: 1, info: 2 };
const seen = new Map();          // id -> { state, escalated, severity }
const localState = new Map();    // id -> "acked" | "resolved" (optimistic until the server agrees)
const toasts = new Map();        // id -> { el, until, alert }
let seeded = false, filterSev = "all";
const prefs = { sound: store.get("fleetmind.alerts.sound") === "1", notify: store.get("fleetmind.alerts.notify") === "1" };

const alertsOf = () => (app.st.snap?.fleet.alerts || []).map((a) => localState.has(a.id) && a.state !== "resolved" ? { ...a, state: localState.get(a.id) } : a);
const sevOK = (a) => a.severity === "warning" || a.severity === "critical";

export function entityText(e) {
  if (!e) return "";
  const m = app.st.snap;
  if (e.kind === "robot") return m?.fleet.robots.find((r) => r.id === e.id)?.name || e.id;
  if (e.kind === "truck") return e.id;
  if (e.kind === "aisle") return e.id;
  if (e.kind === "cell" && e.cell) return `square (${e.cell.join(", ")})`;
  if (e.kind === "system") return "System";
  return e.id || "";
}

// "Forklift A at 13:34, 2 times": where, when and how often, in plain words
function whereWhen(a) {
  const where = entityText(a.entity);
  let s = where && a.last_seen ? `${where} at ${a.last_seen}` : where || (a.last_seen ? `At ${a.last_seen}` : "");
  if (a.count > 1) s += `${s ? ", " : ""}${a.count} times`;
  return s;
}

// ------------------------------------------------------------------ incoming state
export function onAlerts(m) {
  const list = m.fleet.alerts;
  if (!Array.isArray(list)) { updateBell(m); return; }
  let rang = false;
  for (const a of list) {
    if (a.state === "resolved" || a.state === "acked") localState.delete(a.id);
    const prev = seen.get(a.id);
    const raised = a.state === "raised" && !localState.has(a.id);
    let fire = false;
    if (!prev) fire = seeded && raised && sevOK(a);
    else if (raised && a.escalated && !prev.escalated) fire = true;
    else if (raised && a.severity === "critical" && prev.severity !== "critical") fire = true;
    seen.set(a.id, { state: a.state, escalated: !!a.escalated, severity: a.severity });
    if (fire) { showToast(a); rang = true; if (a.severity === "critical") alarm(a); }
    if (!raised && toasts.has(a.id)) dropToast(a.id);
  }
  const ids = new Set(list.map((a) => a.id));
  for (const id of toasts.keys()) if (!ids.has(id)) dropToast(id);
  seeded = true;
  updateBell(m, rang);
  schedule("toasts");
  if (!$("alertCentre").hidden) schedule("alerts");
}
export function resetAlerts() { seen.clear(); localState.clear(); for (const id of [...toasts.keys()]) dropToast(id); seeded = false; }
// After a reconnect or a new warehouse, the alerts already there are not news: they go in the centre, not in toasts.
export function reseed() { seeded = false; }

function updateBell(m, rang) {
  const list = alertsOf();
  const n = m.fleet.alerts_unacked ?? list.filter((a) => a.state === "raised" && sevOK(a)).length;
  const crit = list.some((a) => a.state === "raised" && a.severity === "critical");
  const b = $("bellBadge");
  b.hidden = !n; setText(b, n > 99 ? "99+" : String(n));
  b.classList.toggle("info", !crit);
  $("bellBtn").setAttribute("aria-label", n ? `Alerts, ${n} not acknowledged${crit ? ", including critical" : ""}` : "Alerts, none waiting");
  $("bellBtn").title = $("bellBtn").getAttribute("aria-label");
  if (rang) { const bell = $("bellBtn"); bell.classList.remove("ring"); void bell.offsetWidth; bell.classList.add("ring"); }
}

// ------------------------------------------------------------------ actions
export function ack(id) {
  if (!app.send({ type: "alert", action: "ack", id })) return app.emit("toast-error", "Not acknowledged: the warehouse is offline.");
  localState.set(id, "acked"); dropToast(id); schedule("alerts"); if (app.st.snap) updateBell(app.st.snap);
}
export function resolve(id) {
  if (!app.send({ type: "alert", action: "resolve", id })) return app.emit("toast-error", "Not resolved: the warehouse is offline.");
  localState.set(id, "resolved"); dropToast(id); schedule("alerts"); if (app.st.snap) updateBell(app.st.snap);
}
export function showMe(a) {
  const e = a.entity || {};
  app.emit("show-map");
  if (e.kind === "robot") app.select(e.id);
  if (e.kind === "truck") import("./fleet.js").then((m) => { if (app.st.focusTruck !== e.id) m.focusTruck(e.id); });
  app.eachView((v) => v.flyTo?.(e));
}
app.on("ack", (m) => {
  if (m.for !== "alert") return;
  if (m.ok === false) {
    if (m.id) localState.delete(m.id); else localState.clear();
    schedule("alerts", "toasts"); if (app.st.snap) updateBell(app.st.snap);
    app.emit("toast-error", m.error || "The alert could not be changed.");
  }
});
const byId = (id) => alertsOf().find((a) => a.id === id);
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-alert-act]"); if (!b) return;
  const id = b.dataset.id, a = byId(id) || toasts.get(id)?.alert; if (!a) return;
  const act = b.dataset.alertAct;
  if (act === "show") showMe(a);
  if (act === "ack") ack(id);
  if (act === "resolve") resolve(id);
  if (act === "dismiss") dropToast(id);
  if (act === "centre") openCentre();
});

// ------------------------------------------------------------------ toasts
const TOAST_MS = 14000, MAX_TOASTS = 3;
function showToast(a) {
  const held = toasts.get(a.id)?.el.contains(document.activeElement) ? document.activeElement.dataset.alertAct : null;
  dropToast(a.id, true);
  const el = document.createElement("div");
  el.className = `toast ${a.severity}`;
  el.setAttribute("role", a.severity === "critical" ? "alert" : "status");
  el.dataset.id = a.id;
  el.addEventListener("mouseenter", () => { const t = toasts.get(a.id); if (t) t.hover = true; });
  el.addEventListener("mouseleave", () => { const t = toasts.get(a.id); if (t) { t.hover = false; t.until = Math.max(t.until, Date.now() + 4000); } });
  // keyboard focus inside keeps it open, like the pointer does
  el.addEventListener("focusin", () => { const t = toasts.get(a.id); if (t) t.hover = true; });
  el.addEventListener("focusout", (e) => { const t = toasts.get(a.id); if (t && !el.contains(e.relatedTarget)) { t.hover = false; t.until = Math.max(t.until, Date.now() + 4000); } });
  toasts.set(a.id, { el, alert: a, held, until: a.severity === "critical" ? Infinity : Date.now() + TOAST_MS });
  $("toasts").prepend(el);
}
function dropToast(id, instant = false) {
  const t = toasts.get(id); if (!t) return;
  toasts.delete(id);
  if (instant) { t.el.remove(); return; }
  if (t.el.contains(document.activeElement)) {      // answered with the keyboard: go on to the next one, else the bell
    const next = [...toasts.values()].reverse().find((x) => !x.el.hidden && x.el.querySelector("button"));
    (next ? next.el.querySelector("button") : $("bellBtn")).focus({ preventScroll: true });
  }
  t.el.classList.add("out"); setTimeout(() => t.el.remove(), 220);
}
renderer("toasts", () => {
  const now = Date.now();
  let i = 0;
  for (const [id, t] of toasts) {
    if (!t.hover && t.until < now) { dropToast(id); continue; }
    const a = byId(id) || t.alert; t.alert = a;
    t.el.hidden = i++ >= MAX_TOASTS;
    setHtml(t.el, `<div class="toast-head">${sevIcon(a.severity)}<div class="toast-title">${a.escalated ? "Still open: " : ""}${esc(a.title)}</div></div>
      ${a.detail ? `<div class="toast-detail">${esc(a.detail)}</div>` : ""}
      <div class="toast-meta">${esc(whereWhen(a))}</div>
      ${a.suggestion && (a.suggestion.state || "open") === "open" ? `<div class="sugg-wrap">${suggestionHtml(a.suggestion, { compact: true })}</div>` : ""}
      <div class="toast-actions">
        ${a.entity && a.entity.kind !== "system" ? `<button class="small" data-alert-act="show" data-id="${esc(id)}">${ICONS.target}Show me</button>` : ""}
        <button class="small primary" data-alert-act="ack" data-id="${esc(id)}">Acknowledge</button>
      </div>
      <button class="iconbtn toast-x" data-alert-act="dismiss" data-id="${esc(id)}" aria-label="Hide this toast">${ICONS.x}</button>`);
    if (t.held) { (t.el.querySelector(`[data-alert-act="${t.held}"]`) || t.el.querySelector("button"))?.focus({ preventScroll: true }); t.held = null; }
  }
  const extra = Math.max(0, toasts.size - MAX_TOASTS);
  let more = $("toasts").querySelector(".toast-more");
  if (extra && !more) { more = document.createElement("button"); more.className = "small toast-more"; more.dataset.alertAct = "centre"; more.style.pointerEvents = "auto"; $("toasts").appendChild(more); }
  if (more) { if (extra) setText(more, `${extra} more in the alert centre`); else more.remove(); }
});
setInterval(() => { if (toasts.size) schedule("toasts"); }, 1000);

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

// ------------------------------------------------------------------ the centre
let lastFocus = null;
export function openCentre() {
  const c = $("alertCentre"); if (!c.hidden) return;
  lastFocus = document.activeElement;
  c.hidden = false; $("bellBtn").setAttribute("aria-expanded", "true");
  schedule("alerts");
  requestAnimationFrame(() => (c.querySelector(".alert-row button") || $("acClose")).focus());
}
export function closeCentre(restore = true) {
  const c = $("alertCentre"); if (c.hidden) return;
  c.hidden = true; $("bellBtn").setAttribute("aria-expanded", "false");
  if (restore && c.contains(document.activeElement)) (lastFocus?.isConnected ? lastFocus : $("bellBtn")).focus();
}
export const centreOpen = () => !$("alertCentre").hidden;
$("bellBtn").addEventListener("click", (e) => { e.stopPropagation(); centreOpen() ? closeCentre() : openCentre(); });
$("acClose").addEventListener("click", () => closeCentre());
app.on("open-alerts", openCentre);
document.addEventListener("click", (e) => {
  if (centreOpen() && !e.target.closest("#alertCentre") && !e.target.closest("#bellBtn") && !e.target.closest(".toast") && !e.target.closest("#kpiAlerts")) closeCentre(false);
});
$("alertCentre").addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); closeCentre(); } });
$("alertCentre").querySelector(".ac-filters").addEventListener("click", (e) => {
  const b = e.target.closest("[data-sev]"); if (!b) return;
  filterSev = b.dataset.sev;
  for (const x of document.querySelectorAll(".ac-filters [data-sev]")) { const on = x === b; x.classList.toggle("on", on); x.setAttribute("aria-pressed", String(on)); }
  schedule("alerts");
});
$("acResolved").addEventListener("change", () => schedule("alerts"));
$("acAckAll").addEventListener("click", () => { for (const a of alertsOf()) if (a.state === "raised") ack(a.id); });

const STATE_WORD = { raised: "New", acked: "Acknowledged", resolved: "Resolved" };
renderer("alerts", () => {
  if (!centreOpen()) return;
  const raw = app.st.snap?.fleet.alerts;
  const list = alertsOf();
  const showResolved = $("acResolved").checked;
  const rows = list.filter((a) => (filterSev === "all" || a.severity === filterSev) && (showResolved || a.state !== "resolved"))
    .sort((a, b) => (a.state === "resolved") - (b.state === "resolved") || (a.state === "acked") - (b.state === "acked")
      || (SEV_RANK[a.severity] ?? 3) - (SEV_RANK[b.severity] ?? 3) || String(b.last_seen).localeCompare(String(a.last_seen)));
  const open = list.filter((a) => a.state === "raised").length;
  const acked = list.filter((a) => a.state === "acked").length;
  setText($("acCount"), !raw ? "" : !open && !acked ? "" : acked ? `${open} new and ${acked} acknowledged` : `${open} new`);
  $("acAckAll").disabled = !open;
  let html;
  if (!Array.isArray(raw)) html = `<div class="ac-empty"><b>No alerts from this server</b>This warehouse server does not send alerts yet. Problems still appear in the chat and in How it decided.</div>`;
  else if (!rows.length) html = `<div class="ac-empty"><b>${list.length ? "Nothing matches" : "All clear"}</b>${list.length ? "Try another filter, or show resolved alerts." : "FleetMind is watching batteries, deadlines, aisles and the forklifts' signals. Anything that needs you appears here."}</div>`;
  else html = rows.map((a) => `<div class="alert-row ${esc(a.severity)} ${esc(a.state)}" data-id="${esc(a.id)}">
      <div class="ar-head">${sevIcon(a.severity)}<span class="ar-title"><span class="sr">${esc(a.severity)}: </span>${esc(a.title)}</span><span class="ar-state ${esc(a.state)}">${STATE_WORD[a.state] || esc(a.state)}</span></div>
      ${a.detail ? `<div class="ar-detail">${esc(a.detail)}</div>` : ""}
      <div class="ar-meta"><span>${esc(entityText(a.entity))}</span><span>${esc(a.first_seen || "")}${a.last_seen && a.last_seen !== a.first_seen ? `–${esc(a.last_seen)}` : ""}</span>
        ${a.count > 1 ? `<span>${a.count} times</span>` : ""}${a.escalated ? `<span class="esc">Escalated</span>` : ""}
        ${a.state === "acked" && a.acked_by ? `<span>by ${esc(a.acked_by)}</span>` : ""}${a.resolved_at ? `<span>resolved ${esc(a.resolved_at)}</span>` : ""}</div>
      ${a.suggestion && a.state !== "resolved" ? suggestionHtml(a.suggestion) : ""}
      ${a.state !== "resolved" ? `<div class="ar-actions">
        ${a.entity && a.entity.kind !== "system" ? `<button class="small" data-alert-act="show" data-id="${esc(a.id)}">${ICONS.target}Show me</button>` : ""}
        ${a.state === "raised" ? `<button class="small primary" data-alert-act="ack" data-id="${esc(a.id)}">Acknowledge</button>` : ""}
        <button class="small ghost" data-alert-act="resolve" data-id="${esc(a.id)}">Resolve</button></div>` : ""}
    </div>`).join("");
  setHtml("acList", html);
});
