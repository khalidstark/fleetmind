// The workspace: tiled panels that fill the window. Every panel can be resized, closed, reopened, enlarged and
// moved. The arrangement is a tree of splits and tab groups; closed panels keep their place in it, so reopening
// one puts it back exactly where it was, at the size it had. Panels never overlap (tiled windows were faster than
// overlapping ones in a robot-control study, and nobody loses a window behind another; see focus-research.md).
//
// Panel elements are placed with absolute rectangles and are never re-parented, so the canvases survive any move.
import { app } from "./core.js";
import { $, store } from "./util.js";

const HEAD = 32, LINE = 1, KEY = "fleetmind.workspace.2.";
export const PANELS = {
  floor3d: { name: "3D floor", min: [280, 170] }, floor2d: { name: "2D top view", min: [240, 150] },
  trucks: { name: "Trucks", min: [200, 96] }, forklifts: { name: "Forklifts", min: [210, 96] },
  chat: { name: "Chat", min: [270, 190] }, decided: { name: "How it decided", min: [270, 150] }, bus: { name: "Robot messages", min: [270, 150] },
  alerts: { name: "Alerts", min: [270, 150] }, figures: { name: "Figures", min: [240, 62] }, loop: { name: "Agent loop", min: [250, 44] },
  logs: { name: "Logs", min: [320, 130] },
};
const IDS = Object.keys(PANELS);

// ------------------------------------------------------------------ the arrangements
const G = (w, ...tabs) => ({ t: "g", w, d: w, tabs, active: tabs[0] });
const S = (w, dir, ...kids) => ({ t: "s", w, d: w, dir, kids });
const DEFAULTS = {
  // a wide screen: the floor dominates, trucks and forklifts right under it, conversation and reasoning beside it
  wide: () => ({ root: S(1, "row",
    S(73, "col", G(11, "figures"), S(72, "row", G(50, "floor3d"), G(50, "floor2d")), S(28, "row", G(58, "trucks"), G(42, "forklifts")), G(8, "loop"), G(38, "logs")),
    S(27, "col", G(44, "alerts"), G(56, "chat", "decided", "bus"))),
    open: ["floor3d", "trucks", "forklifts", "chat", "decided", "bus"] }),
  // a tablet held upright
  tall: () => ({ root: S(1, "col", G(9, "figures"), S(46, "col", G(50, "floor3d"), G(50, "floor2d")), S(21, "row", G(56, "trucks"), G(44, "forklifts")), G(6, "loop"),
    S(33, "row", G(50, "chat", "decided", "bus"), G(50, "alerts")), G(30, "logs")),
    open: ["floor3d", "trucks", "forklifts", "chat", "decided", "bus"] }),
  // a phone: the floor above, one other panel under it; the bar at the bottom switches it
  phone: () => ({ root: S(1, "col", G(44, "floor3d", "floor2d"), G(56, "trucks", "forklifts", "chat", "decided", "bus", "alerts", "figures", "loop", "logs")),
    open: ["floor2d", "trucks"] }),
};
const classOf = (w = innerWidth, h = innerHeight) => (w <= 640 ? "phone" : w < 900 || h > w * 1.1 ? "tall" : "wide");

let cls = null, root = null, open = new Set(), max = null, seq = 0;
let ws, over;
const heads = new Map(), bars = new Map(), rects = new Map();     // what is on screen now
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
export const calmMotion = () => reduced.matches;

const groups = (n = root, out = []) => { if (n.t === "g") out.push(n); else n.kids.forEach((k) => groups(k, out)); return out; };
const groupOf = (id) => groups().find((g) => g.tabs.includes(id));
const showing = (n) => (n.t === "g" ? n.tabs.some((t) => open.has(t)) : n.kids.some(showing));
const activeOf = (g) => (open.has(g.active) ? g.active : g.tabs.find((t) => open.has(t)));
const el = (id) => $("p-" + id);
export const isOpen = (id) => open.has(id);
// On screen right now: open, in front in its group, and not behind an enlarged panel.
export function shown(id) {
  if (!open.has(id)) return false;
  const g = groupOf(id); return !!g && activeOf(g) === id && (!max || max === g.id);
}
app.shown = shown;

