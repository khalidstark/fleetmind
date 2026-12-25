// The briefing: the one live element over the floor. It carries what FleetMind is thinking right now, and, when
// something is wrong, the problem, the reasoning and the decision in the same place. Never more than one.
//
// Order of importance: a critical problem at once, whatever is on screen; then a problem with a decision; then a
// notice; then ordinary reasoning, which waits while someone is typing or dragging (interruptions between two
// steps of work annoy far less than ones in the middle; see focus-research.md).
import { app, everyFrame } from "./core.js";
import { $, cap, esc, plural, setHtml, store, sevIcon, ICONS } from "./util.js";
import { problems, whereWhen } from "./alerts.js";
import { suggestionState } from "./suggest.js";
import { runOf, chainHtml, outcomeOf, causeOf, kindOf, stepCount, subjectOf, tell } from "./chain.js";
import { homeOf, rectOf, floorMode, wsClass, calmMotion, openPanel, shown, PANELS } from "./workspace.js";

const box = $("brief"), over = $("over"), svg = $("tie");
export const MODES = { all: "Every decision", problems: "Only when something goes wrong", off: "Never" };
let mode = store.get("fleetmind.brief.mode", "all"); if (!MODES[mode]) mode = "all";
let size = { w: 400, h: 0 }; try { size = { ...size, ...JSON.parse(store.get("fleetmind.brief.size", "{}")) }; } catch {}

let front = null;             // { kind: "problem", alert, run } or { kind: "run", run }
let shownSteps = 0, nextAt = 0, holdUntil = Infinity, lastRowAt = 0, pinned = false, hover = false;
let live = false, typedAt = 0, corner = null, home = null;
const queue = [], hidden = new Map(), done = new Set(), early = [];     // hidden: alert id -> severity when the user put it away

export const setMode = (m) => { mode = MODES[m] ? m : "all"; store.set("fleetmind.brief.mode", mode); if (front?.kind === "run" && (mode === "off" || (mode === "problems" && kindOf(runOf(front.run)) !== "problem"))) leave(); queue.length = 0; app.emit("brief-mode", mode); };
export const getMode = () => mode;
const busyHands = () => app.st.dragging || performance.now() - typedAt < 1600;
document.addEventListener("input", () => { typedAt = performance.now(); }, true);

// ------------------------------------------------------------------ what goes in front
const wanted = (r) => { const k = kindOf(r); return mode === "all" ? k !== "routine" : mode === "problems" && k === "problem"; };
const hasMore = (r) => r.steps.length > 1 || outcomeOf(r);
app.on("brief-set", () => { app.st.front = frontAlert()?.id ?? null; });
app.on("rows", (list, changed) => {
  if (!live) return;
  for (const r of changed) {
    if (front?.run === r.run) { lastRowAt = performance.now(); holdUntil = Infinity; continue; }
    if (done.has(r.run) || queue.includes(r.run) || !wanted(r) || !hasMore(r)) continue;
    if (early.some((a) => runFor(a) === r.run)) { done.add(r.run); continue; }      // the reasoning of a problem already answered
    if (Date.now() - r.at > 20000) continue;                 // an old run that got one more row is not news
    queue.push(r.run); while (queue.length > 4) done.add(queue.shift());
  }
  choose();
});
app.on("rows-cleared", () => { queue.length = 0; done.clear(); hidden.clear(); early.length = 0; live = false; if (front) leave(true); });
export function briefingLive() { live = true; choose(); }      // called after the first state: history is not news
app.on("problems", choose);

