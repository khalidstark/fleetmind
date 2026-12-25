// The Solver window: the real search behind a plan, drawn as a tree, and the solver's exact output.
//
// The tree. The heavy trunk joins the plans FleetMind's search kept, from the first one to the best. Every plan it
// tried and dropped is a branch from the plan it was made from, clockwise in the order they were tried, ending in a
// cross-bar; its length says how much more it cost. One that cost the same is a short hair close to its node.
// Choosing a branch opens the next level: each place every pallet could have gone, the chosen one heavy.
// OR-Tools does not show its search, so only the better plans it reported stand beside FleetMind's in the small chart.
// Nothing here is made up: every mark is a row of /api/solves/<id>, which planning/record.py wrote down.
import { app, schedule, renderer } from "./core.js";
import { $, esc, setHtml, setText, plural } from "./util.js";
import { openPanel, shown, calmMotion } from "./workspace.js";
import { msText } from "./chain.js";

const NAMES = { fleetmind: "FleetMind LNS", ortools: "OR-Tools", greedy: "Greedy" };
const num = (n) => Math.round(n).toLocaleString("en-US");
const nth = (k) => `${k + 1}${["th", "st", "nd", "rd"][(k + 1) % 100 > 10 && (k + 1) % 100 < 14 ? 0 : (k + 1) % 10] || "th"}`;
const ROUTINE = "Routine check";

let list = [], D = null, raw = "", view = "tree", picked = false, wantRun = null, note = "Loading…";
let hot = null, pin = null, routes = false;               // the branch under the pointer, the one chosen, its routes open
const cache = new Map();

// ------------------------------------------------------------------ data
let busy = false, again = false;
async function refresh() {
  if (!shown("solver")) return;
  if (busy) { again = true; return; }
  busy = true;
  try {
    const r = await fetch("/api/solves"); if (!r.ok) throw new Error(String(r.status));
    list = (await r.json()).solves;
    await choose();
  } catch { note = "The solves could not be read. Trying again."; if (!list.length) D = null; }
  busy = false; schedule("solver");
  if (again) { again = false; refresh(); }
}
// Which solve to show: the one asked for, else stay on the one picked, else the newest that something set off.
async function choose() {
  let id = null;
  if (wantRun != null) {
    id = list.findLast((s) => s.run === wantRun)?.id ?? null;
    if (id == null) note = `The solve of run ${wantRun} is no longer kept. The last 30 are.`; else { picked = id !== list.at(-1)?.id; wantRun = null; }
  }
  if (id == null && wantRun == null) {
    const held = D && list.some((s) => s.id === D.id);
    id = held && (picked || pin != null || play) ? D.id : (list.findLast((s) => s.cause !== ROUTINE) || list.at(-1))?.id ?? null;
  }
  if (id == null) { D = null; if (!list.length) note = "No solve yet. Give an order and the search behind its plan appears here."; return; }
  if (D?.id === id) return;
  await load(id);
}
let asked = 0;
async function load(id) {
  const mine = ++asked;
  if (!cache.has(id)) {
    const r = await fetch(`/api/solves/${id}`); if (!r.ok) throw new Error(String(r.status));
    const text = await r.text(); cache.set(id, { text, data: JSON.parse(text) });
    if (cache.size > 6) cache.delete(cache.keys().next().value);
  }
  if (mine !== asked) return;
  stopReplay(); const c = cache.get(id);
  D = c.data; raw = c.text; hot = pin = null; routes = false; fig = null; schedule("solver");
}
app.on("rows", (rows) => { if (rows.some((e) => e.agent === "planner")) refresh(); });
app.on("rows-cleared", () => { list = []; D = null; cache.clear(); picked = false; pin = hot = null; stopReplay(); note = "No solve yet. Give an order and the search behind its plan appears here."; refresh(); schedule("solver"); });
app.on("ws", () => { if (shown("solver")) { refresh(); schedule("solver"); } else pauseReplay(); });
app.on("theme", () => schedule("solver"));
setInterval(() => { if (!document.hidden) refresh(); }, 5000);

export function showSolve(run) { wantRun = Number(run); if (shown("solver")) refresh(); else openPanel("solver"); }
app.on("show-solve", showSolve);
// "See the search", wherever it is written
document.addEventListener("click", (e) => { const b = e.target.closest?.("[data-solve]"); if (b) { e.stopPropagation(); e.preventDefault(); const card = b.closest(".brief:not(.critical)"); showSolve(b.dataset.solve); card?.querySelector('[data-brief="close"]')?.click(); } }, true);

