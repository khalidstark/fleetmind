// One decision as a chain: who noticed what, what each agent did about it and why, and how it ended.
// The model (rows of a run -> steps -> outcome) and the drawing are shared by the live briefing and by
// How it decided, so both speak the same visual language.
//
// Nothing here is invented. A step comes from row.thought when the server sends one, else from the row's own
// title and detail; times are the measured ones; alternatives appear only when the server compared them.
import { app } from "./core.js";
import { esc, plural } from "./util.js";

export const AGENTS = ["command", "orchestrator", "planner", "monitor", "advisor", "reporter"];
export const nameOf = (a) => (a ? String(a).charAt(0).toUpperCase() + String(a).slice(1) : "");

const runs = new Map();          // run -> { run, rows, steps, outcome, ... }
export const runOf = (id) => runs.get(Number(id));
export function resetRuns() { runs.clear(); }

const MS = /\bin ([\d.]+) ms\b/;
// the row of a plan that was really solved: its search can be opened in the Solver window
export const solveOf = (e) => (e.agent === "planner" && e.run != null && /^Plan solved/.test(e.title) ? e.run : null);
function stepOf(e) {
  const t = e.thought;
  if (t && t.say) return { id: e.id, from: t.from || e.agent, to: t.to || null, kind: t.kind || "act", say: t.say, why: t.why || null, options: t.options || null, facts: t.facts || null, ms: t.ms ?? null, level: e.level, time: e.time, solve: solveOf(e) };
  const m = MS.exec(e.title);
  return { id: e.id, from: e.agent, to: null, kind: null, say: e.title, why: e.detail || null, options: null, facts: null, ms: m ? Number(m[1]) : null, level: e.level, time: e.time, raw: true, solve: solveOf(e) };
}
// Add rows to their runs; returns the runs that changed.
export function addToRuns(list) {
  const changed = new Set();
  for (const e of list) {
    if (e.run == null) continue;
    let r = runs.get(e.run);
    if (!r) {
      runs.set(e.run, r = { run: e.run, rows: [], steps: [], outcome: null, told: false, alert: null, at: Date.now() });
      if (runs.size > 3000) runs.delete(runs.keys().next().value);
    }
    if (r.rows.some((x) => x.id === e.id)) continue;
    r.rows.push(e); changed.add(r);
    if (r.rows.length > 1 && r.rows[r.rows.length - 2].id > e.id) r.rows.sort((a, b) => a.id - b.id);
    if (e.meta?.alert || e.data?.alert) r.alert ||= e.meta?.alert || e.data.alert;
    if (e.thought) r.told = true;
    if (e.meta?.outcome) r.outcome = { ...e.meta.outcome, run: e.run };
  }
  for (const r of changed) {
    // once a run tells its thoughts, its other rows are the raw record: they stay in Logs
    const rows = r.told ? r.rows.filter((x) => x.thought) : r.rows.filter((x) => x.level !== "routine" && x.title !== "Reported to supervisor");      // the report is the outcome
    // "Told you: ..." is the outcome said a second time: the outcome stands for it, and Logs keeps the line
    r.steps = rows.filter((x) => !(r.outcome?.text && x.thought?.kind === "report")).map(stepOf);
    r.steps.forEach((s, i) => { const n = r.steps[i + 1]; if (s.raw && n && n.from !== s.from) s.to = n.from; });
  }
  return [...changed];
}
// What started it, in a few words.
export function causeOf(r) {
  const c = r.rows.find((e) => e.agent === "command");
  if (c) { const q = /^"(.+?)"/.exec(c.detail || ""); if (q) return q[1]; }
  return r.steps[0]?.say || r.rows[0]?.title || "Decision";
}
export const kindOf = (r) => (r.rows.some((e) => e.agent === "command") ? "order" : r.rows.some((e) => e.level === "alert" || e.level === "warn" || e.meta?.alert) ? "problem" : r.rows.some((e) => e.agent === "monitor" && e.level !== "routine") ? "problem" : r.rows.some((e) => e.agent === "advisor") ? "move" : "routine");
export function outcomeOf(r) {
  if (r.outcome?.text) return { level: "info", ...r.outcome };
  // older rows carry no outcome: the reporter's own words are what the supervisor was told
  const rep = [...r.rows].reverse().find((e) => e.agent === "reporter" && e.title === "Reported to supervisor");
  return rep ? { text: rep.detail, level: "info", total_ms: null } : null;
}
// The change is counted from the ready time just before the problem ("was", which never moves) to the one Trucks shows now, so
// the two always add up. Once the truck's order changed or a later decision moved it, the change stays as it was recorded:
// what came later is not this problem's doing.
const minutesFrom = (a, b) => { const v = (x) => { const [h, m] = x.split(":"); return h * 60 + Number(m); }, d = v(b) - v(a); return d > 720 ? d - 1440 : d < -720 ? d + 1440 : d; };
const movedLater = (o, id) => { for (const r of runs.values()) if (r.run > o.run && r.outcome?.trucks?.some((x) => x.id === id && x.min !== 0)) return true; return false; };
const changeOf = (o, m, t, at) => (t && at && m.was && t.needed === m.needed && !movedLater(o, m.id) ? minutesFrom(m.was, at) : m.min);
// The same outcome in words that stay true: the change the run made, and any clock time is the forecast of this moment,
// not of the moment it was said. clock: name the time even after a change (for when the Trucks panel is not in view);
// live: false tells it as the record of its own time; skip: a truck the heading speaks of already. What was said word for word is in Logs.
export function tell(o, { live = true, lead = true, clock = false, skip = null } = {}) {
  if (!o.trucks) return o.text;      // a server without the parts
  const moves = o.trucks.filter((m) => m.text && m.id !== skip); if (!moves.length && skip === null) return o.text;
  const said = moves.map((m) => {
    if (!m.eta) return m.text;
    const t = live && app.st.snap?.fleet.trucks.find((x) => x.id === m.id), at = t ? t.forecast_eta || t.eta : m.eta, min = changeOf(o, m, t, at), n = Math.abs(min || 0);
    if (t && t.needed > 0 && t.loaded >= t.needed) return `${m.id} is loaded.`;
    const over = t ? (t.margin_min < -0.5 ? `${Math.round(-t.margin_min)} min` : "") : /, (\d+ min) after it should leave/.exec(m.text)?.[1];
    if (min === 0 && over) return `${m.id} still leaves ${over} late.`;
    const what = min == null ? (live ? `ready${at ? ` at ${at}` : " when a forklift is free"}` : `planned for ${at}`) : `${n ? `will be ready ${n} min ${min > 0 ? "later" : "sooner"}` : "keeps its ready time"}${clock && at ? `, ${n ? "at " : ""}${at}` : ""}`;
    return `${m.id} ${what}${over ? `, ${over} after it should leave` : ""}.`;
  });
  return [lead && o.lead, ...said].filter(Boolean).join(" ");
}
export function totalMs(r) {
  if (r.outcome?.total_ms != null) return r.outcome.total_ms;
  const t = r.steps.reduce((a, s) => a + (s.ms || 0), 0); return t || null;
}
export const msText = (n) => (n == null ? "" : n < 0.1 ? "under 0.1 ms" : n < 10 ? `${Math.round(n * 10) / 10} ms` : n < 1000 ? `${Math.round(n)} ms` : `${(n / 1000).toFixed(1)} s`);