const waiting = () => problems().filter((a) => hidden.get(a.id) !== a.severity && !hidden.get(a.id + "!"));
function choose() {
  if (!app.st.snap) return;
  const list = waiting(), top = list[0];
  if (front?.kind === "problem") {
    const cur = list.find((a) => a.id === front.alert.id);
    if (!cur) { leave(); return; }
    front.alert = cur;
    if (top.id !== cur.id && top.severity === "critical" && cur.severity !== "critical") present({ kind: "problem", alert: top, run: runFor(top) });
    else {
      if (front.run == null && (front.run = runFor(cur)) != null) { done.add(front.run); shownSteps = calmMotion() ? 99 : 0; }
      const q = queue.indexOf(front.run); if (q >= 0) queue.splice(q, 1);      // told here, so not told again
      draw();
    }
    return;
  }
  if (top && (top.severity === "critical" || !busyHands())) {
    const run = runFor(top), same = front?.run != null && front.run === run;
    present({ kind: "problem", alert: top, run }, same);     // the reasoning already on screen stays: the problem joins it
    return;
  }
  if (front) { draw(); return; }
  while (queue.length) {
    const r = runOf(queue[0]);
    if (!r || Date.now() - r.at > 45000) { done.add(queue.shift()); continue; }
    if (busyHands()) return;
    queue.shift(); present({ kind: "run", run: r.run }); return;
  }
}
// The run an alert came from: the server puts the same number on both. An alert written a step before its run
// began has none; then it is the run that starts within a few steps with the monitor naming the same thing.
function runFor(a) {
  for (let i = app.st.timeline.length - 1, n = 0; i >= 0 && n < 400; i--, n++) { const e = app.st.timeline[i]; if (e.run != null && (e.meta?.alert || e.data?.alert) === a.id) return e.run; }
  const e = a.entity || {}, name = e.kind === "robot" ? app.st.snap.fleet.robots.find((r) => r.id === e.id)?.name : e.kind === "aisle" ? e.id : null; if (!name || a.first_tick == null) return null;
  for (let i = app.st.timeline.length - 1; i >= 0; i--) { const t = app.st.timeline[i]; if (t.tick < a.first_tick - 1) break; if (t.run != null && t.agent === "monitor" && t.tick <= a.first_tick + 4 && t.title.includes(name)) return t.run; }
  return null;
}
export const frontAlert = () => (front?.kind === "problem" ? front.alert : null);

function present(f, keep = false) {
  const was = !!front; front = f;
  if (!keep) { shownSteps = 0; nextAt = performance.now(); }
  holdUntil = Infinity; lastRowAt = performance.now(); pinned = keep && pinned;
  if (f.run != null) done.add(f.run);
  said = null; if (!keep) corner = home = null;
  const r = f.run != null && runOf(f.run); if (r && calmMotion()) shownSteps = r.steps.length;
  box.hidden = false; draw(); put(); draw();      // again: what it covers decides what it has to say itself
  if (!was && !calmMotion()) { box.classList.remove("in"); void box.offsetWidth; box.classList.add("in"); }
  tick || (tick = everyFrame(frame));
  app.emit("brief-set"); app.emit("brief", front);
}
function leave(now = false) {
  if (!front) return; const target = homeOf(front.kind === "problem" ? "alerts" : "decided"), held = box.contains(document.activeElement);
  if (front.kind === "problem" && front.run == null) { early.push(front.alert); if (early.length > 8) early.shift(); }      // gone before its run arrived
  front = null; box.hidden = true; svg.innerHTML = ""; lastTie = "";
  if (held) (target?.closest("button") || target)?.focus({ preventScroll: true });      // answered with the keyboard: go on from its tab
  app.emit("brief-set"); app.emit("brief", null); if (!now) choose();
}

// ------------------------------------------------------------------ time: steps appear one after another
let tick = null, said = null;
const words = (t) => String(t || "").split(/\s+/).length;
function frame(now) {
  if (!front) { tick = null; return false; }
  const r = front.run != null ? runOf(front.run) : null, urgent = front.kind === "problem" && front.alert.severity === "critical";
  if (r && shownSteps < r.steps.length && now >= nextAt) {
    const s = r.steps[shownSteps++];
    nextAt = now + (urgent ? 380 : Math.min(1700, 620 + words(s.say) * 55 + (s.options ? 700 : 0)));
    draw();
  }
  const told = !r || shownSteps >= r.steps.length;
  if (told && holdUntil === Infinity && now >= nextAt && (!r || outcomeOf(r) || now - lastRowAt > 2500)) {
    const o = r && outcomeOf(r); holdUntil = now + Math.min(16000, 5200 + words(o?.text || front.alert?.detail) * 260); draw();
  }
  if (hover || pinned) { if (holdUntil !== Infinity) holdUntil = Math.max(holdUntil, now + 2500); }
  else if (now > holdUntil && !needsYou()) { if (front.kind === "problem") hidden.set(front.alert.id, front.alert.severity); leave(); return true; }
  tie();
  return true;
}
const openSugg = (a) => a.suggestion && suggestionState(a.suggestion) === "open";
const needsYou = () => front.kind === "problem" && (front.alert.severity === "critical" || openSugg(front.alert) || (front.alert.suggestion && /ing$/.test(suggestionState(front.alert.suggestion))));

