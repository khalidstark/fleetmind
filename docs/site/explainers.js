// Small working models of what FleetMind does. Each runs only while it is on screen.
const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
const COL = { A: "#F2B705", B: "#1FA3A3", C: "#E0589A", D: "#4E8FE0", E: "#F2762E", F: "#6DB33F" };
const ACC = "#F2B705";
// colours follow the page theme
const C = {};
function readTheme() {
  const cs = getComputedStyle(document.documentElement), v = n => cs.getPropertyValue(n).trim();
  Object.assign(C, { bg: v("--bg"), line: v("--line2"), ink: v("--tx"), ink2: v("--tx2"), ink3: v("--tx3"), soft: v("--soft"), grid: v("--grid"), rack: v("--rack"), rack2: v("--rack2"), warn: v("--warn"), acc: v("--acc-tx") });
}
readTheme(); document.addEventListener("themechange", readTheme);
const MONO = 'semi-condensed 500 13px "Archivo", sans-serif', KEY = 'semi-condensed 700 12px "Archivo", sans-serif';

function whenVisible(el, cb) {
  new IntersectionObserver(([e]) => cb(e.isIntersecting), { threshold: 0.12 }).observe(el);
}
function animate(el, tick) {          // rAF loop that sleeps off screen
  let on = false, last = 0;
  const f = now => { const dt = Math.min(0.05, (now - (last || now)) / 1000); last = now; tick(dt); if (on) requestAnimationFrame(f); else last = 0; };
  whenVisible(el, v => { if (v && !on) { on = true; requestAnimationFrame(f); } else if (!v) on = false; });
}
function fit(c) {
  const r = c.getBoundingClientRect(), d = Math.min(devicePixelRatio || 1, 2);
  c.width = Math.round(r.width * d); c.height = Math.round(r.height * d);
  const g = c.getContext("2d"); g.setTransform(d, 0, 0, d, 0, 0); return { g, w: r.width, h: r.height };
}
const rnd = (a, b) => a + Math.random() * (b - a);
const lerp = (a, b, t) => a + (b - a) * t;
function rr(g, x, y, w, h, r) { g.beginPath(); g.roundRect(x, y, w, h, r); }