function tag(n) { if (n.t === "g") n.id ||= `g${++seq}`; else { n.id ||= `s${++seq}`; n.kids.forEach(tag); } return n; }
function valid(s) {
  try {
    const found = [];
    const walk = (n) => {
      if (!(n.w > 0) || !(n.d > 0)) return false;
      if (n.t === "g") { found.push(...n.tabs); return n.tabs.length > 0; }
      return n.t === "s" && (n.dir === "row" || n.dir === "col") && n.kids.length > 0 && n.kids.every(walk);
    };
    return walk(s.root) && found.length === IDS.length && IDS.every((i) => found.includes(i)) && Array.isArray(s.open) && s.open.every((i) => IDS.includes(i));
  } catch { return false; }
}
function load(c) {
  cls = c; max = null;
  let s = null; try { s = JSON.parse(store.get(KEY + c, "null")); } catch {}
  if (!s || !valid(s)) s = DEFAULTS[c]();
  root = s.root; open = new Set(s.open); seq = 1000; for (const g of JSON.stringify(root).matchAll(/"id":"[gs](\d+)"/g)) seq = Math.max(seq, Number(g[1]));
  tag(root);
  if (s.max && groups().some((g) => g.id === s.max && showing(g))) max = s.max;
  if (!app.views["3d"] && open.has("floor3d")) { open.delete("floor3d"); open.add("floor2d"); }
  document.body.dataset.ws = c;
}
const save = () => store.set(KEY + cls, JSON.stringify({ root, open: [...open], max }));

// ------------------------------------------------------------------ geometry
function minOf(n, axis) {
  if (n.t === "g") return Math.max(...n.tabs.filter((t) => open.has(t)).map((t) => PANELS[t].min[axis])) + (axis ? HEAD : 0);
  const k = n.kids.filter(showing), along = (n.dir === "row") === (axis === 0);
  const m = k.map((c) => minOf(c, axis));
  return along ? m.reduce((a, b) => a + b, 0) + LINE * (k.length - 1) : Math.max(...m);
}
// Share the room out by weight, but never give a panel less than it needs to work.
function share(kids, axis, room) {
  const mins = kids.map((k) => minOf(k, axis)), need = mins.reduce((a, b) => a + b, 0);
  if (need >= room) return mins.map((m) => m * room / need);
  const size = new Array(kids.length).fill(0), fixed = new Set();
  for (;;) {
    const free = room - [...fixed].reduce((a, i) => a + mins[i], 0), w = kids.reduce((a, k, i) => a + (fixed.has(i) ? 0 : k.w), 0);
    let again = false;
    kids.forEach((k, i) => { if (fixed.has(i)) size[i] = mins[i]; else { size[i] = free * k.w / w; if (size[i] < mins[i] - 0.01) { fixed.add(i); again = true; } } });
    if (!again) return size;
  }
}
function place(n, r, out) {
  if (n.t === "g") { out.groups.set(n.id, { ...r, g: n }); return; }
  const kids = n.kids.filter(showing), row = n.dir === "row", room = (row ? r.w : r.h) - LINE * (kids.length - 1);
  const size = share(kids, row ? 0 : 1, room);
  let at = row ? r.x : r.y;
  kids.forEach((k, i) => {
    place(k, row ? { x: at, y: r.y, w: size[i], h: r.h } : { x: r.x, y: at, w: r.w, h: size[i] }, out);
    at += size[i];
    if (i < kids.length - 1) out.bars.push({ key: `${k.id}|${kids[i + 1].id}`, split: n, a: k, b: kids[i + 1], row, x: row ? at : r.x, y: row ? r.y : at, len: row ? r.h : r.w, sa: size[i], sb: size[i + 1], kids, size });
    at += LINE;
  });
}
function layout() {
  const out = { groups: new Map(), bars: [] }, W = ws.clientWidth, H = ws.clientHeight;
  if (!showing(root)) return out;
  const m = max && groups().find((g) => g.id === max && showing(g));
  if (m) out.groups.set(m.id, { x: 0, y: 0, w: W, h: H, g: m }); else { max = null; place(root, { x: 0, y: 0, w: W, h: H }, out); }
  return out;
}

