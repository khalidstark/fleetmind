// The departure board (trucks), the forklift list and the selected forklift's card.
import { app, schedule, renderer } from "./core.js";
import { $, esc, setHtml, setText, hm, plural, ICONS } from "./util.js";
import { shown } from "./workspace.js";
import { frontAlert } from "./briefing.js";

export const STATUS = { idle: "Idle", moving: "Driving", loading: "Picking up", unloading: "Dropping off", charging: "Charging",
  blocked: "Blocked", error: "Broken down", offline: "No signal", paused: "Paused" };
const BAD = new Set(["offline", "error", "blocked"]);

// ------------------------------------------------------------------ trucks
// One definition of risk. The server's `risk` and `margin_min` win; older servers only give eta and at_risk.
export function truckInfo(t) {
  const done = t.needed > 0 && t.loaded >= t.needed;
  const eta = t.forecast_eta || t.eta || null;
  let margin = typeof t.margin_min === "number" ? t.margin_min : null;
  if (margin === null && !done && eta) { const a = hm(eta), d = hm(t.departs); if (a !== null && d !== null) margin = d - a; }
  let risk = t.risk;
  if (!risk) {
    if (done) risk = "done";
    else if (!t.needed) risk = "idle";
    else if (margin === null) risk = t.at_risk ? "at_risk" : "unknown";
    else risk = margin < 0 ? "late" : margin < 1 ? "at_risk" : margin < 5 ? "tight" : "ok";
  }
  if (!t.needed && risk !== "done") risk = "idle";
  return { done, eta, margin, risk };
}

// One truck on the board: the time it has left is the figure; everything else is small. A truck that will miss
// its departure is a solid block, unless the briefing is announcing that very problem right now.
const figure = (m) => { const a = Math.round(Math.abs(m)); return `<span class="fig${a < 60 ? "" : " hours"}">${a < 60 ? `<b>${a}</b> min` : `<b>${Math.floor(a / 60)}</b> h${a % 60 ? ` <b>${a % 60}</b> min` : ""}`}</span>`; };
function truckCell(t, first) {
  const { done, eta, margin, risk } = truckInfo(t), sel = app.st.focusTruck === t.id ? " sel" : "", said = frontAlert()?.entity?.id === t.id ? ` said${frontAlert().severity === "critical" ? "" : " watch"}` : "";
  let fig, ready = "", note = `departs ${esc(t.departs)}`;
  if (risk === "idle") return `<button class="truck idle${sel}" data-truck="${esc(t.id)}" aria-pressed="${!!sel}"><span class="tn">${esc(t.id)}</span><span class="tt">Nothing ordered, ${note}</span></button>`;
  if (done) { fig = "Loaded"; if (t.done) ready = `At ${esc(t.done)}`; }
  else if (t.hold) fig = "On hold";
  else if (margin !== null) { fig = `${figure(margin)} ${margin < 0 ? "<span>late</span>" : `<span class="spare">to spare</span>`}`; ready = `Ready ${esc(eta)}`; }
  else fig = risk === "at_risk" ? "Will miss its time" : "Waiting for a forklift";
  const extra = [t.late && !done && "driver late", t.pinned && !done && "put first by you", !t.pinned && first && "goes first"].filter(Boolean).join(", ");
  const pct = Math.round((100 * t.loaded) / Math.max(1, t.needed)), label = `${t.id}: ${fig.replace(/<[^>]+>/g, "")}. ${t.loaded} of ${t.needed} loaded, ${ready ? `${ready.toLowerCase()}, ` : ""}${note}${extra ? `, ${extra}` : ""}`;
  return `<button class="truck r-${risk}${sel}${said}" data-truck="${esc(t.id)}" aria-pressed="${!!sel}" aria-label="${esc(label)}">
    <span class="tn">${esc(t.id)}</span><span class="tc">${t.loaded} of ${t.needed}</span>
    <span class="tf${/<b>/.test(fig) ? "" : " word"}">${fig}</span>
    <span class="meter" aria-hidden="true"><i style="width:${pct}%"></i></span>
    <span class="tt">${ready ? `<span class="tr">${ready}</span>` : ""}<span class="td">${ready ? note : note[0].toUpperCase() + note.slice(1)}</span>${extra ? `<span class="td">${extra[0].toUpperCase() + extra.slice(1)}</span>` : ""}</span></button>`;
}