// ------------------------------------------------------------------ drawing
// A panel is in sight when it is on screen and this briefing is not standing on it.
export function inSight(id) {
  const r = shown(id) && rectOf(id); if (!r) return false; if (!front || box.hidden) return true; if (box.classList.contains("sheet")) return false;
  const x = Math.min(r.x + r.w, box.offsetLeft + box.offsetWidth) - Math.max(r.x, box.offsetLeft), y = Math.min(r.y + r.h, box.offsetTop + box.offsetHeight) - Math.max(r.y, box.offsetTop);
  return x < 8 || y < 8;
}
const truckOf = (a) => a.rule === "deadline" && app.st.snap.fleet.trucks.find((x) => x.id === a.entity?.id);
const leftToLoad = (a) => { const t = truckOf(a), n = t && t.needed - t.loaded; return n > 0 ? `${plural(n, "pallet")} still to load.` : null; };      // as it is now, not as it was when the alert came
function detailOf(a) {
  const t = inSight("trucks") && truckOf(a);
  return t ? `It leaves at ${t.departs}.` : a.detail || whereWhen(a);
}
function draw() {
  if (!front) return;
  const a = front.kind === "problem" ? front.alert : null, r = front.run != null ? runOf(front.run) : null;
  const all = r && shownSteps >= r.steps.length, o = r && outcomeOf(r), urgent = a?.severity === "critical";
  box.className = `brief ${a ? a.severity : "think"}${["in", "tight", "sheet", "sized", "oncol"].filter((c) => box.classList.contains(c)).map((c) => " " + c).join("")}${pinned ? " pinned" : ""}`;
  box.setAttribute("aria-label", a ? `Problem: ${a.title}` : "What FleetMind is deciding");
  const others = a ? waiting().filter((x) => x.id !== a.id) : [], s = a?.suggestion && { ...a.suggestion, state: suggestionState(a.suggestion) };
  // the heading has said what broke or which truck is late, so the outcome says only what that changes; Trucks owns the ready time, and the
  // briefing names it as well only while that panel is out of sight
  const asked = s?.state === "open" && /^I suggested/.test(o?.lead || "");      // the question below is the suggestion
  const told = o && tell(o, { lead: !asked && !["breakdown", "offline"].includes(a?.rule), clock: !inSight("trucks"), skip: a?.rule === "deadline" ? a.entity?.id : null });
  const outcome = told && (all || a) ? `<p class="outcome ${esc(o.level)}">${esc(told)}</p>` : "", detail = a && detailOf(a);
  const chain = r ? chainHtml(a && r.steps[0]?.why ? [{ ...r.steps[0], say: leftToLoad(a) || r.steps[0].why, why: null }, ...r.steps.slice(1)] : r.steps, { upto: shownSteps, active: all ? -1 : shownSteps - 1, link: true, full: false, compact: true }) : "";
  let act = "";
  if (a) {
    const ask = s && (s.state === "open" || /ing$/.test(s.state)), busy = s && /ing$/.test(s.state);
    // the heading already names the problem: the question is what is left to ask
    const q = s?.text && /(?:^|[.!]\s+)([^.!?]+\?)\s*$/.exec(s.text)?.[1];
    act = `${ask && s.text ? `<p class="ask">${esc(q || s.ask || s.text)}</p>` : ""}<div class="bacts${ask ? " ask3" : ""}">
      ${ask ? `<button class="go" data-accept="${esc(s.id)}" ${busy ? "disabled" : ""}>${s.state === "accepting" ? "Sending" : esc(s.accept || s.label || "Accept")}</button>` : `<button class="go" data-alert-act="ack" data-id="${esc(a.id)}">Acknowledge</button>`}
      ${a.entity && a.entity.kind !== "system" ? `<button data-alert-act="show" data-id="${esc(a.id)}">Show me</button>` : ""}
      ${ask ? `<button data-ignore="${esc(s.id)}" ${busy ? "disabled" : ""}>Ignore</button><button data-alert-act="ack" data-id="${esc(a.id)}">Acknowledge</button>` : ""}</div>`;
  }
  const scroll = box.querySelector(".bmid"), top = scroll ? scroll.scrollTop : 0, atEnd = !scroll || scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 30;
  const changed = setHtml("briefIn", `<header class="bh">
      <div class="bt">${a ? `<h2>${sevIcon(a.severity)}<span>${a.escalated && !/for \d+ min/.test(a.title) ? "Still open: " : ""}${esc(cap(a.title))}</span></h2>`
      : `<h2><span>${kindOf(r) === "order" && !/^You /.test(causeOf(r)) ? `“${esc(causeOf(r))}”` : esc(causeOf(r))}</span></h2>`}</div>
      <div class="bctl"><button class="pbtn" data-brief="pin" aria-pressed="${pinned}" title="${pinned ? "Let it close by itself" : "Keep it open"}">${pinned ? "Unpin" : "Pin"}</button><button class="pbtn" data-brief="close" aria-label="Put away" title="Put away">${ICONS.x}</button></div>${detail ? `<p>${esc(detail)}</p>` : ""}</header>
    ${chain || (outcome && !a) ? `<div class="bmid">${a ? outcome : ""}${chain}${a ? "" : outcome}</div>` : a && outcome ? `<div class="bmid">${outcome}</div>` : ""}
    ${act}
    ${others.length ? `<ul class="bmore">${others.slice(0, 3).map((x) => `<li><button data-front="${esc(x.id)}">${sevIcon(x.severity)}<span>${esc(cap(x.title))}</span></button></li>`).join("")}${others.length > 3 ? `<li><button data-brief="alerts">${others.length - 3} more in Alerts</button></li>` : ""}</ul>` : ""}
    ${r ? `<footer class="bf"><button class="linkish" data-brief="run">${all ? stepCount(r) : "How it decided"}</button>${all ? `<button class="linkish" data-brief="logs">Exact lines in Logs</button>` : ""}${queue.length ? `<span>${queue.length} waiting</span>` : ""}</footer>` : ""}`);
  if (changed) { const m = box.querySelector(".bmid"); if (m) m.scrollTop = atEnd && !a ? m.scrollHeight : top; put(); }      // a problem reads from its outcome down
  // read out once: a problem as it is raised, ordinary reasoning only by its outcome
  const text = a ? `${a.title}. ${a.detail || ""}` : all && o ? told : null, key = a ? a.id + a.severity : r?.run;
  if (text && said !== key) { said = key; const t = $(urgent ? "sayNow" : "sayCalm"); t.textContent = ""; setTimeout(() => (t.textContent = text), 30); }
}