// ------------------------------------------------------------------ the 3D view keeps its size while things move,
// is scaled by the compositor, and is rendered sharp once at the end
let frozen = null;
function freeze() {
  const st = $("stage3d"); if (frozen || !st || !shown("floor3d")) return;
  const b = st.getBoundingClientRect(); if (b.width < 4) return;
  frozen = { w: b.width, h: b.height };
  st.style.cssText = `inset:auto;left:50%;top:50%;width:${b.width}px;height:${b.height}px;transform:translate(-50%,-50%)`;
}
function fitFrozen(w, h) { if (frozen) $("stage3d").style.transform = `translate(-50%,-50%) scale(${Math.max(w / frozen.w, h / frozen.h)})`; }
function thaw() {
  if (!frozen) return; frozen = null;
  $("stage3d").style.cssText = "";
  const v = app.views["3d"]; if (!v) return;
  v.resize(); v.dirty = true; try { v.frame(performance.now()); } catch {}      // same task: no blank frame
}

// ------------------------------------------------------------------ putting rectangles on screen
const px = (n) => `${Math.round(n * 100) / 100}px`;
function setBox(e, r) { e.style.left = px(r.x); e.style.top = px(r.y); e.style.width = px(Math.max(0, r.w)); e.style.height = px(Math.max(0, r.h)); }
function put(gid, r) {
  const h = heads.get(gid); if (!h) return;
  rects.set(gid, r);
  setBox(h, { x: r.x, y: r.y, w: r.w, h: HEAD });
  const id = h.dataset.active, e = el(id), body = { x: r.x, y: r.y + HEAD, w: r.w, h: Math.max(0, r.h - HEAD) };
  if (e && !e.dataset.folding) { setBox(e, body); if (id === "floor3d") fitFrozen(body.w, body.h); }
}
const X = '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
const MAX = '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M9.5 3H13v3.5M6.5 13H3V9.5M13 3L9 7M3 13l4-4"/></svg>';
const MIN = '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M13 7H9V3M3 9h4v4M9 7l4-4M7 9l-4 4"/></svg>';
function drawHead(g) {
  let h = heads.get(g.id);
  if (!h) {
    h = document.createElement("div"); h.className = "phead"; h.dataset.g = g.id;
    h.innerHTML = `<div class="ptabs" role="tablist"></div><i class="line" aria-hidden="true"></i><div class="pslot"></div><button class="pbtn" data-w="max"></button><button class="pbtn" data-w="close">${X}</button>`;
    ws.appendChild(h); heads.set(g.id, h);
  }
  const tabs = g.tabs.filter((t) => open.has(t)), act = activeOf(g), list = h.querySelector(".ptabs"), one = tabs.length < 2;
  h.classList.toggle("single", one);
  const key = tabs.join(); if (list.dataset.key !== key) {
    list.dataset.key = key;
    list.innerHTML = tabs.map((t) => `<button class="ptab" role="tab" id="tab-${t}" aria-controls="p-${t}" data-tab="${t}"><span>${PANELS[t].name}</span><b class="count" data-count="${t}"></b></button>`).join("");
    drawCounts();
  }
  for (const b of list.children) { const on = b.dataset.tab === act; b.classList.toggle("on", on); b.setAttribute("aria-selected", String(on)); b.tabIndex = on ? 0 : -1; }
  const slot = h.querySelector(".pslot"), tools = $("tools-" + act);
  if (slot.firstElementChild !== tools) { for (const c of [...slot.children]) { c.hidden = true; el(c.id.slice(6))?.appendChild(c); } if (tools) { slot.appendChild(tools); tools.hidden = false; } }
  const mb = h.querySelector('[data-w="max"]'), big = max === g.id;
  if (mb.dataset.big !== String(big)) { mb.dataset.big = String(big); mb.innerHTML = big ? MIN : MAX; }
  mb.title = big ? "Back to its place (Esc)" : "Fill the window"; mb.setAttribute("aria-label", `${big ? "Restore" : "Enlarge"} ${PANELS[act].name}`);
  const cb = h.querySelector('[data-w="close"]'); cb.title = "Close"; cb.setAttribute("aria-label", `Close ${PANELS[act].name}`);
  h.dataset.active = act;
  requestAnimationFrame(() => moveLine(h));
  return h;
}
function moveLine(h) { const on = h.querySelector(".ptab.on"), l = h.querySelector(".line"); if (on && l) { l.style.width = on.offsetWidth - 16 + "px"; l.style.transform = `translateX(${on.offsetLeft + 8}px)`; } }
function drawBars(list) {
  const keep = new Set();
  for (const b of list) {
    keep.add(b.key);
    let e = bars.get(b.key);
    if (!e) {
      e = document.createElement("div"); e.className = "divider"; e.tabIndex = 0; e.setAttribute("role", "separator"); e.innerHTML = "<i></i>";
      e.title = "Drag to resize. Double-click to reset."; ws.appendChild(e); bars.set(b.key, e); wireBar(e);
    }
    e._b = b; e.classList.toggle("v", b.row); e.setAttribute("aria-orientation", b.row ? "vertical" : "horizontal");
    e.setAttribute("aria-label", `Resize ${label(b.a)} and ${label(b.b)}`);
    const now = Math.round(100 * b.sa / (b.sa + b.sb)); e.setAttribute("aria-valuenow", String(now)); e.setAttribute("aria-valuemin", "0"); e.setAttribute("aria-valuemax", "100");
    setBox(e, b.row ? { x: b.x - 6, y: b.y, w: 13, h: b.len } : { x: b.x, y: b.y - 6, w: b.len, h: 13 });
  }
  for (const [k, e] of bars) if (!keep.has(k)) { e.remove(); bars.delete(k); }
}
const label = (n) => (n.t === "g" ? PANELS[activeOf(n)].name : n.kids.filter(showing).map(label)[0]);