/* ------------------------------------------------------------------ 1. the loop */
(() => {
  const root = document.getElementById("xloop"); if (!root) return;
  const btns = [...root.querySelectorAll(".xl-say button")], nodes = [...root.querySelectorAll(".xl-node")];
  const out = root.querySelector(".xl-out"), pulse = root.querySelector(".xl-pulse");
  const svg = root.querySelector("svg");
  const P = [100, 300, 500, 700, 900].map(x => ({ x, y: 70 }));
  const NAMES = ["Understand", "Plan", "Act", "Watch", "Re-plan"];
  const T = x => x.replace(/ {2,}/g, "\t");
  const S = [
    [[0, '{ "action": "move", "pallets": 8, "shelf": "I",\n  "truck": "Truck 2", "forklifts": 3 }', "The Command agent turns the sentence into an order. Muse Spark reads it; a rule parser answers if the model is slow."],
     [1, "A, C and E are free and closest.\nA takes 3 pallets, C takes 3, E takes 2.\nEvery route is booked square by square, in time.", "The Planner splits the work and routes every forklift."],
     [2, "fleet/A/order   pick I-04  drop Truck 2\nfleet/C/order   pick I-07  drop Truck 2\nfleet/E/order   pick I-11  drop Truck 2", "Orders go out as VDA 5050 messages over MQTT."],
     [3, "fleet/A/state   driving   battery 81%\nfleet/C/state   lifting   battery 64%\nfleet/E/state   driving   battery 92%", "The Monitor reads every forklift's state, every tick."]],
    [[0, '{ "action": "prioritize", "truck": "Truck 3",\n  "late_truck": "Truck 2" }', "A change of plan, said in plain words."],
     [1, "Truck 3 goes first.\nA and C are empty: they turn round now.\nE is carrying a pallet: it finishes that drop first.", "Only the forklifts that should change, change."],
     [2, "fleet/A/instantActions   cancelOrder\nfleet/A/order   pick H-02  drop Truck 3\nfleet/C/order   pick H-05  drop Truck 3", "Cancel, then the new order."],
     [3, 'Supervisor is told: "Truck 3 first. A and C are on it;\nE joins after its drop. Truck 3 ready in about 6 min."', "Every change is explained back to the supervisor."]],
    [[3, "fleet/C/state   errors: obstacle ahead, aisle 4", "Nobody typed anything. A forklift's sensor found it."],
     [4, "Monitor: aisle 4 is blocked.\nA and C were going to use it. E was not.", "The Monitor raises an incident and wakes the Planner."],
     [1, "New routes for A and C round aisle 4.\nE keeps its plan. Whole fleet re-planned in about 90 ms.", "Re-planning starts from where every forklift is now."],
     [2, "fleet/A/order   new route via aisle 5\nfleet/C/order   new route via aisle 5", "The fleet never stopped."],
     [3, 'Supervisor is told: "Aisle 4 is blocked. A and C go round by aisle 5."', "And the supervisor hears what changed and why."]],
  ];
  // the path the pulse follows between two stages: straight along the row, or the return arc from Re-plan to Plan
  function between(a, b) {
    if (a === 4 && b === 1) return t => {               // cubic arc below the row
      const p0 = P[4], p3 = P[1], p1 = { x: 900, y: 165 }, p2 = { x: 300, y: 165 }, u = 1 - t;
      return { x: u*u*u*p0.x + 3*u*u*t*p1.x + 3*u*t*t*p2.x + t*t*t*p3.x, y: u*u*u*p0.y + 3*u*u*t*p1.y + 3*u*t*t*p2.y + t*t*t*p3.y };
    };
    return t => ({ x: lerp(P[a].x, P[b].x, t), y: lerp(P[a].y, P[b].y, t) });
  }
  let sc = 0, i = 0, typed = 0, hold = 0, move = null, mt = 0, auto = true, idle = 0;
  function show(k) { sc = k; i = 0; typed = 0; hold = 0; move = null; idle = 0;
    btns.forEach((b, j) => b.setAttribute("aria-pressed", String(j === k))); render(); }
  function render() {
    const [st, txt, note] = S[sc][i];
    nodes.forEach((n, j) => { n.classList.toggle("on", j === st); n.classList.toggle("done", S[sc].slice(0, i).some(s => s[0] === j)); });
    out.textContent = T(txt).slice(0, Math.floor(typed));
    const p = move ? move.f(mt) : P[st]; pulse.setAttribute("cx", p.x); pulse.setAttribute("cy", p.y);
  }
  btns.forEach((b, j) => b.addEventListener("click", () => { auto = false; show(j); }));
  if (still) { show(0); typed = 1e9; render(); return; }
  show(0);
  animate(root, dt => {
    const [st, txt] = S[sc][i];
    if (move) { mt = Math.min(1, mt + dt / 0.7); if (mt >= 1) { move = null; } render(); return; }
    if (typed < txt.length) { typed += dt * 95; render(); return; }
    hold += dt;
    if (hold > 1.6 + txt.length / 140) {
      if (i < S[sc].length - 1) { const nx = S[sc][i + 1][0]; move = { f: between(st, nx) }; mt = 0; i++; typed = 0; hold = 0; }
      else { idle += dt; if (auto && hold > 4) show((sc + 1) % S.length); }
    }
    render();
  });
})();

/* ------------------------------------------------------------------ 2. filter */
(() => {
  const root = document.getElementById("xfilter"); if (!root) return;
  const rows = [...root.querySelectorAll(".xf-row")], sum = root.querySelector(".xf-sum");
  function update() {
    const free = rows.filter(r => !r.classList.contains("out")).map(r => r.dataset.id);
    sum.textContent = free.length ? `${free.length} forklifts go to the Planner: ${free.join(", ")}.` : "No forklift can work. The Planner waits and tells the supervisor.";
  }
  const scan = () => {
    rows.forEach((r, k) => {
      r.classList.remove("out", "seen");
      setTimeout(() => { r.classList.add("seen"); if (r.dataset.bad) r.classList.add("out"); update(); }, still ? 0 : 500 + k * 420);
    });
    update();
  };
  rows.forEach(r => r.querySelector("button").addEventListener("click", () => {
    if (r.dataset.bad) delete r.dataset.bad; else r.dataset.bad = "You marked it broken";
    r.querySelector(".xf-why").textContent = r.dataset.bad || r.dataset.ok;
    r.classList.toggle("out", !!r.dataset.bad); update();
  }));
  let done = false;
  whenVisible(root, v => { if (v && !done) { done = true; scan(); } });
  update();
})();