// ------------------------------------------------------------------ words
// "Pallet 3", as the rest of the page calls it; with its truck, or its id, only when that would name two pallets
let names = [], namesFor = null;
function nameOfPallet(j) {
  if (namesFor !== D) {
    const P = D.input.pallets, count = (f) => P.reduce((m, p) => m.set(f(p), (m.get(f(p)) || 0) + 1), new Map()), a = (p) => `Pallet ${p.number}`, one = new Set(P.map((p) => p.truck)).size < 2, b = (p) => (one ? a(p) : `${a(p)}, ${p.truck}`), A = count(a), B = count(b);
    names = P.map((p) => esc(A.get(a(p)) < 2 ? a(p) : B.get(b(p)) < 2 ? b(p) : `${b(p)} (${p.id})`)); namesFor = D;
  }
  return names[j];
}
const pallet = (j) => D.input.pallets[j], fork = (v) => D.input.forklifts[v];
const TOOK = { random: "chosen at random", costliest: "the ones that cost most", stretch: "one stretch of a forklift's list", focus: "from the lists of two or three forklifts" };
function titleOf(n) {
  if (n.outcome === "first") return "The first plan";
  return `Round ${num(n.id)}: ${{ "new best": "the best plan so far", better: "better, kept", kept: "kept", dropped: "pruned", impossible: "impossible" }[n.outcome]}`;
}
function whyOf(n) {
  const p = n.parent == null ? null : byId.get(n.parent), d = p && n.cost != null ? n.cost - p.cost : 0, from = p?.id ? `the plan from round ${num(p.id)}` : "the first plan";
  if (!p) return "Each pallet was put where it cost least, one after another. Every other plan grows from this one.";
  if (n.outcome === "impossible") return "Some pallet had nowhere to go, so there was no plan to compare.";
  if (n.outcome === "dropped") return d > 0 ? `It cost ${num(d)} more than ${from}, so it was dropped.` : `It cost the same as ${from}, so nothing was gained and it was dropped.`;
  return d < 0 ? `It cost ${num(-d)} less than ${from}, so the search went on from here.` : `It cost ${num(d)} more than ${from}, but was kept to look further.`;
}
function detailHtml(n) {
  const one = n.took?.length === 1;
  const took = n.took ? `<h4>Where ${one ? "its pallet" : `its ${n.took.length} pallets`} could have gone</h4><p>It took ${plural(n.took.length, "pallet")} out of the plan before, ${TOOK[n.kind]}, and put ${one ? "it" : "them"} back${!one && n.regret ? ", hardest to place first" : ""}. The heavy line is the place it got, the cheapest one. The cut ones would have added as much or more.</p>${placesHtml(n)}` : "";
  const show = n.plan ? `<button class="small" data-sv="routes" aria-expanded="${routes}">${routes ? "Hide its routes" : "Show its routes"}</button>${routes ? routesHtml(n.plan) : ""}` : "";
  return `<button class="linkish svback" data-sv="back">Back to the whole search</button><h3>${titleOf(n)}${n.cost != null ? `, cost ${num(n.cost)}` : ""}</h3>${show}${took}`;
}
function summaryHtml() {
  const c = D.counts, kept = c["new best"] + c.better + c.kept, lost = c.dropped + c.impossible, o = D.ortools, s = [];
  s.push(`<h3>${plural(D.input.pallets.length, "pallet")}, ${plural(D.input.forklifts.length, "forklift")}</h3>`);
  if (!D.settings.seed) s.push("<p>FleetMind's own search did not run for this one.</p>");
  else if (!D.rounds) s.push(`<p>${D.input.pallets.length < 2 ? "With one pallet there is nothing to rearrange, so the first plan is the answer." : "The first plan used all the time there was, so no other was tried."}</p>`);
  else s.push(`<p>${plural(D.rounds, "plan")} tried in ${msText(D.answers.fleetmind.to_ms)}: ${num(kept)} kept, ${num(lost)} pruned${c.impossible ? `, ${num(c.impossible)} of them impossible` : ""}.${D.same_cost ? ` ${num(D.same_cost)} of the pruned cost the same as the plan in hand.` : ""}</p>`,
    "<p>Pruned means tried and dropped for not costing less. It is a quick search, so it does not prove that no better plan exists.</p>");
  if (D.lost.shown < D.lost.of) s.push(`<p>Showing ${num(D.lost.shown)} of ${num(D.lost.of)} pruned branches, picked evenly.</p>`);
  if (o?.plans.length) s.push(`<p>OR-Tools searched after that. It reports only the better plans it finds, ${num(o.plans.length)} here, not the branches it tried.</p>`);
  else if (o) s.push("<p>OR-Tools ran after that but reported no plan of its own search.</p>");
  else if (D.note) s.push(`<p>${esc(D.note)}.</p>`);
  else if (D.settings.seed) s.push("<p>Only FleetMind LNS ran, to stay inside the time limit.</p>");
  return s.join("");
}
const clock = (ticks) => { const t = Math.round(ticks * D.tick_s); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`; };
let after = null, afterFor = null;
function times(plan) {
  if (afterFor !== D) { after = new Map(); for (const r of D.input.after) for (const i of r.after) after.set(i, r.ticks); afterFor = D; }
  return plan.map((seq, v) => { let t = 0; return seq.map((j, k) => (t = k ? t + after.get(seq[k - 1])[j] : D.input.first[v][j])); });
}
function routesHtml(plan) {
  const at = times(plan);
  return `<div class="wide"><table class="routes"><thead><tr><th>Forklift</th><th>Pallets in order, with the step each is loaded</th><th class="n">Done</th></tr></thead><tbody>${plan.map((seq, v) => `<tr><td>${esc(fork(v).name)}</td><td>${seq.length ? seq.map((j, k) => `<span class="stop"><b>${nameOfPallet(j)}</b> ${num(at[v][k])}</span>`).join(" ") : "No pallets"}</td><td class="n">${seq.length ? `${num(at[v].at(-1))} <span class="q">${clock(at[v].at(-1))}</span>` : ""}</td></tr>`).join("")}</tbody></table></div>`;
}

// ------------------------------------------------------------------ the tree
let fig = null, byId = new Map();
const f1 = (n) => Math.round(n * 10) / 10, f2 = (n) => Math.round(n * 100) / 100, NICE = [1, 2, 5], { PI, cos, sin, log1p, min, max } = Math;
const niceUpTo = (roof) => { const out = []; for (let e = 0; e < 9; e++) for (const m of NICE) if (m * 10 ** e <= roof) out.push(m * 10 ** e); return out; };
const turn = (a) => Math.atan2(sin(a), cos(a));
// A branch leaves its node towards where the trunk was going, then bends out to its own direction.
function branch(cx, cy, th, len, fwd, bar) {
  const bend = max(-0.75, min(0.75, turn(fwd - th) * 0.42)), qx = cx + cos(th + bend) * len * 0.52, qy = cy + sin(th + bend) * len * 0.52, x = cx + cos(th) * len, y = cy + sin(th) * len;
  const t = Math.atan2(y - qy, x - qx), bx = -sin(t) * bar, by = cos(t) * bar, hit = [];
  for (const u of [0.35, 0.5, 0.65, 0.8, 0.9, 1]) hit.push((1 - u) ** 2 * cx + 2 * u * (1 - u) * qx + u * u * x, (1 - u) ** 2 * cy + 2 * u * (1 - u) * qy + u * u * y);
  return { x, y, hit, d: `M${f1(cx)} ${f1(cy)}Q${f1(qx)} ${f1(qy)} ${f1(x)} ${f1(y)}${bar ? `M${f1(x - bx)} ${f1(y - by)}L${f1(x + bx)} ${f1(y + by)}` : ""}` };
}
// Laid out once at a guessed size, measured, then laid out again so that the tree fills the window.
function build(W, H) {
  lay(W, H, null);
  const F = H - 34, b = [1e9, 1e9, -1e9, -1e9];
  for (const p of fig.pts) for (let i = 0; i < p.hit.length; i += 2) { b[0] = min(b[0], p.hit[i]); b[1] = min(b[1], p.hit[i + 1]); b[2] = max(b[2], p.hit[i]); b[3] = max(b[3], p.hit[i + 1]); }
  if (fig.pts.length < 2) return void lay(W, H, { z: 1, x: W / 2, y: F / 2 });
  const pad = 14, side = 64, z = min((W - 2 * side) / max(1, b[2] - b[0]), (F - 2 * pad) / max(1, b[3] - b[1]));
  lay(W, H, { z, x: W / 2 - z * (b[0] + b[2]) / 2, y: F / 2 - z * (b[1] + b[3]) / 2 });
}
function lay(W, H, fit) {
  const N = D.nodes; byId = new Map(N.map((n) => [n.id, n]));
  const trunk = N.filter((n) => n.plan), kids = new Map(trunk.map((n) => [n.id, []]));
  for (const n of N) if (!n.plan) kids.get(n.parent)?.push(n);
  const F = H - 34, across = W >= F * 1.05, z = fit?.z ?? 1, sorted = (n) => kids.get(n.id), last = trunk.at(-1);
  const R = 200 * z, run = R * max(1.5, min(3.2, across ? (W / F) * 2 - 2 : (F / W) * 2 - 2)), lean = across ? R * 0.85 : R * 0.3;
  const over = N.filter((n) => !n.plan && n.cost != null).map((n) => n.cost - byId.get(n.parent).cost).filter((d) => d > 0).sort((a, b) => a - b);
  const top = over.at(-1) || 1, k = max(1, (over[Math.floor(over.length * 0.25)] || 1) * 0.7), r0 = R * 0.17, r1 = R * 0.4;
  const size = (d) => (d <= 0 ? r0 : r1 + (R - r1) * (log1p(d / k) / log1p(top / k)));
  // where the kept plans stand: room by how much grew from each, and falling as the cost falls
  const gaps = trunk.slice(1).map((n, i) => 1 + min(5, Math.sqrt(sorted(trunk[i]).length)) + min(n === last ? 7 : 5, Math.sqrt(sorted(n).length))), sum = gaps.reduce((a, b) => a + b, 0) || 1;
  const hi = trunk[0]?.cost ?? 0, lo = min(...trunk.map((n) => n.cost), hi), ox = fit?.x ?? 0, oy = fit?.y ?? 0;
  const at = new Map(); let s = 0;
  trunk.forEach((n, i) => { if (i) s += run * gaps[i - 1] / sum; const t = hi > lo ? lean * (hi - n.cost) / (hi - lo) : 0; at.set(n.id, across ? [ox + s, oy + t] : [ox + t, oy + s]); });
  const fwd = across ? 0 : PI / 2, back = fwd + PI, pts = [], many = N.length > 300;
  let tuft = "", hair = "", line = "", dots = "";
  trunk.forEach((n, i) => {
    const [cx, cy] = at.get(n.id), K = sorted(n), m = K.length, end = n === last, start = i === 0;
    const place = (j) => {                                                  // clockwise from the trunk that came in
      if (end && start) return back + 2 * PI * (j + 0.5) / m;
      if (end) return back + 0.7 + (2 * PI - 1.4) * (j + 0.5) / m;
      const up = Math.ceil(m / 2), tight = m > 3 ? 0.4 : 0.75;
      return j < up ? back + (start ? 0.2 : tight) + (PI - tight - (start ? 0.2 : tight)) * (j + 0.5) / up : fwd + tight + (PI - tight - (start ? 0.2 : tight)) * (j - up + 0.5) / (m - up);
    };
    tuft += `<g opacity="${f2(0.58 * max(0.45, min(1, 4.9 * r0 / max(1, m) / 1.8)))}">`;      // the more hairs, the lighter each: grey, never a black ring
    K.forEach((c, j) => {
      const th = place(j), same = c.outcome === "dropped" && c.cost <= n.cost, imp = c.outcome === "impossible";
      const b = branch(cx, cy, th, imp ? R * 0.6 : size(same ? 0 : c.cost - n.cost), fwd, same || imp ? 0 : many ? 2.2 : 3.4);
      if (imp) b.d += `M${f1(b.x - 3)} ${f1(b.y - 3)}l6 6m0-6l-6 6`;
      if (same && m > 40) { const h = b.hit; b.d = `M${f1(h[4])} ${f1(h[5])}L${f1(b.x)} ${f1(b.y)}`; }         // a full node: a fine ring round it, not a black ball
      if (same) tuft += `<path data-r="${c.id}" d="${b.d}"/>`; else hair += `<path data-r="${c.id}" d="${b.d}"/>`;
      pts.push({ n: c, x: b.x, y: b.y, hit: b.hit, d: b.d });
    });
    tuft += "</g>";
    if (i) {
      const [px, py] = at.get(trunk[i - 1].id), d = across ? `C${f1((px + cx) / 2)} ${f1(py)} ${f1((px + cx) / 2)} ${f1(cy)} ${f1(cx)} ${f1(cy)}` : `C${f1(px)} ${f1((py + cy) / 2)} ${f1(cx)} ${f1((py + cy) / 2)} ${f1(cx)} ${f1(cy)}`;
      line += `<path data-r="${n.id}" class="${D.path.includes(n.id) ? "" : "thin"}" d="M${f1(px)} ${f1(py)}${d}"/>`;
    }
    pts.push({ n, x: cx, y: cy, hit: [cx, cy] });
    dots += `<circle data-r="${n.id}" cx="${f1(cx)}" cy="${f1(cy)}" r="${trunk.length > 30 ? 2.4 : 3.6}"/>`;
  });
  const best = byId.get(D.path.at(-1)), mine = D.solver === NAMES.fleetmind; let labels = "";
  if (trunk.length > 1) { const [x, y] = at.get(trunk[0].id); labels += across ? `<text class="end" x="${f1(x - 9)}" y="${f1(y - 5)}">first</text><text class="end" x="${f1(x - 9)}" y="${f1(y + 10)}">${num(trunk[0].cost)}</text>` : `<text x="${f1(x + 9)}" y="${f1(y - 9)}">first ${num(trunk[0].cost)}</text>`; }
  if (best) {
    const [x, y] = at.get(best.id), text = mine ? `answer ${num(best.cost)}` : `FleetMind's best ${num(best.cost)}`, alone = trunk.length === 1;
    const put = alone ? [x + 14, y + 5, ""] : across ? [x - r0 - 10, y + 24, "end"] : [x + 16, y - max(20, r0 + 4), ""];
    labels += `<g class="${mine ? "answer" : "mybest"}"><circle cx="${f1(x)}" cy="${f1(y)}" r="6"/><text class="${put[2]}" x="${f1(put[0])}" y="${f1(put[1])}">${text}</text></g>`;
  }
  // the scale bar: what a branch's length means
  let bar = ""; if (over.length) {
    const x0 = 14, y = H - 20; let lastX = x0 + r0;
    bar = `<path d="M${x0} ${y}H${f1(x0 + R)}M${x0} ${y - 4}v8M${f1(x0 + r0)} ${y - 4}v8"/><text class="mid" x="${f1(x0 + r0)}" y="${y + 17}">same</text>`;
    for (const v of niceUpTo(top)) { const x = x0 + size(v); if (x - lastX >= 38) { bar += `<path d="M${f1(x)} ${y - 4}v8"/><text class="mid" x="${f1(x)}" y="${y + 17}">+${num(v)}</text>`; lastX = x; } }
  }
  const svg = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-hidden="true"><g class="tuft" style="stroke-width:${many ? 0.5 : 0.7}">${tuft}</g><g class="hair${many ? " many" : ""}">${hair}</g><g class="trunk">${line}</g><g class="dots">${dots}</g><g class="lab">${labels}</g><g class="ax">${bar}</g><g id="svHot"></g></svg>`;
  fig = { D, W, H, svg, pts, order: [...pts].sort((a, b) => a.n.id - b.n.id), at, els: null };
}
function drawHot() {
  const g = $("svHot"); if (!g || !fig) return;
  const p = fig.order.find((q) => q.n.id === (hot ?? pin));
  g.innerHTML = !p ? "" : p.d ? `<path class="hotline" d="${p.d}"/>` : `<circle class="hotring" cx="${f1(p.x)}" cy="${f1(p.y)}" r="10"/>`;
}

// ------------------------------------------------------------------ the small chart: cost over the search, both solvers on one scale
function chartSvg(W, H) {
  const T = D.path.length ? D.nodes.filter((n) => n.plan) : [], o = D.ortools?.plans || [], oa = D.answers.ortools;
  if (!T.length && !o.length) return "";
  const L = 58, B = 34, y0 = H - B - 6, y1 = 24, all = [...T.map((n) => n.cost), ...o.map((p) => p.cost), D.cost], best = min(...all), full = all.filter((c) => c - best < D.input.penalty), roof = max(1, ...full.map((c) => c - best));
  const near = T.map((n) => n.cost - best).filter((d) => d > 0), k = max(1, near.length ? min(...near) : roof / 20), y = (c) => y0 - (y0 - y1) * min(1, log1p((c - best) / k) / log1p(roof / k));
  const gap = T.length && o.length ? 22 : 0, wide = W - L - 10, wo = o.length ? (T.length ? wide * 0.4 : wide) : 0, wt = wide - wo - gap, rounds = max(1, D.rounds), x = (r) => L + wt * r / rounds, ox0 = L + wt + gap;
  const span = oa ? max(0.1, oa.to_ms - oa.from_ms) : 1, ox = (t) => ox0 + wo * min(1, max(0, (t - oa.from_ms) / span));
  let a = "", b = "", ticks = `<text class="end strong" x="${L - 9}" y="${f1(y0 + 4)}">${num(best)}</text>`, up = y0;
  T.forEach((n, i) => { a += i ? `H${f1(x(n.id))}V${f1(y(n.cost))}` : `M${f1(x(0))} ${f1(y(n.cost))}`; }); if (T.length) a += `H${f1(x(rounds))}`;
  o.forEach((p, i) => { b += i ? `H${f1(ox(p.at))}V${f1(y(p.cost))}` : `M${f1(ox(p.at))} ${f1(y(p.cost))}`; }); if (o.length) b += `H${f1(ox0 + wo)}`;
  for (const v of full.some((c) => c > best) ? niceUpTo(roof) : []) { const ty = y(best + v); if (up - ty >= 19) { ticks += `<text class="end" x="${L - 9}" y="${f1(ty + 4)}">+${num(v)}</text><path d="M${L - 5} ${f1(ty)}h5"/>`; up = ty; } }
  const dot = (cx, cy) => `<circle cx="${f1(cx)}" cy="${f1(cy)}" r="4"/>`, w = D.solver === NAMES.ortools && o.length ? dot(ox(o.at(-1).at), y(o.at(-1).cost)) : D.solver === NAMES.fleetmind && T.length ? dot(x(D.path.at(-1)), y(D.cost)) : "";
  return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-hidden="true"><g class="ax"><text x="0" y="11" class="strong">Cost during the search</text><path d="M${L} ${y1 - 4}V${y0 + 6}"/>${ticks}<path d="M${L - 5} ${f1(y0)}h5"/>
    ${T.length ? `<path d="M${L} ${y0 + 6}h${f1(wt)}"/><text x="${L}" y="${H - 14}">FleetMind LNS</text><text x="${L}" y="${H - 1}">${plural(D.rounds, "round")}</text>` : ""}${o.length ? `<path d="M${f1(ox0)} ${y0 + 6}h${f1(wo)}"/><text x="${f1(ox0)}" y="${H - 14}">OR-Tools</text><text x="${f1(ox0)}" y="${H - 1}">${msText(span)}</text>` : ""}</g>
    <path class="spine" d="${a}"/><path class="ort" d="${b}"/><g class="answer">${w}</g></svg>`;
}