renderer("trucks", () => {
  const m = app.st.snap; if (!m) return;
  const trucks = m.fleet.trucks;
  const active = trucks.filter((t) => t.needed > 0 && t.loaded < t.needed && !t.hold);
  const order = [...trucks].sort((a, b) => {
    const ra = a.needed > 0 ? (a.loaded >= a.needed ? 1 : 0) : 2, rb = b.needed > 0 ? (b.loaded >= b.needed ? 1 : 0) : 2;
    return ra - rb || (ra === 0 ? (a.priority ?? 9) - (b.priority ?? 9) : 0) || a.id.localeCompare(b.id, undefined, { numeric: true });
  });
  setHtml("trucks", order.map((t) => truckCell(t, active.length > 1 && active[0].id === t.id)).join("")
    || `<div class="empty">No trucks at the doors.</div>`);
  const loading = trucks.filter((t) => t.needed > 0 && t.loaded < t.needed).length;
  setText($("docksSub"), loading ? `${loading} loading` : "");
  $("trucks").style.setProperty("--n", Math.min(6, trucks.length));
});

app.on("brief", () => schedule("trucks", "fleet"));
$("trucks").addEventListener("click", (e) => {
  const b = e.target.closest("[data-truck]"); if (!b) return;
  focusTruck(app.st.focusTruck === b.dataset.truck ? null : b.dataset.truck);
});
export function focusTruck(id) {
  app.st.focusTruck = id;
  if (id) app.eachView((v) => v.flyTo?.({ kind: "truck", id }));
  app.eachView((v) => { if ("focusTruck" in v || v.setFocusTruck) v.setFocusTruck?.(id); });
  app.emit("focusTruck", id);
  schedule("trucks");
}

// ------------------------------------------------------------------ forklifts
export function robotJob(f, w, tasks) {
  if (f.job && f.online && !f.broken) return /^\d+ of \d+ for /.test(f.job) ? `Pallet ${f.job}` : f.job;
  const t = tasks[f.task];
  const status = !f.online ? "offline" : w.status || f.status;
  if (!f.online) return "Not reporting. Its tasks are paused.";
  if (f.broken) return "Needs a technician";
  if (f.load) return `Carrying a pallet to ${f.load.truck}`;
  if (status === "charging") return "On the charger";
  if (f.wants_charge) return "Heading to a charger";
  if (f.purpose && f.purpose.startsWith("yield:")) return "Waiting at parking for a clear aisle";
  if (t) return `Shelf ${t.shelf} to ${t.truck}` + (f.queue.length > 1 ? `, ${f.queue.length - 1} more queued` : "");
  if (f.purpose === "home") return "Returning to parking";
  return "Parked";
}
const battClass = (b) => (b < 20 ? "low" : b < 40 ? "mid" : "");