// ------------------------------------------------------------------ where it stands: the corner furthest from the spot
function subject() {
  if (!front) return null;
  if (front.kind === "problem" && front.alert.entity?.kind !== "system") return front.alert.entity;
  const r = front.run != null && runOf(front.run); if (!r) return null;
  for (let i = Math.min(shownSteps, r.steps.length) - 1; i >= 0; i--) { const s = subjectOf(r.steps[i].say); if (s) return s; }
  return null;
}
// Zoomed right in, the ring still marks a spot, not the page.
function spotIn(view, e) { const s = spotAt(view, e), f = s && rectOf(view === "3d" ? "floor3d" : "floor2d"); if (f) s.r = Math.min(s.r, 120, Math.min(f.w, f.h) * 0.3); return s; }
function spotAt(view, e) {
  if (!e) return null;
  const v = app.views[view]; if (!v) return null;
  if (view === "2d") return v.spotOf(e);
  if (!v.camera || !v.layout) return null;
  let p = null; const at = (x, y, z) => v.camera.position.clone().set(x, y, z), cell = (c, h) => at(c[0] + 0.5 - v.layout.w / 2, h, c[1] + 0.5 - v.layout.h / 2);
  try {
    if (e.kind === "robot") { const w = v.robotWorldPos(e.id); if (w) p = at(w.x, 0.6, w.z); }
    if (!p && e.kind === "truck") { const d = app.views["2d"].docks?.find((k) => k.id === e.id); if (d) { const o = { b: [0, 1.6], t: [0, -1.6], l: [-1.6, 0], r: [1.6, 0] }[d.side]; p = cell([(d.x0 + d.x1 - 1) / 2 + o[0], (d.y0 + d.y1 - 1) / 2 + o[1]], 0.9); } }
    if (!p) { let c = e.cell; if (!c && e.kind === "aisle") { const a = app.views["2d"].aisle(e.id); if (a) c = a.cells[a.cells.length >> 1]; } if (c) p = cell(c, 0.4); }
    if (!p) return null;
    const side = p.clone().add(at(1, 0, 0).setFromMatrixColumn(v.camera.matrixWorld, 0).normalize().multiplyScalar(e.kind === "truck" ? 2.6 : 2));
    p.project(v.camera); side.project(v.camera); if (p.z > 1) return null;
    const x = (p.x + 1) / 2 * v.W, y = (1 - p.y) / 2 * v.H; return { x, y: e.kind === "robot" ? y - 20 : y, r: Math.max(e.kind === "robot" ? 62 : 34, Math.hypot((side.x - p.x) / 2 * v.W, (side.y - p.y) / 2 * v.H)) };
  } catch { return null; }
}
// The square of page the ring takes on the 3D floor, for the labels there to step aside.
export function ringOn3d() {
  const f = front?.kind === "problem" && floors().find(([v]) => v === "3d"), s = f && spotIn("3d", subject()); if (!s) return null;
  const o = over.getBoundingClientRect(), x = o.x + f[1].x + s.x, y = o.y + f[1].y + s.y, r = s.r;
  return { left: x - r, right: x + r, top: y - r, bottom: y + r };
}
// No floor is big enough to stand on: it covers the right-hand column of panels whole, from under that column's
// first head, rather than the edges of three panels at once.
function column() {
  const rs = Object.keys(PANELS).map(rectOf).filter(Boolean); if (!rs.length) return null;
  const right = Math.max(...rs.map((r) => r.x + r.w)), col = rs.filter((r) => Math.abs(r.x + r.w - right) < 3), x = Math.min(...col.map((r) => r.x)), y = Math.min(...col.map((r) => r.y));
  if (rs.some((r) => r.x < x - 3 && r.x + r.w > x + 3) || right - x < 268 || x < over.clientWidth / 3) return null;      // a panel reaches into it; too narrow; or not a side column at all
  return { x: x - 12, y: y - 12, w: right - x + 24, h: over.clientHeight - y + 6, v: "page", col: true };      // the briefing's own 12 px margin lands on the column's edges
}
function floors() { return [["3d", rectOf("floor3d")], ["2d", rectOf("floor2d")]].filter(([, r]) => r && r.w > 40 && r.h > 40); }
// A problem's steps end at a whole step, never through a line of text. The rest is a scroll, or one press, away.
function whole(on) {
  const m = box.querySelector(".bmid"); if (!m) return; m.style.maxHeight = "";
  if (!on || front.kind !== "problem" || m.scrollHeight <= m.clientHeight + 1) return;
  const top = m.getBoundingClientRect().top - m.scrollTop, ends = [...m.querySelectorAll(".st")].map((e) => e.getBoundingClientRect().bottom - top).filter((y) => y <= m.clientHeight);
  if (ends.length) m.style.maxHeight = `${Math.ceil(ends.at(-1))}px`;
}
function put() {
  if (!front || box.hidden) return;
  const W = over.clientWidth, H = over.clientHeight, fl = floors(), M = 12;
  const main = fl.slice().sort((a, b) => b[1].w * b[1].h - a[1].w * a[1].h)[0], small = wsClass() === "phone" || W < 700;
  box.classList.toggle("sheet", small); if (small) box.classList.remove("oncol");
  if (small) {      // no room beside the spot: it stands under the floor instead, across the whole width
    const top = main ? main[1].y + main[1].h + 7 : H * 0.35, h = Math.max(H - top, H * 0.42) - 6;
    box.style.cssText = `left:6px;right:6px;bottom:6px;width:auto;max-height:${Math.round(h)}px`; whole(true);
    if (box.offsetHeight > h - 60) box.style.minHeight = `${Math.round(h)}px`;      // no sliver of the window behind it
    return;
  }
  // Where it can stand: a corner of any floor in view that is big enough, else the page below the panel heads.
  const areas = fl.filter(([, r]) => r.w > 324 && r.h > 230).map(([v, r]) => ({ ...r, v })).sort((a, b) => b.w * b.h - a.w * a.h);
  if (!areas.length) areas.push(column() || { x: 0, y: 72, w: W, h: H - 72, v: "page" });
  // the site's credit at the foot of the floor stays readable: the briefing stops above it
  const note = $("sourceNote"), o = over.getBoundingClientRect(), n = !note.hidden && !note.classList.contains("gone") && note.offsetParent && note.getBoundingClientRect();
  if (n) for (const a of areas) { const top = n.top - o.top; if (n.left - o.left < a.x + a.w && n.right - o.left > a.x && top > a.y + a.h / 2 && top < a.y + a.h) a.h = top - a.y + M - 6; }
  const spots = fl.map(([v, r]) => { const s = spotIn(v, subject()); return s && s.x > 0 && s.y > 0 && s.x < r.w && s.y < r.h ? { x: r.x + s.x, y: r.y + s.y, r: s.r + 8, v } : null; }).filter(Boolean);
  const size1 = (a, want) => {      // give it this width and see how tall it gets there
    const w = Math.min(want, a.w - 2 * M), maxH = Math.min(size.h || 1e4, a.h - 2 * M);
    box.classList.toggle("tight", a.h < 480 || !!a.col); box.classList.toggle("sized", !!size.h);
    box.style.width = `${Math.round(w)}px`; box.style.maxHeight = `${Math.round(maxH)}px`; box.style.height = size.h ? `${Math.round(maxH)}px` : "";
    // a height chosen by hand never cuts off the buttons or the way into the run
    if (size.h) { const need = 78 + [...$("briefIn").children].reduce((n, e) => n + (e.classList.contains("bmid") ? 0 : e.offsetHeight), 0); if (need > maxH) box.style.height = box.style.maxHeight = `${Math.round(Math.min(need, a.h - 2 * M))}px`; }
    whole(!size.h);
    return [w, box.offsetHeight];
  };
  const places = (a, w, h) => { const r = a.x + a.w - w - M, l = a.x + M, t = a.y + M, b = Math.max(t, a.y + a.h - h - M); return { tr: [r, t], tl: [l, t], br: [r, b], bl: [l, b] }; };
  const free = ([x, y], w, h) => !spots.some((s) => s.x > x - s.r && s.x < x + w + s.r && s.y > y - s.r && s.y < y + h + s.r);
  // of the free corners, the one that hides the fewest trucks and forklifts
  const others = fl.flatMap(([v, r]) => [...app.st.snap.fleet.trucks.map((t) => [{ kind: "truck", id: t.id }, t.needed > t.loaded ? 3 : 1.5]), ...app.st.snap.fleet.robots.map((q) => [{ kind: "robot", id: q.id }, 1])]
    .map(([e, k]) => { const s = spotIn(v, e); return s && { x: r.x + s.x, y: r.y + s.y, k }; }).filter(Boolean));
  const hides = ([x, y], w, h) => others.reduce((n, s) => n + (s.x > x - 20 && s.x < x + w + 20 && s.y > y - 20 && s.y < y + h + 20 ? s.k : 0), 0);
  let pick = null;
  const attempt = (a, want) => {
    const [w, h] = size1(a, want), at = places(a, w, h), rest = ["tr", "tl", "br", "bl"].map((k) => [k, hides(at[k], w, h)]).sort((p, q) => p[1] - q[1]).map(([k]) => k), order = corner && home === a.v ? [corner, ...rest] : rest;
    // under the pointer, or with the focus in it, it keeps its corner: it must not jump away from a hand about to press it
    const c = hover && corner && home === a.v ? corner : order.find((k) => free(at[k], w, h)); if (c) pick = { a, c, xy: at[c] }; return !!c;
  };
  const first = areas.find((a) => a.v === home); if (first) areas.splice(areas.indexOf(first), 1), areas.unshift(first);      // it does not hop between floors without need
  if (!areas.some((a) => attempt(a, size.w))) {
    // no corner is free at full width: a slimmer one beside the spot
    areas.some((a) => { const s = spots.find((q) => q.v === a.v); if (!s) return false; const w = Math.max(a.x + a.w - M - s.x - s.r - 1, s.x - s.r - 1 - a.x - M); return w >= 268 && w < size.w && attempt(a, w); });
    if (!pick) { const a = areas[0], [w, h] = size1(a, size.w), at = places(a, w, h), s = spots.find((q) => q.v === a.v) || spots[0];      // none at all: the corner that leaves most of the spot in sight
      const far = ([x, y]) => (s ? Math.hypot(s.x - Math.max(x, Math.min(x + w, s.x)), s.y - Math.max(y, Math.min(y + h, s.y))) : 0), c = ["tr", "tl", "br", "bl"].sort((p, q) => far(at[q]) - far(at[p]))[0]; pick = { a, c, xy: at[c] }; }
  }
  corner = pick.c; home = pick.a.v; box.classList.toggle("oncol", !!pick.a.col);
  box.style.cssText += `;left:${Math.round(pick.xy[0])}px;top:${Math.round(pick.xy[1])}px;right:auto;bottom:auto`; box.dataset.corner = corner;
}
// The line from the briefing to its spot, a ring round the spot, and, for a problem, the rest of the floor darkened.
let lastTie = "";
// A floor's own outline, with its two lower corners rounded as its window's are, so the dark never pokes out.
const N = CSS.supports("corner-shape", "squircle") ? 4 : 2, R = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--r-window")) - 1;
const bend = Array.from({ length: 17 }, (_, i) => { const t = i / 16 * Math.PI / 2; return [1 - Math.cos(t) ** (2 / N), 1 - Math.sin(t) ** (2 / N)].map((k) => k * R); });      // from the side round to the foot
function floorShape({ x, y, w, h }) {
  const pt = (a, b) => `${a.toFixed(1)} ${b.toFixed(1)}`, right = bend.map(([a, b]) => pt(x + w - a, y + h - b)), left = bend.map(([a, b]) => pt(x + a, y + h - b)).reverse();
  return `M${pt(x, y)}H${x + w}L${right.join("L")}L${left.join("L")}Z`;
}
function tie() {
  const e = subject(), problem = front?.kind === "problem", col = problem ? (front.alert.severity === "critical" ? "var(--red-line)" : "var(--orange)") : "var(--ink)";
  let html = "", drawn = false;
  const b = { x: box.offsetLeft, y: box.offsetTop, w: box.offsetWidth, h: box.offsetHeight };
  for (const [view, r] of floors()) {
    const s = spotIn(view, e), x = s ? r.x + s.x : 0, y = s ? r.y + s.y : 0, inside = s && x > r.x && x < r.x + r.w && y > r.y && y < r.y + r.h, id = `clip-${view}`;
    html += `<clipPath id="${id}"><path d="${floorShape(r)}"/></clipPath>`;
    const ring = inside ? `M${(x - s.r).toFixed(1)} ${y.toFixed(1)}a${s.r.toFixed(1)} ${s.r.toFixed(1)} 0 1 0 ${(2 * s.r).toFixed(1)} 0a${s.r.toFixed(1)} ${s.r.toFixed(1)} 0 1 0 ${(-2 * s.r).toFixed(1)} 0z` : "";
    if (problem) html += `<path class="veil" clip-path="url(#${id})" fill-rule="evenodd" d="M${r.x} ${r.y}h${r.w}v${r.h}h${-r.w}z${ring}"/>`;
    if (!inside) continue;
    html += `<path class="ring" clip-path="url(#${id})" d="${ring}" stroke="${col}"${problem ? "" : ' style="stroke-width:1.5"'}/>`;
    if (!drawn && !box.classList.contains("sheet")) {
      const px = Math.max(b.x, Math.min(b.x + b.w, x)), py = Math.max(b.y, Math.min(b.y + b.h, y)), d = Math.hypot(x - px, y - py);
      if (d > s.r + 6) { drawn = true; html += `<path class="cord" d="M${px.toFixed(1)} ${py.toFixed(1)}L${(x - (x - px) / d * s.r).toFixed(1)} ${(y - (y - py) / d * s.r).toFixed(1)}" stroke="${col}"${problem ? "" : ' style="stroke-width:1.5"'}/>`; }
    }
  }
  if (html !== lastTie) { lastTie = html; svg.innerHTML = html; }
}
app.on("ws-moved", () => { put(); if (front) tie(); }); app.on("ws", put);