// ------------------------------------------------------------------ the next level: where each pallet could have gone
const rounds = new Map();          // "solve/round" -> traced steps, or null while on its way
function trace(n) {
  const key = `${D.id}/${n.id}`; if (rounds.has(key)) return rounds.get(key);
  rounds.set(key, null); if (rounds.size > 200) rounds.delete(rounds.keys().next().value);
  fetch(`/api/solves/${D.id}/rounds/${n.id}`).then((r) => (r.ok ? r.json() : { none: true })).catch(() => ({ none: true })).then((g) => { rounds.set(key, g); schedule("solver"); });
  return null;
}
const letter = (v) => fork(v).name.split(" ").pop();
function placesHtml(n) {
  const g = trace(n); if (!g) return `<p class="q">Tracing the round…</p>`;
  if (g.none) return "";
  const was = new Map(); byId.get(n.parent).plan.forEach((seq, v) => seq.forEach((j, k) => was.set(j, [v, k])));
  return `<div class="places">${g.steps.map(({ pallet: j, places: P, chosen: c }) => {
    const W = 156, H = 86, cx = W / 2, cy = H - 9, R = H - 26, low = c ? c[0] : 0, over = P.map((p) => p[0] - low).filter((d) => d > 0), top = max(1, ...over), k = max(1, top / 12);
    let cut = "", won = "", names = ""; const groups = new Map();
    P.forEach((p, i) => { const th = PI + 0.12 + (PI - 0.24) * (i + 0.5) / P.length, on = c && p[1] === c[1] && p[2] === c[2], len = R * (0.34 + 0.66 * log1p((p[0] - low) / k) / log1p(top / k)), b = branch(cx, cy, th, on ? R * 0.8 : len, -PI / 2, on ? 0 : 2.6);
      if (on) won = `<path class="won" d="${b.d}"/><circle cx="${f1(b.x)}" cy="${f1(b.y)}" r="3.4"/>`; else cut += b.d; (groups.get(p[1]) || groups.set(p[1], []).get(p[1])).push(th); });
    for (const [v, t] of groups) { const th = (t[0] + t.at(-1)) / 2; names += `<text class="mid" x="${f1(cx + cos(th) * (R + 11))}" y="${f1(cy + 4 + sin(th) * (R + 9))}">${esc(letter(v))}</text>`; }
    const o = was.get(j), said = c ? `${o && o[0] === c[1] && o[1] === c[2] ? `back to ${esc(fork(c[1]).name)}, ${nth(c[2])}` : `to ${esc(fork(c[1]).name)}, ${nth(c[2])}${o ? `<br>was ${esc(fork(o[0]).name)}, ${nth(o[1])}` : ""}`}` : "no place was possible";
    return `<figure><svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-hidden="true"><path class="cut" d="${cut}"/>${won}${names}</svg><figcaption><b>${nameOfPallet(j)}</b><br>${said}<br><span class="q">${plural(P.length, "place")} looked at${c ? `, this adds ${num(c[0])}` : ""}</span></figcaption></figure>`;
  }).join("")}</div>`;
}
const current = () => { const id = hot ?? pin; return id == null ? null : byId.get(id) || null; };
function paintAbout(open) {
  const n = current(), p = pin != null ? byId.get(pin) : null;
  setText($("svLine"), n ? `${titleOf(n)}. ${whyOf(n)}` : D.nodes.length > 1 ? "Each branch is a plan that was tried. The trunk is what was kept, a cut branch was pruned, and its length is the cost it added." : "Only the first plan was made, so nothing branches.");
  if (!open) return;
  const side = $("svChart"), wide = $("svAbout").clientWidth >= 720 && !$("svTree").classList.contains("low"); side.hidden = !!p && !wide;
  if (!p) setHtml("svSide", summaryHtml()); else setHtml("svSide", detailHtml(p));
  if (!side.hidden) { const w = min(420, max(260, $("svAbout").clientWidth - (wide ? 320 : 28))); setHtml(side, chartSvg(p && wide ? 300 : w, 168)); }
}