// Cubic Bezier (.65, 0, .35, 1), the tab motion's curve.
export function ease(x) {
  if (x <= 0) return 0; if (x >= 1) return 1;
  const c = (a, b, t) => 3 * a * t * (1 - t) ** 2 + 3 * b * t * t * (1 - t) + t ** 3;
  let lo = 0, hi = 1, t = x; for (let i = 0; i < 18; i++) { t = (lo + hi) / 2; if (c(0.65, 0.35, t) < x) lo = t; else hi = t; }
  return c(0, 1, t);
}
let tween = 0;
function render({ animate = false, entering = null } = {}) {
  const out = layout(), before = new Map(rects);
  for (const id of IDS) { const e = el(id); if (!e || e.dataset.folding) continue; e.hidden = !shown(id); }
  for (const [gid] of heads) if (!out.groups.has(gid)) { heads.get(gid).querySelectorAll(".pslot > *").forEach((c) => { c.hidden = true; el(c.id.slice(6))?.appendChild(c); }); heads.get(gid).remove(); heads.delete(gid); rects.delete(gid); }
  for (const [, r] of out.groups) drawHead(r.g);
  drawBars(out.bars);
  $("wsEmpty").hidden = out.groups.size > 0;
  drawDock();
  cancelAnimationFrame(tween);
  const finish = () => { for (const [gid, r] of out.groups) put(gid, r); ws.classList.remove("moving"); thaw(); app.emit("ws-moved"); };
  if (!animate || reduced.matches || !before.size) { finish(); app.emit("ws"); return; }
  freeze(); ws.classList.add("moving");
  const t0 = performance.now();
  for (const [gid, r] of out.groups) put(gid, before.get(gid) && gid !== entering ? before.get(gid) : r);
  app.emit("ws");
  const step = (now) => {
    const k = ease((now - t0) / 220);
    if (k >= 1) return finish();
    for (const [gid, r] of out.groups) { const a = before.get(gid); if (a && gid !== entering) put(gid, { x: a.x + (r.x - a.x) * k, y: a.y + (r.y - a.y) * k, w: a.w + (r.w - a.w) * k, h: a.h + (r.h - a.h) * k }); }
    app.emit("ws-moved");
    tween = requestAnimationFrame(step);
  };
  tween = requestAnimationFrame(step);
}