/* ------------------------------------------------------------------ 3. assignment: pull pallets out, put them back, biggest regret first */
(() => {
  const root = document.getElementById("xassign"); if (!root) return;
  const c = root.querySelector("canvas"), status = root.querySelector(".xa-status");
  const FL = [{ id: "A", x: 8, y: 16 }, { id: "C", x: 8, y: 46 }], TRUCK = { x: 96, y: 31 };
  const HANDLE = 10, SPEED = 1.2;
  const d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) / SPEED;
  let P, plan, first, best, shown, phase, t, out, tags, msg, flash, tries, saved, layout = 0;
  // finish time of one forklift: from where it is to the nearest pallet, carry it to the truck, repeat
  function finish(f, list) {
    let at = FL[f], time = 0; const left = list.slice();
    while (left.length) {
      let k = 0; for (let j = 1; j < left.length; j++) if (d(at, P[left[j]]) < d(at, P[left[k]])) k = j;
      const p = P[left.splice(k, 1)[0]]; time += d(at, p) + d(p, TRUCK) + HANDLE; at = TRUCK;
    }
    return time;
  }
  const done = pl => Math.max(finish(0, pl[0]), finish(1, pl[1]));
  const LAYOUTS = [
    [[22, 8], [30, 20], [44, 12], [26, 30], [52, 26], [40, 50]],
    [[20, 12], [34, 8], [50, 18], [24, 26], [62, 40], [30, 52]],
    [[18, 22], [36, 14], [28, 34], [48, 30], [60, 10], [44, 50]],
  ];
  function fresh() {
    P = LAYOUTS[layout++ % LAYOUTS.length].map(([x, y]) => ({ x, y }));
    plan = [[], []];        // first plan: every pallet to the forklift that starts nearest it
    P.forEach((p, k) => plan[d(FL[0], p) <= d(FL[1], p) ? 0 : 1].push(k));
    first = best = done(plan); shown = [finish(0, plan[0]), finish(1, plan[1])];
    phase = "look"; t = 0; out = []; tags = []; flash = null; tries = 0;
    msg = "First plan: each pallet to the nearest forklift.";
  }
  function score() {        // for every pallet still out: truck done time if A takes it, if C takes it
    tags = out.map(k => {
      const v = [0, 1].map(f => { const tr = plan.map(l => l.slice()); tr[f].push(k); return done(tr); });
      return { k, v, regret: Math.abs(v[0] - v[1]), to: v[0] <= v[1] ? 0 : 1 };
    });
  }
  fresh();
  let W, Hh, g;
  const size = () => ({ g, w: W, h: Hh } = fit(c));
  addEventListener("resize", size); size();
  root.querySelector(".xa-new").addEventListener("click", fresh);

  function draw() {
    g.clearRect(0, 0, W, Hh);
    const narrow = W < 560, mapW = narrow ? W : W * 0.6, mapH = narrow ? Hh * 0.6 : Hh;
    const sx = x => 16 + (x / 100) * (mapW - 32), sy = y => 16 + (y / 62) * (mapH - 32);
    g.font = MONO; g.textBaseline = "middle";
    // trips: each pallet to the truck, in its forklift's colour
    plan.forEach((l, f) => { g.strokeStyle = COL[FL[f].id]; g.globalAlpha = .45; g.setLineDash([2, 4]);
      for (const k of l) { g.beginPath(); g.moveTo(sx(P[k].x), sy(P[k].y)); g.lineTo(sx(TRUCK.x), sy(TRUCK.y)); g.stroke(); }
      g.setLineDash([]); g.globalAlpha = 1; });
    g.fillStyle = C.soft; rr(g, sx(TRUCK.x) - 7, sy(TRUCK.y) - 26, 14, 52, 3); g.fill();
    g.fillStyle = C.ink2; g.textAlign = "right"; g.fillText("Truck", sx(TRUCK.x) - 14, sy(TRUCK.y));
    FL.forEach(fl => { g.fillStyle = COL[fl.id]; g.beginPath(); g.arc(sx(fl.x), sy(fl.y), 12, 0, 7); g.fill();
      g.fillStyle = "#000"; g.font = KEY; g.textAlign = "center"; g.fillText(fl.id, sx(fl.x), sy(fl.y) + 1); g.font = MONO; });
    P.forEach((p, k) => {
      const f = plan.findIndex(l => l.includes(k)), X = sx(p.x), Y = sy(p.y);
      if (f < 0) { g.strokeStyle = C.ink; g.setLineDash([3, 2]); rr(g, X - 8, Y - 8, 16, 16, 3); g.stroke(); g.setLineDash([]); }
      else { g.fillStyle = COL[FL[f].id]; rr(g, X - 7, Y - 7, 14, 14, 3); g.fill(); }
      if (flash && flash.k === k) { g.strokeStyle = C.ink; g.globalAlpha = flash.life; g.beginPath(); g.arc(X, Y, 12 + (1 - flash.life) * 16, 0, 7); g.stroke(); g.globalAlpha = 1; }
    });
    // beside each pallet that is out: when the truck is done if A takes it, if C takes it
    for (const tg of tags) {
      const p = P[tg.k], X = sx(p.x) + 16, Y = sy(p.y) - 14, top = tags.reduce((m, q) => q.regret > m.regret ? q : m) === tg;
      g.fillStyle = C.bg; rr(g, X, Y - 4, 122, 52, 4); g.fill();
      g.strokeStyle = top && tags.length > 1 ? C.ink : C.line; g.lineWidth = 1; rr(g, X, Y - 4, 122, 52, 4); g.stroke();
      g.textAlign = "left";
      [0, 1].forEach(f => { g.fillStyle = f === tg.to ? C.ink : C.ink3; g.fillText(`to ${FL[f].id}: ${Math.round(tg.v[f])} s`, X + 9, Y + 8 + f * 15); });
      g.fillStyle = C.acc; g.fillText(`regret ${Math.round(tg.regret)} s`, X + 9, Y + 38);
    }
    // finish time of each forklift; the truck is done when the slower one is
    const bx = narrow ? 16 : mapW + 24, by = narrow ? mapH + 26 : 60, bw = (narrow ? W - 32 : W - mapW - 48);
    const max = first * 1.08, X = v => bx + (v / max) * bw, now = [finish(0, plan[0]), finish(1, plan[1])];
    shown = shown.map((v, f) => lerp(v, now[f], 0.1));
    g.textAlign = "left";
    shown.forEach((v, f) => { const y = by + f * 40;
      g.fillStyle = C.soft; rr(g, bx, y, bw, 22, 3); g.fill();
      g.fillStyle = COL[FL[f].id]; rr(g, bx, y, Math.max(22, X(v) - bx), 22, 3); g.fill();
      g.fillStyle = "#000"; g.font = KEY; g.fillText(FL[f].id, bx + 7, y + 12); g.font = MONO;
      g.fillStyle = C.ink2; g.textAlign = "right"; g.fillText(Math.round(v) + " s", bx + bw - 6, y + 12); g.textAlign = "left"; });
    const yb = by + 92;
    g.strokeStyle = C.ink3; g.setLineDash([3, 3]); g.beginPath(); g.moveTo(X(first), by - 8); g.lineTo(X(first), by + 70); g.stroke(); g.setLineDash([]);
    g.fillStyle = C.ink; g.fillText(out.length ? `${out.length} pallet${out.length > 1 ? "s" : ""} out` : `Truck done: ${Math.round(Math.max(...shown))} s`, bx, yb);
    g.fillStyle = C.ink3; g.fillText(`First plan: ${Math.round(first)} s`, bx, yb + 20);
  }
  const STEP = { look: 2.2, pull: 2.4, put: 2.2, judge: 2.4, rest: 5 };
  function next() {
    if (phase === "look") {          // pull out two pallets: one from the forklift that finishes last, one other
      saved = plan.map(l => l.slice());
      const slow = finish(0, plan[0]) >= finish(1, plan[1]) ? 0 : 1;
      const a = plan[slow][Math.floor(Math.random() * plan[slow].length)];
      const rest = plan.flat().filter(k => k !== a), b = rest[Math.floor(Math.random() * rest.length)];
      out = [a, b]; plan = plan.map(l => l.filter(k => !out.includes(k))); score();
      msg = "Pull two pallets out. Each one gets a regret: how much worse its second choice is.";
      phase = "pull";
    } else if (phase === "pull" || phase === "put") {
      if (out.length) {
        const tg = tags.reduce((m, q) => q.regret > m.regret ? q : m);
        plan[tg.to].push(tg.k); out = out.filter(k => k !== tg.k); flash = { k: tg.k, life: 1 }; score();
        msg = `Biggest regret goes back first: to ${FL[tg.to].id}.`; phase = "put";
      } else {
        const v = done(plan);
        if (v < best - 0.5) { msg = `Truck done ${Math.round(best - v)} s sooner. Keep.`; best = v; tries = 0; }
        else { msg = "Not sooner. Undo."; plan = saved; tries++; }
        phase = tries >= 3 ? "rest" : "judge";
      }
    } else if (phase === "judge") phase = "look";
    else if (phase === "rest") fresh();
    if (phase === "rest") msg = `Best plan found: ${Math.round((1 - best / first) * 100)}% sooner than the first.`;
  }
  if (still) { draw(); status.textContent = msg; return; }
  animate(root, dt => {
    t += dt; if (flash) flash.life = Math.max(0, flash.life - dt * 1.2);
    if (t > STEP[phase]) { t = 0; next(); }
    status.textContent = msg; draw();
  });
})();