// ------------------------------------------------------------------ the exact output
const table = (head, rows, cls = "") => `<div class="wide" tabindex="0"><table class="${cls}"><thead><tr>${head.map((h) => `<th${/^#/.test(h) ? ' class="n"' : ""}>${esc(h.replace(/^#/, ""))}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c, i) => `<td${/^#/.test(head[i]) ? ' class="n"' : ""}>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
const mi = (s) => `<mi>${s}</mi>`, sub = (a, b) => `<msub>${mi(a)}${mi(b)}</msub>`, sum = (i) => `<munder><mo>∑</mo>${mi(i)}</munder>`;
const FORMULA = `<math display="block"><mtext>cost</mtext><mo>=</mo>${sum("j")}${sub("w", "j")}${sub("C", "j")}<mo>+</mo>${sum("v")}${sub("T", "v")}<mo>+</mo><munder><mo>max</mo>${mi("v")}</munder>${sub("T", "v")}<mo>+</mo>${mi("P")}${mi("u")}</math>`;
function outputHtml() {
  const I = D.input, A = Object.entries(D.answers), h = [], S = D.settings;
  const xy = (c) => `${c[0]}, ${c[1]}`;
  h.push(`<section><h3>Result</h3>${table(["Solver", "#Cost", "#Time", "#Plans tried", "Used"], A.map(([k, a]) => [NAMES[k], num(a.cost), msText(a.to_ms - a.from_ms), k === "fleetmind" ? num(D.rounds) : k === "ortools" ? "not shown" : "1", NAMES[k] === D.solver ? "Yes" : a.cost === D.cost ? "No, same cost, found later" : "No"]))}${D.note ? `<p>${esc(D.note)}.</p>` : ""}<p>Times are in steps. One step is ${D.tick_s} seconds in the warehouse.</p></section>`);
  h.push(`<section><h3>How the cost adds up</h3>${FORMULA}<p>Each pallet's loading time times its weight, plus every forklift's working time, plus the time the last one is done, plus a penalty for each pallet left out.</p>${table(["Part", ...A.map(([k]) => "#" + NAMES[k])], [
    ["Pallets, time × weight", "weighted"], ["Working time of all forklifts", "work"], ["Last forklift done", "last"], [`Left out, ${num(I.penalty)} each`, "left_out"]].map(([l, t]) => [l, ...A.map(([, a]) => num(a.terms[t]))]).concat([["<b>Cost</b>", ...A.map(([, a]) => `<b>${num(a.sum)}</b>`)]]))}</section>`);
  h.push(`<section><h3>Routes</h3>${A.map(([k, a]) => `<h4>${NAMES[k]}${NAMES[k] === D.solver ? ", used" : ""}</h4>${routesHtml(a.routes)}`).join("")}${fleetDiffers() ? `<h4>What the fleet was given</h4><p>Pallets that are alike were swapped, so that forklifts keep the targets they already had. The cost is ${num(D.fleet.sum)}.</p>${routesHtml(D.fleet.routes)}` : ""}</section>`);
  const left = D.answers[Object.keys(NAMES).find((k) => NAMES[k] === D.solver)]?.left || [];
  h.push(`<section><h3>Pallets left out</h3>${left.length || I.unreachable.length ? table(["Pallet", "Why"], [...left.map((j) => [nameOfPallet(j), "No forklift allowed to take it had time or battery left"]), ...I.unreachable.map((id) => [esc(id), "No open way to it, so it was not given to the solvers"])]) : "<p>None. Every pallet has a forklift.</p>"}</section>`);
  h.push(`<section><h3>Input</h3><h4>Forklifts</h4>${table(["Forklift", "Starts at", "#Free after", "#Must be done by"], I.forklifts.map((f) => [esc(f.name), xy(f.start), num(f.offset), f.limit == null ? "no limit" : num(f.limit)]))}
    <h4>Pallets</h4>${table(["Pallet", "Id", "Shelf", "Picked up at", "Truck", "Set down at", "#Weight", "Who may take it"], I.pallets.map((p) => [`${p.number} of ${p.of} for ${esc(p.truck)}`, esc(p.id), esc(p.shelf), xy(p.pick), esc(p.truck), xy(p.drop), num(p.weight), p.team ? p.team.map((id) => esc(I.forklifts.find((f) => f.id === id)?.name || id)).join(", ") : "any forklift"]))}
    ${D.on_the_way.length ? `<h4>Already on a forklift's way</h4><p>These were fixed before the solve. Each forklift is free after its own.</p>${table(["Pallet", "Forklift", "Truck", "#Done in"], D.on_the_way.map((b) => [esc(b.id), esc(b.robot), esc(b.truck), num(b.ticks)]))}` : ""}</section>`);
  h.push(`<section><h3>Travel times</h3><details data-mat="first"><summary>To each pallet from where a forklift starts</summary></details><details data-mat="after"><summary>To each pallet from the place the last one was set down</summary></details><p>Each number is the way to the pallet, picking it up, the way to its truck and setting it down, in steps.</p></section>`);
  if (S.seed != null) h.push(`<section><h3>Settings</h3>${table(["Setting", "#Value"], [["Time for the whole solve", `${num(D.limit_ms)} ms`], ["Time for FleetMind LNS", `${S.limit_ms} ms`], ["Seed of its random numbers", S.seed], ["Share of the pallets taken out in a round", `up to ${Math.round(S.remove * 100)}%`], ["Most pallets taken out in a round", S.cap || "no limit"], ["Costlier plans kept, at the start", S.heat ? `up to ${S.heat * 100}% more` : "never"], ["Rounds that work on two or three forklifts", `${Math.round(S.focus * 100)}%`], ["Rounds that place the hardest pallet first", `${Math.round(S.regret * 100)}%`]])}</section>`);
  return h.join("");
}
const fleetDiffers = () => D.fleet && JSON.stringify(D.fleet.routes) !== JSON.stringify(D.answers[Object.keys(NAMES).find((k) => NAMES[k] === D.solver)]?.routes);
$("svOut").addEventListener("toggle", (e) => {        // a big order has a big matrix: written only when opened
  const d = e.target; if (!d.dataset?.mat || !d.open || d.querySelector("table")) return;
  const ids = D.input.pallets.map((p) => "#" + p.id);
  const rows = d.dataset.mat === "first" ? D.input.first.map((r, v) => [esc(fork(v).name), ...r.map(num)]) : D.input.after.map((r) => [`${esc(pallet(r.after[0]).truck)}, ${r.drop.join(", ")}`, ...r.ticks.map((t, j) => (r.after.length === 1 && r.after[0] === j ? "" : num(t)))]);
  d.insertAdjacentHTML("beforeend", table(["From", ...ids], rows, "mat"));
}, true);

// ------------------------------------------------------------------ drawing the window
let aboutPick = null, optKey = "", outFor = null, svgFor = null;
renderer("solver", () => {
  if (!shown("solver")) return;
  const key = list.map((s) => s.id).join() + (D?.id ?? "");
  if (key !== optKey && document.activeElement !== $("svPick")) {
    optKey = key;
    $("svPick").innerHTML = [...list].reverse().map((s) => `<option value="${s.id}"${s.id === D?.id ? " selected" : ""}>${esc(s.time)}  ${esc(s.cause)}, ${plural(s.pallets, "pallet")}</option>`).join("");
  }
  $("svPick").hidden = !list.length; $("svEmpty").hidden = !!D; setText($("svEmpty"), note);
  $("svTree").hidden = !D || view !== "tree"; $("svOut").hidden = !D || view !== "output";
  for (const b of document.querySelectorAll("[data-sview]")) { const on = b.dataset.sview === view; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); }
  for (const b of document.querySelectorAll("[data-only]")) b.hidden = !D || b.dataset.only !== view;
  if (!D) return;
  $("svReplay").disabled = !D.rounds;
  if (view === "output") { if (outFor !== D.id) { outFor = D.id; $("svOut").innerHTML = outputHtml(); $("svOut").scrollTop = 0; } return; }
  const tree = $("svTree"), about = pin != null || (aboutPick ?? tree.clientHeight >= 430);
  $("svAbout").hidden = !about; tree.classList.toggle("pinned", pin != null); tree.classList.toggle("low", tree.clientHeight < 400 && tree.clientWidth >= 720); $("svMore").setAttribute("aria-pressed", String(about)); setText($("svMore"), about ? "Hide details" : "Details");
  const host = $("svFig"), W = Math.floor(host.clientWidth), H = Math.floor(host.clientHeight);
  if (W < 80 || H < 60) { byId = new Map(D.nodes.map((n) => [n.id, n])); paintAbout(about); return; }
  if (!fig || fig.D !== D || fig.W !== W || fig.H !== H) build(W, H);
  if (svgFor !== fig) { svgFor = fig; host.innerHTML = fig.svg; fig.els = [...host.querySelectorAll("[data-r]")].map((e) => [Number(e.dataset.r), e]); host.setAttribute("aria-label", `Search tree. ${plural(D.rounds, "plan")} tried, ${D.path.length} on the way to the best, the answer costs ${num(D.cost)}. Arrow keys go through the tries, Enter opens one.`); }
  paintAbout(about); drawHot(); paintReplay();
});
new ResizeObserver(() => { if (shown("solver")) schedule("solver"); }).observe($("svFig"));

// ------------------------------------------------------------------ pointing, choosing, keys
const figBox = $("svFig");
function nearest(e) {
  const b = figBox.getBoundingClientRect(), mx = e.clientX - b.left, my = e.clientY - b.top; let best = null, bd = 22 * 22;
  for (const p of fig?.pts || []) {
    if (play && p.n.id > play.round) continue;
    for (let i = 0; i < p.hit.length; i += 2) { let d = (p.hit[i] - mx) ** 2 + (p.hit[i + 1] - my) ** 2; if (p.n.plan) d = max(0, d - 50); if (d < bd) { bd = d; best = p; } }
  }
  return best;
}
figBox.addEventListener("pointermove", (e) => { if (e.pointerType === "touch") return; const p = nearest(e), id = p?.n.id ?? null; figBox.classList.toggle("can", !!p); if (id !== hot) { hot = id; schedule("solver"); } });
figBox.addEventListener("pointerleave", () => { if (hot != null) { hot = null; schedule("solver"); } });
figBox.addEventListener("click", (e) => { const p = nearest(e); pin = p?.n.id ?? null; hot = null; routes = !!p?.n.plan; if (pin != null) $("svSide").scrollTop = 0; schedule("solver"); });
figBox.addEventListener("keydown", (e) => {
  if (!fig || e.ctrlKey || e.metaKey || e.altKey) return;
  const o = fig.order, at = o.findIndex((p) => p.n.id === pin), kept = (p) => p.n.plan; let to = null;
  if (e.key === "ArrowRight") to = o[Math.min(o.length - 1, at + 1)];
  else if (e.key === "ArrowLeft") to = o[at < 0 ? o.length - 1 : Math.max(0, at - 1)];
  else if (e.key === "ArrowDown") to = o.slice(at + 1).find(kept) || o[at];
  else if (e.key === "ArrowUp") to = o.slice(0, Math.max(0, at)).findLast(kept) || o[Math.max(0, at)];
  else if (e.key === "Home") to = o[0]; else if (e.key === "End") to = o.at(-1);
  else if ((e.key === "Enter" || e.key === " ") && at >= 0) { if (o[at].n.plan) routes = !routes; }
  else if (e.key === "Escape" && pin != null) { pin = null; }
  else return;
  e.preventDefault(); e.stopPropagation(); hot = null;
  if (to) { pin = to.n.id; const n = to.n; setText($("sayCalm"), `${titleOf(n)}${n.cost != null ? `, cost ${num(n.cost)}` : ""}. ${whyOf(n)}`); }
  schedule("solver");
});
$("svSide").addEventListener("click", (e) => { const b = e.target.closest("[data-sv]"); if (!b) return; if (b.dataset.sv === "back") { pin = null; figBox.focus({ preventScroll: true }); } else routes = !routes; schedule("solver"); });
$("p-solver").addEventListener("click", (e) => { const b = e.target.closest("[data-sview]"); if (b) setView(b.dataset.sview); });
function setView(v) { if (view === v) return; view = v; if (v !== "tree") pauseReplay(); schedule("solver"); }
$("svPick").addEventListener("change", (e) => { const id = Number(e.target.value); picked = id !== list.at(-1)?.id; e.target.blur(); load(id).catch(() => { note = "That solve is no longer kept. The last 30 are."; D = null; picked = false; schedule("solver"); }); });
$("svCopy").addEventListener("click", async () => { try { await navigator.clipboard.writeText(raw); setText($("svCopy"), "Copied"); } catch { setText($("svCopy"), "Could not copy"); } setTimeout(() => setText($("svCopy"), "Copy JSON"), 1600); });
$("svSave").addEventListener("click", () => { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([raw], { type: "application/json" })); a.download = `fleetmind-solve-${D.id}.json`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); });