// A forklift in trouble stands first in the list until it is put right: no signal and broken down, then low battery,
// then stalled or blocked. Within each, and for the others, the letters keep their order.
// Being on the charger is being put right. The order holds still under the pointer.
const trouble = (f, status, b) => (status === "offline" || status === "error" || f.broken ? 1 : b < 20 && status !== "charging" ? 2 : BAD.has(status) || f.stalled ? 3 : 0);
let first = "";
// What a forklift is doing, for the list and its card. A routine status is said once it has lasted a second, so one that only
// passes ("Waiting for its route") is not flashed; trouble, and its end, is said at once. When nothing lasts, as at 20x, the
// newest is said every three seconds.
const HOLD = 1000, said = new Map();
let saidFor = null, recheck = 0;
function doing(f, w, tasks) {
  if (saidFor !== app.st.generation) { said.clear(); saidFor = app.st.generation; }
  const status = !f.online ? "offline" : w.status || f.status, bad = trouble(f, status, Math.round(w.battery ?? f.battery)) > 0, now = performance.now();
  const word = f.stalled ? "Stalled" : status === "idle" && f.job && !f.broken ? "Waiting for its route" : STATUS[status] || status, job = robotJob(f, w, tasks), key = `${word}|${job}`;
  let s = said.get(f.id); if (!s) said.set(f.id, s = { word, job, key, next: key, since: now, behind: 0, bad });
  if (key !== s.next) { s.next = key; s.since = now; }
  if (key === s.key) s.behind = 0;
  else {
    s.behind ||= now;
    if (bad || s.bad || now - s.since >= HOLD || now - s.behind >= 3 * HOLD) Object.assign(s, { word, job, key, behind: 0 });
    else recheck ||= setTimeout(() => { recheck = 0; schedule("fleet"); }, HOLD + 20 - (now - s.since));      // one timer for all: the next look
  }
  s.bad = bad; return s;
}
$("fleet").addEventListener("pointerleave", () => schedule("fleet"));
renderer("fleet", () => {
  const m = app.st.snap; if (!m) return;
  const truth = Object.fromEntries(m.world.robots.map((r) => [r.id, r])), tasks = Object.fromEntries(m.fleet.tasks.map((t) => [t.id, t])), view = app.view;
  const help = m.fleet.robots.map((f) => { const w = truth[f.id] || {}; return [f.id, trouble(f, !f.online ? "offline" : w.status || f.status, Math.round(w.battery ?? f.battery))]; }).filter((x) => x[1]).sort((a, b) => a[1] - b[1]).map((x) => x[0]).join();
  const moved = help !== first && !$("fleet").matches(":hover"); if (moved) first = help;
  const top = first.split(","), rank = (f) => (top.indexOf(f.id) + 1 || 99), list = [...m.fleet.robots].sort((a, b) => rank(a) - rank(b));
  setHtml("fleet", list.map((f) => {
    const w = truth[f.id] || {}, status = !f.online ? "offline" : w.status || f.status, sel = view.selected === f.id, b = Math.round(w.battery ?? f.battery);
    const bad = BAD.has(status) || f.stalled, { word, job } = doing(f, w, tasks);
    return `<button class="fork${sel ? " sel" : ""}${bad ? " bad" : ""}${bad && frontAlert()?.entity?.id === f.id ? " said" : ""}" data-id="${f.id}" aria-pressed="${sel}" aria-label="${esc(`${f.name}: ${word}, battery ${b}%. ${job}`)}">
      <span class="dot" style="background:${view.colours?.[f.id] || "#ccc"}" aria-hidden="true">${esc(f.name.split(" ").pop())}</span>
      <span class="fs">${word}</span><span class="fj">${esc(job)}</span><span class="fb ${battClass(b)}">${b}%</span></button>`;
  }).join(""));
  if (moved && help) $("fleet").scrollTop = 0;
  $("fleet").classList.toggle("picked", !!view.selected);
  hostCard(); renderCard(m, truth, tasks);
});
// The card stands in the Forklifts panel; when that panel is away it stands on the floor instead.
function hostCard() { const to = shown("forklifts") ? $("cardHost") : $("floatCard"); if ($("robotCard").parentElement !== to) to.appendChild($("robotCard")); }
app.on("ws", () => schedule("fleet"));