/* ------------------------------------------------------------------ 4. routes in space and time */
(() => {
  const root = document.getElementById("xroute"); if (!root) return;
  const c = root.querySelector("canvas"), stat = root.querySelector(".xr-stat");
  const W = 17, H = 9, TICK = 0.36, DIRS = [[1, 0], [0, 1], [-1, 0], [0, -1]];
  const rack = new Set();
  for (const y of [2, 4, 6]) for (let x = 3; x <= 13; x++) if (x !== 8) rack.add(x + "," + y);
  const blocked = new Set();
  const free = (x, y) => x >= 0 && y >= 0 && x < W && y < H && !rack.has(x + "," + y) && !blocked.has(x + "," + y);
  const ids = ["A", "B", "C", "E"];
  const R = ids.map((id, k) => ({ id, path: [{ x: k < 2 ? 0 : 16, y: k % 2 ? 7 : 1, h: k < 2 ? 0 : 2 }], t0: 0, goal: null, trail: [] }));
  let T = 0, frac = 0, waits = 0, turns = 0, replans = 0;
  const vres = new Map(), eres = new Map(), hold = new Map();   // square@time, move@time, square held from time
  const at = (r, t) => r.path[Math.max(0, Math.min(r.path.length - 1, t - r.t0))];
  function clear(r) {
    r.path.forEach((s, j) => { const t = r.t0 + j, k = s.x + "," + s.y + "@" + t; if (vres.get(k) === r.id) vres.delete(k);
      const n = r.path[j + 1]; if (n) { const e = s.x + "," + s.y + ">" + n.x + "," + n.y + "@" + t; if (eres.get(e) === r.id) eres.delete(e); } });
    for (const [k, v] of hold) if (v.id === r.id) hold.delete(k);
  }
  function reserve(r) {
    r.path.forEach((s, j) => { const t = r.t0 + j; vres.set(s.x + "," + s.y + "@" + t, r.id);
      const n = r.path[j + 1]; if (n) eres.set(s.x + "," + s.y + ">" + n.x + "," + n.y + "@" + t, r.id); });
    const e = r.path[r.path.length - 1]; hold.set(e.x + "," + e.y, { id: r.id, t: r.t0 + r.path.length - 1 });
  }
  const taken = (x, y, t, id) => { const v = vres.get(x + "," + y + "@" + t); if (v && v !== id) return true;
    const h = hold.get(x + "," + y); return !!(h && h.id !== id && t >= h.t); };
  function lastUse(x, y, id) { let m = -1; for (const [k, v] of vres) if (v !== id && k.startsWith(x + "," + y + "@")) m = Math.max(m, +k.split("@")[1]); return m; }
  // A* over (square, heading, time): a forklift moves straight ahead, stops to turn a quarter at a time, or waits
  function astar(r, s, goal) {
    const open = [], seen = new Set(), hz = T + 90;
    const hf = (x, y) => Math.abs(x - goal.x) + Math.abs(y - goal.y);
    const after = lastUse(goal.x, goal.y, r.id);
    open.push({ x: s.x, y: s.y, h: s.h, t: T, g: 0, f: hf(s.x, s.y), p: null });
    let n = 0;
    while (open.length && n++ < 9000) {
      let bi = 0; for (let j = 1; j < open.length; j++) if (open[j].f < open[bi].f || (open[j].f === open[bi].f && open[j].t > open[bi].t)) bi = j;
      const q = open.splice(bi, 1)[0];
      if (q.x === goal.x && q.y === goal.y && q.t > after) { const out = []; for (let z = q; z; z = z.p) out.unshift({ x: z.x, y: z.y, h: z.h }); return out; }
      if (q.t >= hz) continue;
      const nt = q.t + 1, moves = [[q.x, q.y, q.h], [q.x, q.y, (q.h + 1) % 4], [q.x, q.y, (q.h + 3) % 4], [q.x + DIRS[q.h][0], q.y + DIRS[q.h][1], q.h]];
      for (const [x, y, h] of moves) {
        if (!free(x, y) || taken(x, y, nt, r.id)) continue;
        const sw = eres.get(x + "," + y + ">" + q.x + "," + q.y + "@" + q.t); if (sw && sw !== r.id) continue;   // never head-on
        const key = x + "," + y + "," + h + "," + nt; if (seen.has(key)) continue; seen.add(key);
        open.push({ x, y, h, t: nt, g: q.g + 1, f: q.g + 1 + hf(x, y), p: q });
      }
    }
    return null;
  }
  function pickGoal(r) {
    for (let k = 0; k < 50; k++) {
      const x = Math.floor(rnd(0, W)), y = Math.floor(rnd(0, H)), cur = at(r, T);
      if (free(x, y) && !hold.has(x + "," + y) && Math.abs(x - cur.x) + Math.abs(y - cur.y) > 7 && !R.some(o => o.goal && o.goal.x === x && o.goal.y === y)) return { x, y };
    }
    return null;
  }
  function plan(r, keepGoal) {
    const s = at(r, T);
    clear(r);
    if (!keepGoal || !r.goal) r.goal = pickGoal(r);
    const p = r.goal && astar(r, s, r.goal);
    r.t0 = T; r.path = p || [s, s]; r.stuck = !p;
    reserve(r);
  }
  R.forEach(r => plan(r));
  let hover = null;
  c.addEventListener("pointermove", e => { const q = cell(e); hover = q && free(q.x, q.y) ? q : null; });
  c.addEventListener("pointerleave", () => hover = null);
  c.addEventListener("click", e => {
    const q = cell(e); if (!q || rack.has(q.x + "," + q.y)) return;
    const k = q.x + "," + q.y;
    if (R.some(r => { const a = at(r, T), b = at(r, T + 1); return (a.x === q.x && a.y === q.y) || (b.x === q.x && b.y === q.y); })) return;
    if (blocked.has(k)) blocked.delete(k); else blocked.add(k);
    // everyone whose remaining route crosses the square re-plans, from where they are now
    const hit = R.filter(r => r.path.slice(T - r.t0).some(s => s.x === q.x && s.y === q.y) || (r.goal && r.goal.x === q.x && r.goal.y === q.y));
    hit.forEach(clear); hit.forEach(r => { if (r.goal && blocked.has(r.goal.x + "," + r.goal.y)) r.goal = null; plan(r, true); replans++; });
  });
  let geo;
  function cell(e) { const b = c.getBoundingClientRect(), x = Math.floor((e.clientX - b.left - geo.ox) / geo.cs), y = Math.floor((e.clientY - b.top - geo.oy) / geo.cs);
    return x >= 0 && y >= 0 && x < W && y < H ? { x, y } : null; }
  let g, cw, ch;
  const size = () => { ({ g, w: cw, h: ch } = fit(c)); const cs = Math.floor(Math.min(cw / W, ch / H)); geo = { cs, ox: (cw - cs * W) / 2, oy: (ch - cs * H) / 2 }; };
  addEventListener("resize", size); size();
  let clock = 0;
  function step() {
    T++;
    R.forEach(r => {
      const a = at(r, T - 1), b = at(r, T);
      if (a.x === b.x && a.y === b.y && T - r.t0 < r.path.length) { if (a.h === b.h) waits++; else turns++; }
      r.trail.push({ x: b.x, y: b.y }); if (r.trail.length > 10) r.trail.shift();
    });
    // expire old reservations
    for (const k of vres.keys()) if (+k.split("@")[1] < T - 1) vres.delete(k);
    for (const k of eres.keys()) if (+k.split("@")[1] < T - 1) eres.delete(k);
    R.forEach(r => { if (T - r.t0 >= r.path.length - 1 || r.stuck) { plan(r, r.stuck); if (r.stuck) r.goal = null; } });
  }
  function draw() {
    const { cs, ox, oy } = geo, X = x => ox + x * cs, Y = y => oy + y * cs;
    g.clearRect(0, 0, cw, ch);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const k = x + "," + y;
      if (rack.has(k)) { g.fillStyle = C.rack; g.fillRect(X(x) + 1, Y(y) + 3, cs - 2, cs - 6); g.fillStyle = C.rack2; g.fillRect(X(x) + 1, Y(y) + 3, cs - 2, 2); }
      else if (blocked.has(k)) {
        g.fillStyle = "rgba(255,90,78,.16)"; g.fillRect(X(x) + 1, Y(y) + 1, cs - 2, cs - 2);
        g.strokeStyle = C.warn; g.lineWidth = 1.5; g.beginPath(); g.moveTo(X(x) + 6, Y(y) + 6); g.lineTo(X(x) + cs - 6, Y(y) + cs - 6); g.moveTo(X(x) + cs - 6, Y(y) + 6); g.lineTo(X(x) + 6, Y(y) + cs - 6); g.stroke(); g.lineWidth = 1;
      } else { g.fillStyle = C.grid; g.fillRect(X(x) + cs / 2 - 1, Y(y) + cs / 2 - 1, 2, 2); }
    }
    if (hover) { g.strokeStyle = C.warn; g.setLineDash([3, 3]); g.strokeRect(X(hover.x) + 2, Y(hover.y) + 2, cs - 4, cs - 4); g.setLineDash([]); }
    R.forEach(r => {
      const col = COL[r.id], rest = r.path.slice(Math.max(0, T - r.t0));
      // planned: dotted; driven: solid fading trail
      g.strokeStyle = col; g.globalAlpha = 0.55; g.setLineDash([1.5, 5]); g.lineCap = "round"; g.lineWidth = 2;
      g.beginPath(); rest.forEach((s, j) => j ? g.lineTo(X(s.x) + cs / 2, Y(s.y) + cs / 2) : g.moveTo(X(s.x) + cs / 2, Y(s.y) + cs / 2)); g.stroke();
      g.setLineDash([]); g.globalAlpha = 1; g.lineWidth = 1;
      if (r.goal) { g.strokeStyle = col; g.lineWidth = 1.5; g.strokeRect(X(r.goal.x) + cs * 0.25, Y(r.goal.y) + cs * 0.25, cs * 0.5, cs * 0.5); g.lineWidth = 1; }
      r.trail.forEach((s, j) => { g.fillStyle = col; g.globalAlpha = (j / r.trail.length) * 0.25; g.fillRect(X(s.x) + cs * 0.4, Y(s.y) + cs * 0.4, cs * 0.2, cs * 0.2); });
      g.globalAlpha = 1;
    });
    R.forEach(r => {
      const a = at(r, T), b = at(r, T + 1), e = frac < 0.5 ? 2 * frac * frac : 1 - Math.pow(-2 * frac + 2, 2) / 2;
      const x = X(lerp(a.x, b.x, e)) + cs / 2, y = Y(lerp(a.y, b.y, e)) + cs / 2;
      let da = (b.h - a.h + 4) % 4; if (da === 3) da = -1;
      const ang = (a.h + da * e) * Math.PI / 2, s = cs * 0.62;
      const waiting = a.x === b.x && a.y === b.y && a.h === b.h && T - r.t0 < r.path.length - 1;
      if (waiting || r.stuck) { g.strokeStyle = r.stuck ? C.warn : C.ink; g.globalAlpha = 1 - frac; g.beginPath(); g.arc(x, y, s * 0.6 + frac * cs * 0.4, 0, 7); g.stroke(); g.globalAlpha = 1; }
      g.save(); g.translate(x, y); g.rotate(ang);
      g.fillStyle = COL[r.id]; rr(g, -s / 2, -s / 2, s, s, 4); g.fill();
      g.fillStyle = C.ink2; g.fillRect(s / 2, -s * 0.3, s * 0.34, 2.5); g.fillRect(s / 2, s * 0.3 - 2.5, s * 0.34, 2.5);   // forks point the way it faces
      g.rotate(-ang); g.fillStyle = "#000"; g.font = `semi-condensed 700 ${Math.round(s * 0.5)}px "Archivo", sans-serif`; g.textAlign = "center"; g.fillText(r.id, 0, s * 0.18);
      g.restore();
    });
  }
  const say = () => stat.textContent = replans ? `Re-planned ${replans} times.` : "Click a square to block it.";
  if (still) { draw(); say(); return; }
  animate(root, dt => { clock += dt; frac += dt / TICK; while (frac >= 1) { frac -= 1; step(); } draw(); say(); });
})();