// ------------------------------------------------------------------ folding: a window pours into its tab
// The element itself is clipped to a funnel between where it was and its tab, so live canvases fold too.
// p goes 0 to 1 while folding away and 1 to 0 while opening.
const clamp = (v, a, b) => Math.min(b, Math.max(a, v)), smooth = (x) => { x = clamp(x, 0, 1); return x * x * (3 - 2 * x); };
export function fold(e, target, { reverse = false, ms = 300 } = {}) {
  return new Promise((done) => {
    if (!target || reduced.matches || !e.offsetWidth) return done();
    const R = e.getBoundingClientRect(), T = target.getBoundingClientRect(); if (!T.width) return done();
    const down = T.top + T.height / 2 >= R.top + R.height / 2, ty = down ? T.top + 4 : T.bottom - 4;
    e.dataset.folding = "1"; const t0 = performance.now(), keep = { transform: e.style.transform, clip: e.style.clipPath, origin: e.style.transformOrigin, z: e.style.zIndex };
    e.style.transformOrigin = "0 0"; e.style.zIndex = 60; e.style.pointerEvents = "none";
    const far = down ? R.top : R.bottom, near = down ? R.bottom : R.top;
    const draw = (p) => {
      const pull = ease(clamp(p / 0.5, 0, 1)), pour = ease(clamp((p - 0.22) / 0.78, 0, 1));
      const yFar = far + (ty - far) * pour, yNear = near + (ty - near) * ease(clamp(p / 0.4, 0, 1));
      const y0 = Math.min(yFar, yNear), y1 = Math.max(yFar, yNear) + 0.01, L = [], Rr = [];
      const at = (y) => { const q = smooth((y - far) / ((ty - far) || 1)) * pull; return [R.left + (T.left - R.left) * q, R.right + (T.right - R.right) * q]; };
      let sx = 0, x0 = 1e9; for (let i = 0; i <= 16; i++) { const y = y0 + (y1 - y0) * i / 16, [a, b] = at(y); L.push([a, i / 16]); Rr.push([b, i / 16]); sx = Math.max(sx, b - a); x0 = Math.min(x0, a); }
      sx = Math.max(sx, 1); const kx = sx / R.width;
      e.style.transform = `translate(${x0 - R.left}px, ${y0 - R.top}px) scale(${kx}, ${(y1 - y0) / R.height})`;
      const pt = ([x, f]) => `${((x - x0) / kx).toFixed(1)}px ${(f * R.height).toFixed(1)}px`;
      e.style.clipPath = `polygon(${[...L.map(pt), ...Rr.reverse().map(pt)].join(",")})`;
    };
    draw(reverse ? 1 : 0);
    const step = (now) => {
      const p = clamp((now - t0) / ms, 0, 1); draw(reverse ? 1 - p : p);
      if (p < 1) return requestAnimationFrame(step);
      delete e.dataset.folding; e.style.transform = keep.transform; e.style.clipPath = keep.clip; e.style.transformOrigin = keep.origin; e.style.zIndex = keep.z; e.style.pointerEvents = "";
      done();
    };
    requestAnimationFrame(step);
  });
}
// Where a panel lives when it is away: its tab in an open group if there is one, else its word in the bottom bar.
export function homeOf(id) { return (open.has(id) && document.getElementById("tab-" + id)) || document.querySelector(`#dock [data-dock="${id}"]`); }
const dockTab = (id) => document.querySelector(`#dock [data-dock="${id}"]`);