$("svMore").addEventListener("click", () => { const now = !$("svAbout").hidden; aboutPick = !now; if (now) pin = null; schedule("solver"); });

// ------------------------------------------------------------------ replay: the tree grows again, round by round
let play = null;                 // { at: 0..1, on, round, last }
const LONG = 14000;              // ms for the whole search
function stopReplay() { play = null; }
function pauseReplay() { if (play?.on) { play.on = false; schedule("solver"); } }
$("svReplay").addEventListener("click", () => {
  if (play) { stopReplay(); schedule("solver"); return; }
  pin = hot = null; play = { at: 0, on: !calmMotion(), last: 0, round: 0 };        // with calm motion asked for, only the slider moves it
  if (play.on) requestAnimationFrame(tick); schedule("solver");
});
function tick(t) { if (!play?.on) return; if (play.last) play.at = Math.min(1, play.at + (t - play.last) / LONG); play.last = t; if (play.at >= 1) play.on = false; paintReplay(); if (play.on) requestAnimationFrame(tick); }
$("svPlay").addEventListener("click", () => { if (!play) return; if (play.at >= 1) play.at = 0; play.on = !play.on; play.last = 0; if (play.on) requestAnimationFrame(tick); paintReplay(); });
$("svSeek").addEventListener("input", (e) => { if (play) { play.on = false; play.at = e.target.value / 1000; paintReplay(); } });
function paintReplay() {
  $("svBar").hidden = !play; setText($("svReplay"), play ? "End replay" : "Replay"); $("svReplay").setAttribute("aria-pressed", String(!!play));
  if (!fig?.els) return;
  const upto = play ? Math.round(play.at * D.rounds) : Infinity, whole = !play || play.at >= 1;
  if (fig.upto !== upto) { fig.upto = upto; for (const [id, e] of fig.els) { const off = id > upto; if (e._off !== off) { e._off = off; e.style.display = off ? "none" : ""; } } }
  figBox.classList.toggle("part", !whole);
  if (!play) return;
  play.round = upto;
  $("svSeek").value = Math.round(play.at * 1000); setText($("svPlay"), play.on ? "Pause" : "Play");
  let low = D.nodes[0]?.cost ?? D.cost; for (const n of D.nodes) if (n.plan && n.id <= upto) low = min(low, n.cost);
  const text = `Round ${num(upto)} of ${num(D.rounds)}, best so far ${num(low)}`;
  setText($("svNow"), text); $("svSeek").setAttribute("aria-valuetext", text);
}