/* ------------------------------------------------------------------ 5. messages over MQTT */
(() => {
  const root = document.getElementById("xsend"); if (!root) return;
  const svg = root.querySelector("svg"), log = root.querySelector(".xs-log"), NS = "http://www.w3.org/2000/svg";
  const robots = ["A", "C", "E"], w0 = svg.querySelector("#w0"), wr = [1, 2, 3].map(k => svg.querySelector("#w" + k));
  const L0 = w0.getTotalLength(), Lr = wr.map(w => w.getTotalLength());
  const packets = []; let t = 0, next = 0, n = 118;
  const msgs = [
    r => [`fleet/${r}/order`, `order o-${n}: pick at K3, drop at Truck 2`, true],
    r => [`fleet/${r}/state`, `driving, battery ${60 + Math.floor(Math.random() * 35)}%`, false],
    r => [`fleet/${r}/state`, `lifting pallet I-04, battery ${60 + Math.floor(Math.random() * 35)}%`, false],
  ];
  function send() {
    const k = Math.floor(Math.random() * 3), id = robots[k], [topic, text, down] = msgs[Math.floor(Math.random() * 3)](id); n++;
    const col = down ? ACC : COL[id], dot = document.createElementNS(NS, "circle");
    dot.setAttribute("r", 3.2); dot.setAttribute("fill", col); dot.setAttribute("class", "pk"); dot.style.color = col;
    svg.insertBefore(dot, svg.querySelector(".hub"));
    packets.push({ dot, k, down, t: 0 });
    const li = document.createElement("li"); li.innerHTML = "<b></b><span></span>";
    li.firstChild.textContent = topic; li.firstChild.style.color = col; li.lastChild.textContent = text;
    log.prepend(li); while (log.children.length > 6) log.lastChild.remove();
  }
  function at(p) {      // first half: FleetMind to Mosquitto (or robot to Mosquitto); second half: on to the other end
    const u = p.t < 0.5 ? p.t * 2 : (p.t - 0.5) * 2, e = u < .5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
    const leg = p.down ? (p.t < 0.5 ? [w0, L0, e] : [wr[p.k], Lr[p.k], e]) : (p.t < 0.5 ? [wr[p.k], Lr[p.k], 1 - e] : [w0, L0, 1 - e]);
    return leg[0].getPointAtLength(leg[1] * leg[2]);
  }
  if (still) { for (let k = 0; k < 5; k++) send(); packets.forEach(p => p.dot.remove()); return; }
  animate(root, dt => {
    t += dt; if (t > next) { send(); next = t + rnd(0.7, 1.3); }
    for (let k = packets.length - 1; k >= 0; k--) {
      const p = packets[k]; p.t += dt / 1.8;
      if (p.t >= 1) { p.dot.remove(); packets.splice(k, 1); continue; }
      const q = at(p); p.dot.setAttribute("cx", q.x); p.dot.setAttribute("cy", q.y);
      p.dot.style.opacity = Math.min(1, p.t * 8, (1 - p.t) * 8);
    }
  });
})();