// ------------------------------------------------------------------ actions
export function openPanel(id, { focus = false } = {}) {
  if (!PANELS[id]) return;
  if (id === "floor3d" && !app.views["3d"]) id = "floor2d";
  const g = groupOf(id), was = shown(id), before = showing(g) && (!max || max === g.id);
  if (cls === "phone") for (const t of g.tabs) if (t !== id) open.delete(t);
  open.add(id); g.active = id;
  if (max && max !== g.id) max = null;
  if (!was) {
    render({ animate: true, entering: before ? null : g.id });
    if (!before) { const e = el(id); fold(e, dockTab(id), { reverse: true }).then(() => { if (heads.has(g.id) && rects.has(g.id)) put(g.id, rects.get(g.id)); app.emit("ws-moved"); }); }
    save();
  }
  if (focus) requestAnimationFrame(() => (document.getElementById("tab-" + id) || el(id))?.focus());
}
export function closePanel(id) {
  if (!open.has(id)) return;
  const g = groupOf(id), was = shown(id), hadFocus = el(id)?.contains(document.activeElement) || heads.get(g.id)?.contains(document.activeElement);
  if (cls === "phone") for (const t of g.tabs) open.delete(t); else open.delete(id);
  if (g.active === id) { const i = g.tabs.indexOf(id), near = [...g.tabs.slice(i + 1), ...g.tabs.slice(0, i).reverse()].find((t) => open.has(t)); if (near) g.active = near; }
  if (max === g.id && !showing(g)) max = null;
  const e = el(id), target = dockTab(id);
  if (was && e && !reduced.matches) { const p = fold(e, target); render({ animate: true }); p.then(() => { e.hidden = !shown(id); if (shown(id)) render(); app.emit("ws-moved"); }); }
  else render({ animate: true });
  if (hadFocus) dockTab(id)?.focus();
  save();
}
export function togglePanel(id) { shown(id) ? closePanel(id) : openPanel(id); }
export function toggleMax(gid) { max = max === gid ? null : gid; render({ animate: true }); save(); }
export function restoreMax() { if (!max) return false; toggleMax(max); return true; }
export const isMax = () => !!max;
export function resetWorkspace() {
  for (const c of Object.keys(DEFAULTS)) store.set(KEY + c, "null");
  const s = DEFAULTS[cls](); root = tag(s.root); open = new Set(s.open); max = null;
  if (!app.views["3d"] && open.has("floor3d")) { open.delete("floor3d"); open.add("floor2d"); }
  render({ animate: false }); app.emit("ws-reset");
}
export function setFloor(which) {
  const want = which === "both" ? ["floor3d", "floor2d"] : [which === "2d" ? "floor2d" : "floor3d"];
  if (cls === "phone") { openPanel(want[0]); return; }
  if (!app.views["3d"]) want.splice(0, want.length, "floor2d");
  if (max && !want.some((w) => groupOf(w).id === max && want.length === 1)) max = null;
  const other = ["floor3d", "floor2d"].filter((f) => !want.includes(f)), a = groupOf("floor3d"), b = groupOf("floor2d");
  const swap = want.length === 1 && shown(other[0]) && !shown(want[0]) && a !== b;
  for (const f of other) open.delete(f);
  for (const f of want) { open.add(f); groupOf(f).active = f; }
  if (a === b && want.length === 2) { a.tabs = a.tabs.filter((t) => t !== "floor2d"); insert(G(a.w, "floor2d"), a, "right"); }
  render({ animate: !swap }); save();      // one view replacing the other in the same place needs no travel
}
export const floorMode = () => { const a = shown("floor3d"), b = shown("floor2d"); return a && b ? "both" : a ? "3d" : b ? "2d" : null; };

// ------------------------------------------------------------------ moving a panel to another place
function parentOf(node, n = root) { if (n.t === "g") return null; for (const k of n.kids) { if (k === node) return n; const p = parentOf(node, k); if (p) return p; } return null; }
function insert(node, target, side) {
  tag(node);
  const dir = side === "left" || side === "right" ? "row" : "col", first = side === "left" || side === "top", p = parentOf(target);
  if (p && p.dir === dir) { node.w = target.w = target.w / 2; node.d = node.w; target.d = target.w; p.kids.splice(p.kids.indexOf(target) + (first ? 0 : 1), 0, node); return; }
  const s = tag(S(target.w, dir)); s.d = target.d; node.w = target.w = node.d = target.d = 50; s.kids = first ? [node, target] : [target, node];
  if (p) p.kids[p.kids.indexOf(target)] = s; else root = s;
}
function prune(n = root) {
  if (n.t === "g") return n.tabs.length ? n : null;
  n.kids = n.kids.map(prune).filter(Boolean);
  if (!n.kids.length) return null;
  if (n.kids.length === 1) { const k = n.kids[0]; k.w = n.w; k.d = n.d; return k; }
  return n;
}
export function movePanel(id, gid, zone) {
  const from = groupOf(id), to = groups().find((g) => g.id === gid); if (!to || (from === to && (zone === "centre" || from.tabs.length < 2))) return;
  from.tabs = from.tabs.filter((t) => t !== id); if (from.active === id) from.active = from.tabs[0];
  if (zone === "centre") { to.tabs.push(id); to.active = id; } else insert(G(50, id), to, zone);
  root = prune(); render({ animate: true }); save();
}
const ZONES = { left: [0, 0, .5, 1], right: [.5, 0, .5, 1], top: [0, 0, 1, .5], bottom: [0, .5, 1, .5], centre: [0, 0, 1, 1] };
function dragTab(e, id) {
  const start = [e.clientX, e.clientY], mark = $("dropmark"), t = e.currentTarget; let on = false, aim = null;
  const move = (ev) => {
    if (!on && Math.hypot(ev.clientX - start[0], ev.clientY - start[1]) < 8) return;
    if (!on) { on = true; document.body.classList.add("moving-panel"); }
    const b = ws.getBoundingClientRect(), x = ev.clientX - b.left, y = ev.clientY - b.top; aim = null;
    for (const [gid, r] of rects) if (heads.has(gid) && x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) {
      const u = (x - r.x) / r.w, v = (y - r.y) / r.h, near = [["left", u], ["right", 1 - u], ["top", v], ["bottom", 1 - v]].sort((p, q) => p[1] - q[1])[0];
      const zone = y - r.y < HEAD || near[1] > 0.3 ? "centre" : near[0]; aim = [gid, zone];
      const z = ZONES[zone]; mark.hidden = false; setBox(mark, { x: r.x + z[0] * r.w, y: r.y + z[1] * r.h, w: z[2] * r.w, h: z[3] * r.h });
      mark.textContent = zone === "centre" ? `${PANELS[id].name} as a tab here` : `${PANELS[id].name} here`;
    }
    if (!aim) mark.hidden = true;
  };
  const up = (ev) => {
    removeEventListener("pointermove", move); removeEventListener("pointerup", up); removeEventListener("pointercancel", up); removeEventListener("keydown", esc, true);
    document.body.classList.remove("moving-panel"); mark.hidden = true;
    if (on) { t.dataset.dragged = "1"; setTimeout(() => delete t.dataset.dragged, 0); if (aim && ev.type === "pointerup") movePanel(id, ...aim); }
  };
  const esc = (ev) => { if (ev.key === "Escape") { ev.stopPropagation(); aim = null; up(ev); } };
  addEventListener("pointermove", move); addEventListener("pointerup", up); addEventListener("pointercancel", up); addEventListener("keydown", esc, true);
}