// ------------------------------------------------------------------ hands on it
box.addEventListener("pointerenter", () => { hover = true; }); box.addEventListener("pointerleave", () => { hover = box.contains(document.activeElement); });
box.addEventListener("focusin", () => { hover = true; }); box.addEventListener("focusout", (e) => { if (!box.contains(e.relatedTarget)) hover = box.matches(":hover"); });
export function putAway() {
  if (!front) return false;
  if (front.kind === "problem") hidden.set(front.alert.id, front.alert.severity);      // comes back if it gets worse
  leave(); return true;
}
box.addEventListener("click", (e) => {
  const b = e.target.closest("[data-brief]"), f = e.target.closest("[data-front]"), st = e.target.closest("[data-step]");
  if (f) { const a = problems().find((x) => x.id === f.dataset.front); if (a) present({ kind: "problem", alert: a, run: runFor(a) }); return; }
  if (b?.dataset.brief === "close") return void putAway();
  if (b?.dataset.brief === "pin") { pinned = !pinned; draw(); return; }
  if (b?.dataset.brief === "alerts") return openPanel("alerts");
  if (b?.dataset.brief === "logs") return app.emit("show-log-run", front.run);
  if (b?.dataset.brief === "run") return app.emit("show-run", front.run);
  if (e.target.closest("button") || !front || String(getSelection())) return;
  if (front.run != null && (st || e.target.closest(".bmid"))) app.emit("show-run", front.run, st?.dataset.step);
});
box.addEventListener("keydown", (e) => {
  const st = e.target.closest?.("[data-step]"); if (st && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); app.emit("show-run", front.run, st.dataset.step); }
  if (e.key === "Escape") { e.stopPropagation(); putAway(); }
});
// resize from the corner that faces the floor
const grip = $("briefGrip"), keepSize = () => store.set("fleetmind.brief.size", JSON.stringify(size));
const limit = (w, h) => { size = { w: Math.max(300, Math.min(720, w)), h: h ? Math.max(170, Math.min(1200, h)) : 0 }; put(); };
grip.addEventListener("pointerdown", (e) => {
  e.preventDefault(); grip.setPointerCapture(e.pointerId); const x = e.clientX, y = e.clientY, w = box.offsetWidth, h = box.offsetHeight, c = box.dataset.corner || "tr"; app.st.dragging = true;
  const move = (m) => limit(w + (c.endsWith("r") ? x - m.clientX : m.clientX - x), Math.abs(m.clientY - y) > 6 || size.h ? h + (c.startsWith("t") ? m.clientY - y : y - m.clientY) : 0);
  const up = () => { grip.removeEventListener("pointermove", move); app.st.dragging = false; keepSize(); };
  grip.addEventListener("pointermove", move); grip.addEventListener("pointerup", up, { once: true }); grip.addEventListener("pointercancel", up, { once: true });
});
grip.addEventListener("dblclick", () => { limit(400, 0); keepSize(); });
grip.addEventListener("keydown", (e) => { const d = { ArrowLeft: [-20, 0], ArrowRight: [20, 0], ArrowUp: [0, -20], ArrowDown: [0, 20] }[e.key]; if (!d) return; e.preventDefault(); e.stopPropagation(); limit(box.offsetWidth + d[0], d[1] || size.h ? box.offsetHeight + d[1] : 0); keepSize(); });
app.on("ws-reset", () => { limit(400, 0); keepSize(); });
setInterval(() => { if (!front) choose(); }, 700);          // something may have been waiting for a pause in typing
export const briefingState = () => ({ front: front && { kind: front.kind, run: front.run, alert: front.alert?.id }, shownSteps, queue: [...queue], pinned, mode });
