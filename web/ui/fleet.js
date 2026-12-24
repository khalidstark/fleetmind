// Trucks rail, forklift pills and the selected forklift's card.
import { app, schedule, renderer } from "./core.js";
import { $, esc, setHtml, setText, hm, minsText, plural, ICONS } from "./util.js";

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

function truckCard(t, first) {
  const { done, eta, margin, risk } = truckInfo(t);
  const sel = app.st.focusTruck === t.id ? " sel" : "";
  if (risk === "idle") {
    return `<button class="truck idle${sel}" data-truck="${esc(t.id)}" aria-pressed="${!!sel}">
      <div class="truck-head"><span class="truck-name">${esc(t.id)}</span><span class="truck-count">departs ${esc(t.departs)}</span></div>
      <div class="truck-note">No pallets ordered</div></button>`;
  }
  let fig, note;
  if (done) { fig = `${ICONS.check}Loaded${t.done ? " at " + esc(t.done) : ""}`; note = `${plural(t.loaded, "pallet")}, departs ${esc(t.departs)}`; }
  else if (t.hold) { fig = `${ICONS.pause}On hold`; note = `Departs ${esc(t.departs)}`; }
  else if (margin !== null) {
    const late = margin < 0;
    fig = `${late ? ICONS.stop : risk === "at_risk" || risk === "tight" ? ICONS.warn : ICONS.clock}${minsText(margin)} ${late ? "late" : "spare"}`;
    note = `Ready about <b>${esc(eta)}</b>, departs ${esc(t.departs)}`;
  } else {
    fig = risk === "at_risk" ? `${ICONS.warn}Will miss ${esc(t.departs)}` : `${ICONS.clock}Waiting for a forklift`;
    note = `Departs ${esc(t.departs)}`;
  }
  let tags = "";
  if (t.late && !done) tags += `<span class="tag hold">Driver late</span>`;
  if (t.pinned && !done) tags += `<span class="tag info">Prioritised</span>`;
  const pct = Math.round((100 * t.loaded) / Math.max(1, t.needed));
  const label = `${t.id}: ${t.loaded} of ${t.needed} loaded. ${fig.replace(/<[^>]+>/g, "")}`;
  return `<button class="truck r-${risk}${sel}" data-truck="${esc(t.id)}" aria-pressed="${!!sel}" aria-label="${esc(label)}">
    <div class="truck-head"><span class="truck-name">${esc(t.id)}</span>${!done ? `<span class="prio${first ? " first" : ""}" title="Loading priority">P${t.priority ?? "?"}</span>` : ""}
      <span class="truck-count">${t.loaded}/${t.needed}</span></div>
    <div class="truck-fig">${fig}</div>
    <div class="meter" aria-hidden="true"><i style="width:${pct}%"></i></div>
    <div class="truck-note">${note}</div>${tags ? `<div class="tags">${tags}</div>` : ""}</button>`;
}

renderer("trucks", () => {
  const m = app.st.snap; if (!m) return;
  const trucks = m.fleet.trucks;
  const active = trucks.filter((t) => t.needed > 0 && t.loaded < t.needed && !t.hold);
  const order = [...trucks].sort((a, b) => {
    const ra = a.needed > 0 ? (a.loaded >= a.needed ? 1 : 0) : 2, rb = b.needed > 0 ? (b.loaded >= b.needed ? 1 : 0) : 2;
    return ra - rb || (ra === 0 ? (a.priority ?? 9) - (b.priority ?? 9) : 0) || a.id.localeCompare(b.id, undefined, { numeric: true });
  });
  setHtml("trucks", order.map((t) => truckCard(t, active.length > 1 && active[0].id === t.id)).join("")
    || `<div class="trucks-empty">No trucks at the doors.</div>`);
  const loading = trucks.filter((t) => t.needed > 0 && t.loaded < t.needed).length;
  setText($("docksSub"), loading ? `${loading} loading` : "");
});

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
  if (f.job && f.online && !f.broken) return f.job;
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

renderer("fleet", () => {
  const m = app.st.snap; if (!m) return;
  const truth = Object.fromEntries(m.world.robots.map((r) => [r.id, r]));
  const tasks = Object.fromEntries(m.fleet.tasks.map((t) => [t.id, t]));
  const view = app.view;
  setHtml("fleet", m.fleet.robots.map((f) => {
    const w = truth[f.id] || {};
    const status = !f.online ? "offline" : w.status || f.status;
    const sel = view.selected === f.id, b = Math.round(w.battery ?? f.battery);
    const bad = BAD.has(status) || f.stalled;
    const letter = f.name.split(" ").pop();
    const label = `${f.name}: ${f.stalled ? "Stalled" : STATUS[status] || status}, battery ${b}%. ${robotJob(f, w, tasks)}`;
    return `<button class="pill${sel ? " sel" : ""}${bad ? " bad" : ""}${status === "charging" ? " charging" : ""}" data-id="${f.id}" aria-pressed="${sel}"
      title="${esc(label)}" aria-label="${esc(label)}">
      <span class="dot" style="background:${view.colours?.[f.id] || "#ccc"}" aria-hidden="true">${esc(letter)}</span>
      <span class="pill-status">${f.stalled ? "Stalled" : STATUS[status] || status}</span>
      <span class="pill-batt ${battClass(b)}" aria-hidden="true"><b><i style="width:${Math.max(4, b)}%"></i></b>${b}%</span></button>`;
  }).join(""));
  renderCard(m, truth, tasks);
});

// The card is built once per forklift (and when its buttons change) and then updated in place,
// so focus and hover survive battery ticks.
let cardKey = "", refs = null;
function renderCard(m, truth, tasks) {
  const box = $("robotCard"), id = app.view.selected;
  const f = id && m.fleet.robots.find((r) => r.id === id);
  if (!f) { if (cardKey) { box.hidden = true; box.innerHTML = ""; cardKey = ""; } return; }
  const w = truth[f.id] || {};
  const canFollow = !!app.views["3d"]?.follow && app.view === app.views["3d"];
  const key = [f.id, !!w.broken, !!w.offline, canFollow].join("|");
  if (key !== cardKey) {
    cardKey = key; box.hidden = false;
    box.innerHTML = `<div data-id="${f.id}">
      <div class="rc-head"><span class="dot" style="background:${app.view.colours?.[f.id] || "#ccc"}" aria-hidden="true">${esc(f.name.split(" ").pop())}</span>
        <span class="rc-name">${esc(f.name)}</span><span class="tag rc-status" data-r="status"></span>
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
  setText(refs.status, f.stalled ? "Stalled" : STATUS[status] || status);
  refs.status.className = "tag rc-status " + (BAD.has(status) || f.stalled ? "late" : status === "charging" ? "ok" : "");
  setText(refs.job, robotJob(f, w, tasks));
  const len = f.route_len ?? (f.route ? f.route.length : 0);
  setText(refs.route, len ? `${len} sq` : "–");
  setText(refs.eta, f.eta_drop || (f.load ? "soon" : "–"));
  setText(refs.queue, String(f.queue?.length || 0));
  refs.bar.style.width = b + "%"; refs.bar.className = battClass(b);
  refs.bmeter.setAttribute("aria-valuenow", String(b));
  setText(refs.batt, `${b}%`);
}

$("fleet").addEventListener("click", (e) => {
  const pill = e.target.closest(".pill"); if (!pill) return;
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