// ------------------------------------------------------------------ dividers
function nudge(b, delta) {
  // write the sizes on screen back as weights first, so a panel held at its minimum does not jump
  const sum = b.kids.reduce((a, k) => a + k.w, 0), room = b.size.reduce((a, s) => a + s, 0);
  const ax = b.row ? 0 : 1, lo = minOf(b.a, ax), hi = b.sa + b.sb - minOf(b.b, ax);
  const sa = hi < lo ? b.sa : clamp(b.sa + delta, lo, hi);
  b.kids.forEach((k, i) => { const s = k === b.a ? sa : k === b.b ? b.sa + b.sb - sa : b.size[i]; k.w = Math.max(0.01, sum * s / room); });
}
function wireBar(e) {
  e.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return; ev.preventDefault(); e.setPointerCapture(ev.pointerId); cancelAnimationFrame(tween);
    const b = { ...e._b, size: [...e._b.size] }, at = b.row ? ev.clientX : ev.clientY; let want = 0, queued = false, moved = false;
    e.classList.add("on"); document.body.classList.add(b.row ? "resizing-x" : "resizing-y"); app.st.dragging = true;
    const paint = () => { queued = false; nudge(b, want); const out = layout(); for (const [gid, r] of out.groups) put(gid, r); drawBars(out.bars); app.emit("ws-moved"); };
    const move = (m) => { want = (b.row ? m.clientX : m.clientY) - at; if (!moved && Math.abs(want) < 2) return; if (!moved) { moved = true; freeze(); } if (!queued) { queued = true; requestAnimationFrame(paint); } };
    const end = () => {
      e.removeEventListener("pointermove", move); e.removeEventListener("pointerup", end); e.removeEventListener("pointercancel", end);
      e.classList.remove("on"); document.body.classList.remove("resizing-x", "resizing-y"); app.st.dragging = false;
      if (moved) { paint(); thaw(); save(); app.emit("ws-moved"); }
    };
    e.addEventListener("pointermove", move); e.addEventListener("pointerup", end); e.addEventListener("pointercancel", end);
  });
  const reset = () => { for (const k of e._b.split.kids) k.w = k.d; render({ animate: true }); save(); };
  e.addEventListener("dblclick", reset);
  e.addEventListener("keydown", (ev) => {
    const b = e._b, s = ev.shiftKey ? 80 : 20, d = { ArrowLeft: b.row && -s, ArrowRight: b.row && s, ArrowUp: !b.row && -s, ArrowDown: !b.row && s }[ev.key];
    if (d) { ev.preventDefault(); ev.stopPropagation(); nudge(b, d); render(); save(); }
    else if (ev.key === "Enter" || ev.key === "Home") { ev.preventDefault(); ev.stopPropagation(); reset(); }
  });
}