// The first forklift, truck or aisle a sentence names, so the floor can point at it while the step is shown.
export function subjectOf(text) {
  const m = app.st.snap; if (!m || !text) return null;
  let q = /\bForklift ([A-Z])\b/.exec(text); if (q) { const r = m.fleet.robots.find((f) => f.name === `Forklift ${q[1]}`); if (r) return { kind: "robot", id: r.id }; }
  q = /\((\d+),\s?(\d+)\)/.exec(text); if (q) return { kind: "cell", id: `${q[1]},${q[2]}`, cell: [Number(q[1]), Number(q[2])] };
  q = /\bAisle [\w-]+/.exec(text); if (q && app.st.init?.aisles.some((a) => a.name === q[0])) return { kind: "aisle", id: q[0] };
  q = /\bTruck \d+\b/.exec(text); if (q && m.fleet.trucks.some((t) => t.id === q[0])) return { kind: "truck", id: q[0] };
  return null;
}

// ------------------------------------------------------------------ drawing
// The options that were compared: the chosen one is a solid bar, the others are set aside with the reason.
// A tie is shown as a tie: two equal boxes, and in words which one was kept.
const costOf = (o) => /cost ([\d,.]+)/.exec(o.result || "")?.[1];
export function optionsHtml(list, full = true) {
  if (!list?.length) return "";
  const won = list.find((o) => o.chosen), tie = !!won && list.length > 1 && list.every((o) => o.chosen || (costOf(won) ? costOf(o) === costOf(won) : /^same\b/i.test(o.why_not || "")));
  const sorted = [...list].sort((a, b) => !!b.chosen - !!a.chosen);
  const tieLine = tie ? `<div class="tieline">A tie: ${esc(list.find((o) => !o.chosen).why_not || "both came out equal")}.</div>` : "";
  if (tie && !full) return tieLine;
  return `${tieLine}<ul class="opts${tie ? " even" : ""}">${sorted.map((o) => `<li class="${o.chosen ? "won" : "lost"}"><span class="ol"><span class="sr">${o.chosen ? "Chosen: " : tie ? "Equal: " : "Not chosen: "}</span><b>${esc(o.label)}</b>${o.result ? `<span class="or">${esc(o.result)}</span>` : ""}</span>${!o.chosen && !tie && o.why_not ? `<span class="on">${esc(o.why_not)}</span>` : ""}</li>`).join("")}</ul>`;
}
// Steps read as a relay: each hand-off is a rule that leaves one agent's name and arrives at the next one's,
// one indent further in. An agent that keeps the work keeps its place.
// compact (the briefing): one line per step with the agent's name in a column of its own, so four or five steps
// fit in the space the relay gives two; a new name in that column is the hand-off.
export function chainHtml(steps, { upto = steps.length, active = -1, link = false, full = true, compact = false } = {}) {
  let depth = -1, last = null, html = "";
  for (let i = 0; i < Math.min(upto, steps.length); i++) {
    const s = steps[i], same = s.from === last, next = steps[i + 1], hand = next && i + 1 < upto && next.from !== s.from;
    if (!same) depth = Math.min(depth + 1, 5);
    last = s.from;
    const open = full || i === active;
    html += `<li class="st${same ? " same" : ""}${i === active ? " now" : ""}${hand && depth < 5 && !compact ? " hand" : ""}${s.level === "alert" ? " bad" : ""}" style="--d:${depth}" data-step="${esc(s.id)}"${link ? ' role="button" tabindex="0"' : ""}>
      <div class="sh">${same ? "" : `<span class="who">${esc(nameOf(s.from))}</span>`}${s.ms != null ? `<span class="ms">${msText(s.ms)}</span>` : ""}</div>
      <div class="say">${esc(s.say)}</div>
      ${open && s.why ? `<div class="why">${esc(s.why)}</div>` : ""}
      ${optionsHtml(s.options, full)}
      ${full && s.facts?.length ? `<dl class="facts">${s.facts.map((f) => `<div><dt>${esc(f.label)}</dt><dd>${esc(f.value)}</dd></div>`).join("")}</dl>` : ""}</li>`;
    // a line of its own, not inside the step: in the live card the step itself is a button
    if (s.solve != null) html += `<li class="stsee" style="--d:${depth}"><button class="linkish" data-solve="${s.solve}">See the search</button></li>`;
  }
  return html ? `<ol class="chain${compact ? " compact" : ""}">${html}</ol>` : "";
}
export function outcomeHtml(r, cls = "") {
  const o = outcomeOf(r); if (!o) return "";
  return `<p class="outcome ${esc(o.level)} ${cls}">${esc(tell(o, { live: false }))}</p>`;
}
export const stepCount = (r) => `${plural(r.steps.length, "step")}${totalMs(r) != null ? ` in ${msText(totalMs(r))}` : ""}`;