// The card is built once per forklift (and when its buttons change) and then updated in place,
// so focus and hover survive battery ticks.
let cardKey = "", refs = null;
function renderCard(m, truth, tasks) {
  const box = $("robotCard"), id = app.view.selected;
  const f = id && m.fleet.robots.find((r) => r.id === id);
  if (!f) { if (cardKey) { box.hidden = true; box.innerHTML = ""; cardKey = ""; } return; }
  const w = truth[f.id] || {};
  const canFollow = !!app.views["3d"]?.follow && shown("floor3d");
  const key = [f.id, !!w.broken, !!w.offline, canFollow].join("|");
  if (key !== cardKey) {
    cardKey = key; box.hidden = false;
    box.innerHTML = `<div data-id="${f.id}">
      <div class="rc-head"><span class="dot" style="background:${app.view.colours?.[f.id] || "#ccc"}" aria-hidden="true">${esc(f.name.split(" ").pop())}</span>
        <span class="rc-name">${esc(f.name)}</span><span class="rc-status" data-r="status"></span>
        <button class="iconbtn rc-close" data-act="close" aria-label="Deselect ${esc(f.name)}">${ICONS.x}</button></div>
      <div class="rc-job" data-r="job"></div>
      <div class="rc-facts">
        <div><b data-r="route"></b><span>Route</span></div>
        <div><b data-r="eta"></b><span>Drop-off</span></div>
        <div><b data-r="queue"></b><span>Queued</span></div>
      </div>
      <div class="batt"><div class="batt-bar" role="meter" aria-label="Battery" aria-valuemin="0" aria-valuemax="100" data-r="bmeter"><i data-r="bar"></i></div><span data-r="batt"></span></div>
      <div class="robot-actions">
        ${canFollow ? `<button data-act="follow" aria-pressed="false">Follow</button>` : ""}
        <button data-ev="${w.broken ? "repair" : "breakdown"}">${w.broken ? "Repair" : "Break down"}</button>
        <button data-ev="${w.offline ? "reconnect" : "disconnect"}">${w.offline ? "Reconnect" : "Cut connection"}</button>
        <button data-ev="drain">Drain battery</button>
      </div></div>`;
    refs = Object.fromEntries([...box.querySelectorAll("[data-r]")].map((n) => [n.dataset.r, n]));
    const fb = box.querySelector('[data-act="follow"]');
    if (fb && app.st.following === f.id) { fb.classList.add("on"); fb.setAttribute("aria-pressed", "true"); }
  }
  const status = !f.online ? "offline" : w.status || f.status;
  const b = Math.round(w.battery ?? f.battery);
  const now = doing(f, w, tasks);
  setText(refs.status, now.word);
  refs.status.className = "rc-status" + (BAD.has(status) || f.stalled ? " bad" : "");
  setText(refs.job, now.job);
  const len = f.route_len ?? (f.route ? f.route.length : 0);
  setText(refs.route, len ? `${len} squares` : "None");
  setText(refs.eta, f.eta_drop || (f.load ? "soon" : "None"));
  setText(refs.queue, String(f.queue?.length || 0));
  refs.bar.style.width = b + "%"; refs.bar.className = battClass(b);
  refs.bmeter.setAttribute("aria-valuenow", String(b));
  setText(refs.batt, `${b}%`);
}

$("fleet").addEventListener("click", (e) => {
  const pill = e.target.closest(".fork"); if (!pill) return;
  app.select(app.view.selected === pill.dataset.id ? null : pill.dataset.id);
});
$("robotCard").addEventListener("click", (e) => {
  const card = e.target.closest("[data-id]"); if (!card) return;
  const ev = e.target.closest("button[data-ev]"), act = e.target.closest("button[data-act]");
  if (ev) app.send({ type: "event", kind: ev.dataset.ev, robot: card.dataset.id });
  if (act?.dataset.act === "close") app.select(null);
  if (act?.dataset.act === "follow") {
    const on = app.st.following !== card.dataset.id;
    app.st.following = on ? card.dataset.id : null;
    app.views["3d"]?.follow?.(app.st.following);
    act.classList.toggle("on", on); act.setAttribute("aria-pressed", String(on));
  }
});