// ------------------------------------------------------------------ the bottom bar: every panel by name, always there
function drawDock() {
  for (const b of document.querySelectorAll("[data-dock]")) {
    const id = b.dataset.dock, on = shown(id); b.classList.toggle("on", on); b.classList.toggle("behind", open.has(id) && !on); b.setAttribute("aria-pressed", String(on));
    b.title = on ? `Close ${PANELS[id].name}` : `Open ${PANELS[id].name}`;
  }
}
const counts = {};
export function setCount(id, n, urgent = false, words = "new") { counts[id] = { n, urgent, words }; drawCounts(); }
function drawCounts() {
  for (const c of document.querySelectorAll("[data-count]")) {
    const v = counts[c.dataset.count], t = v?.n ? (v.n > 99 ? "99+" : String(v.n)) : ""; if (c.textContent !== t) { c.textContent = t; c.title = t ? `${t} ${v.words}` : ""; }
    c.classList.toggle("urgent", !!v?.urgent);
  }
  heads.forEach(moveLine);                          // a count that came or went moved the tab beside it
}

export function initWorkspace() {
  ws = $("ws"); over = $("over"); load(classOf());
  $("dock").addEventListener("click", (e) => { const b = e.target.closest("[data-dock]"); if (b) togglePanel(b.dataset.dock); });
  ws.addEventListener("click", (e) => {
    const h = e.target.closest(".phead"); if (!h) return;
    const w = e.target.closest("[data-w]"), t = e.target.closest(".ptab"), g = groups().find((x) => x.id === h.dataset.g);
    if (w?.dataset.w === "close") closePanel(activeOf(g)); else if (w?.dataset.w === "max") toggleMax(g.id);
    else if (t && !t.dataset.dragged && activeOf(g) !== t.dataset.tab) openPanel(t.dataset.tab);
  });
  ws.addEventListener("dblclick", (e) => { const h = e.target.closest(".phead"); if (h && !e.target.closest("[data-w], .pslot")) toggleMax(h.dataset.g); });
  ws.addEventListener("pointerdown", (e) => { const t = e.target.closest(".ptab"); if (t && e.button === 0 && cls !== "phone") dragTab({ clientX: e.clientX, clientY: e.clientY, currentTarget: t }, t.dataset.tab); });
  ws.addEventListener("keydown", (e) => {
    const t = e.target.closest(".ptab"); if (!t) return;
    const all = [...t.parentElement.children], i = all.indexOf(t), j = { ArrowRight: (i + 1) % all.length, ArrowLeft: (i - 1 + all.length) % all.length, Home: 0, End: all.length - 1 }[e.key];
    if (e.key === "Delete") { e.preventDefault(); closePanel(t.dataset.tab); return; }
    if (j === undefined) return; e.preventDefault(); e.stopPropagation(); openPanel(all[j].dataset.tab, { focus: true });
  });
  // the window itself: keep the arrangement for this kind of screen, or switch to the one for another
  let sized = null;
  new ResizeObserver(() => {
    const k = `${ws.clientWidth}x${ws.clientHeight}`; if (sized === k) return; const first = sized === null; sized = k; if (first) return;
    const c = classOf(); if (c !== cls) { save(); load(c); app.emit("ws-class", c); }
    render();
  }).observe(ws);
  render();
  document.fonts?.ready.then(() => heads.forEach(moveLine));
}
export const wsClass = () => cls;
// Panels as rectangles in the workspace, for the briefing to find room beside a problem.
export function rectOf(id) { if (!shown(id)) return null; const r = rects.get(groupOf(id).id); return r ? { x: r.x, y: r.y + HEAD, w: r.w, h: r.h - HEAD } : null; }
app.panels = { open: openPanel, close: closePanel, toggle: togglePanel, reset: resetWorkspace, move: movePanel, tree: () => root, shown, groups: () => groups().map((g) => ({ id: g.id, tabs: g.tabs, rect: rects.get(g.id) })) };
