// Logs: the exact record, line by line, as the agents wrote it. Nothing here is reworded or summed up; a line
// opens to its raw JSON. Only the lines in view exist in the page, so a whole session of thousands stays smooth.
import { app, schedule, renderer } from "./core.js";
import { $, esc, setHtml, setText } from "./util.js";
import { openPanel, shown } from "./workspace.js";
import { addHistory } from "./trace.js";
import { AGENTS, solveOf } from "./chain.js";

const ROW = 20, OVER = 12, LEVELS = ["routine", "info", "action", "good", "warn", "alert"];
const box = $("logBox"), rowsEl = $("logRows"), pad = $("logPad"), filter = $("logFilter"), find = $("logFind");
let entries = [], lines = [], hits = [], hitAt = -1, follow = true, paused = false, held = 0, unseen = 0;
let clearedAt = null, stale = true, loaded = false, sel = null, widest = 0;
const openSet = new Set();

// ------------------------------------------------------------------ one line, exactly
const two = (n, w = 2) => String(n).padStart(w, "0");
function wall(at) { const d = at ? new Date(at) : null; return d && !isNaN(d) ? `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}.${two(d.getMilliseconds(), 3)}` : ""; }
const isBus = (e) => e.topic !== undefined;
const keyOf = (e) => (isBus(e) ? `m${e.id}` : `r${e.id}`);
const jsonOf = (e) => (isBus(e) ? e.payload : { data: e.data ?? null, thought: e.thought ?? null, meta: e.meta ?? null });
function cols(e) {
  if (isBus(e)) return { at: "", clock: "", run: "", agent: "bus", level: e.dir === "down" ? "to robot" : "from", title: e.topic, detail: JSON.stringify(e.payload), to: "" };
  return { at: wall(e.at), clock: e.time || "", run: e.run ?? "", agent: e.agent || "", level: e.level || "", title: e.title || "", detail: e.detail || "", to: e.thought?.to || "" };
}
let hasWall = false;
export function textOf(e) {
  const c = cols(e);
  return `${hasWall ? c.at.padEnd(12) + "  " : ""}${c.clock.padEnd(5)}  ${(c.run !== "" ? `run ${c.run}` : "").padEnd(8)}  ${c.agent.padEnd(12)}  ${c.level.padEnd(8)}  ${c.title}${c.detail ? `  ${c.detail}` : ""}${c.to ? `  to ${c.to}` : ""}`.replace(/\r?\n/g, " ");
}
function lineHtml(l, k) {
  const e = l.e, top = `top:${k * ROW}px`;
  if (l.j >= 0) return `<div class="ln js" style="${top}">${" ".repeat(hasWall ? 21 : 7)}${l.text.length < 90 ? `<span class="short">${esc(l.text)}</span>` : esc(l.text)}</div>`;
  const c = cols(e), q = find.value.trim().toLowerCase(), hot = q && hits[hitAt] === k;
  const m = (s) => { s = String(s).replace(/\r?\n/g, " "); if (!q) return esc(s); const low = s.toLowerCase(); let out = "", i = 0; for (;;) { const j = low.indexOf(q, i); if (j < 0) return out + esc(s.slice(i)); out += esc(s.slice(i, j)) + `<mark>${esc(s.slice(j, j + q.length))}</mark>`; i = j + q.length; } };
  const gap = (s, n) => " ".repeat(Math.max(0, n - String(s).length));
  return `<div class="ln ${esc(e.level || "")}${isBus(e) ? " busln" : ""}${hot ? " hot" : ""}${sel === keyOf(e) ? " sel" : ""}${openSet.has(keyOf(e)) ? " open" : ""}" style="${top}" data-k="${keyOf(e)}" data-id="${keyOf(e)}"><span class="pre">${hasWall ? `<i>${esc(c.at.padEnd(12))}</i>  ` : ""}<i>${esc(c.clock.padEnd(5))}</i>  ${c.run !== "" ? `<button data-run="${c.run}" title="Open run ${c.run} in How it decided">run ${m(c.run)}</button>${gap(`run ${c.run}`, 8)}` : " ".repeat(8)}  <span class="a a-${esc(c.agent)}">${m(c.agent)}</span>${gap(c.agent, 12)}  </span><span class="l">${m(c.level)}</span>${gap(c.level, 8)}  <b>${m(c.title)}</b>${c.detail ? `  ${m(c.detail)}` : ""}${c.to ? `  <u>to ${m(c.to)}</u>` : ""}${solveOf(e) != null ? `  <button data-solve="${e.run}" title="Open the search behind this plan">see the search</button>` : ""}</div>`;
}

// ------------------------------------------------------------------ which lines
// The box only filters: "planner", "run 12", "level warn", or any words.
function parse(q) {
  const f = { run: null, level: null, agents: [], words: [] };
  const rest = q.toLowerCase().replace(/\brun\s*#?(\d+)/g, (_, n) => { f.run = Number(n); return " "; }).replace(/\blevel\s+(\w+)/g, (_, l) => { f.level = l; return " "; });
  for (const w of rest.split(/\s+/).filter(Boolean)) (AGENTS.includes(w) ? f.agents : f.words).push(w);
  return f;
}
let F = parse("");
function pass(e) {
  const a = $("logAgent").value, l = $("logLevel").value;
  if (clearedAt && !(isBus(e) ? e.id > clearedAt.bus : e.id > clearedAt.row)) return false;
  if (isBus(e)) { if (a || l || F.run != null || F.level || F.agents.length) return false; return F.words.every((w) => textOf(e).toLowerCase().includes(w)); }
  if (a && e.agent !== a) return false;
  if (l && e.level !== l) return false;
  if (F.run != null && e.run !== F.run) return false;
  if (F.level && !(e.level || "").startsWith(F.level)) return false;
  if (F.agents.length && !F.agents.includes(e.agent)) return false;
  return !F.words.length || F.words.every((w) => textOf(e).toLowerCase().includes(w));
}
function pushLines(e) {
  const text = textOf(e); widest = Math.max(widest, Math.min(text.length, 600)); lines.push({ e, j: -1 });
  if (openSet.has(keyOf(e))) JSON.stringify(jsonOf(e), null, 2).split("\n").forEach((t, j) => { lines.push({ e, j, text: t }); widest = Math.max(widest, Math.min(t.length + 24, 600)); });
}
function rebuild() {
  stale = false; hasWall = app.st.timeline.some((e) => e.at); entries = [];
  const rows = app.st.timeline, bus = $("logBus").checked ? app.st.bus : [];
  let i = 0, j = 0;                                  // both are in order already: merge them by simulation step
  while (i < rows.length || j < bus.length) { const e = j >= bus.length || (i < rows.length && (rows[i].tick ?? 0) <= (bus[j].tick ?? 0)) ? rows[i++] : bus[j++]; if (pass(e)) entries.push(e); }
  relines();
}
function relines() { lines = []; widest = 0; for (const e of entries) pushLines(e); search(false); }
function search(jump) {
  const q = find.value.trim().toLowerCase(); hits = [];
  if (q) lines.forEach((l, k) => { if (l.j < 0 && textOf(l.e).toLowerCase().includes(q)) hits.push(k); });
  if (!hits.length) hitAt = -1; else if (jump || hitAt < 0 || hitAt >= hits.length) { const first = Math.floor(box.scrollTop / ROW); hitAt = Math.max(0, hits.findIndex((k) => k >= first)); }
  setText($("logHits"), !q ? "" : hits.length ? `${hitAt + 1} of ${hits.length}` : "No match");
  $("logPrev").disabled = $("logNext").disabled = !hits.length;
  if (jump && hits.length) reveal(hits[hitAt]);
}
function reveal(k) { follow = false; box.scrollTop = Math.max(0, k * ROW - box.clientHeight / 2); schedule("logs"); }
const step = (d) => { if (!hits.length) return; hitAt = (hitAt + d + hits.length) % hits.length; setText($("logHits"), `${hitAt + 1} of ${hits.length}`); reveal(hits[hitAt]); };

// ------------------------------------------------------------------ new lines
app.on("rows", (list) => incoming(list));
app.on("bus-rows", (list) => { if ($("logBus").checked) incoming(list); });
function incoming(list) {
  if (paused) { held += list.length; if (shown("logs")) schedule("logs"); return; }
  if (stale || !shown("logs")) { stale = true; return; }
  if (!hasWall && list.some((e) => e.at)) { stale = true; schedule("logs"); return; }
  const n = lines.length; for (const e of list) if (pass(e)) { entries.push(e); pushLines(e); }
  if (!follow) unseen += lines.length - n;
  if (find.value) search(false);
  schedule("logs");
}
app.on("rows-cleared", () => { entries = []; lines = []; openSet.clear(); clearedAt = null; stale = true; loaded = false; unseen = held = 0; if (shown("logs")) { load(); schedule("logs"); } });
app.on("connection", (up) => { if (up) { loaded = false; if (shown("logs")) load(); } });
async function load() {
  if (loaded) return; loaded = true;
  try { const r = await fetch("/api/log"); if (!r.ok) throw new Error(r.status); const j = await r.json(); addHistory(j.decisions || []); stale = true; schedule("logs", "trace"); }
  catch { loaded = false; setText($("logNote"), "Could not load the earlier lines. Showing what arrived since the page opened."); return; }
  setText($("logNote"), "");
}
app.on("ws", () => { if (shown("logs")) { load(); schedule("logs"); } });

renderer("logs", () => {
  if (!shown("logs")) return;
  if (stale && !paused) rebuild();
  pad.style.height = `${lines.length * ROW + 8}px`; pad.style.width = $("logWin").style.width = `${widest + 4}ch`;
  if (follow) { box.scrollTop = box.scrollHeight; unseen = 0; }
  paint();
  const back = $("logBack"); back.hidden = follow; setText(back, unseen ? `Back to live, ${unseen} new` : "Back to live");
  setText($("logPause"), paused ? (held ? `Resume, ${held} new` : "Resume") : "Pause"); $("logPause").setAttribute("aria-pressed", String(paused)); $("logPause").classList.toggle("on", paused);
  setText($("logCount"), `${entries.length.toLocaleString()} ${entries.length === 1 ? "line" : "lines"}`);
});
// The rows stand in a window that stays put while the box scrolls, and are moved by hand: whatever the speed, there is
// never an empty stretch between a scroll and the drawing of its lines.
function paint() {
  rowsEl.style.transform = `translateY(${-box.scrollTop}px)`;
  if (holding()) return;
  if (!lines.length) { setHtml(rowsEl, `<div class="ln none">${clearedAt ? "Cleared on this screen only. New lines appear here." : app.st.timeline.length ? "No line matches." : "Waiting for the first line."}</div>`); return; }
  const a = Math.max(0, Math.floor(box.scrollTop / ROW) - OVER), b = Math.min(lines.length, Math.ceil((box.scrollTop + box.clientHeight) / ROW) + OVER);
  let html = ""; for (let k = a; k < b; k++) html += lineHtml(lines[k], k);
  setHtml(rowsEl, html);
}
box.addEventListener("scroll", () => {
  const at = box.scrollTop + box.clientHeight >= box.scrollHeight - ROW; if (at !== follow) { follow = at; if (at) unseen = 0; schedule("logs"); }
  paint();
}, { passive: true });
const holding = () => { const s = getSelection(); return s && !s.isCollapsed && rowsEl.contains(s.anchorNode); };    // do not redraw under a selection
new ResizeObserver(() => { if (shown("logs")) schedule("logs"); }).observe(box);

// ------------------------------------------------------------------ hands on it
const toggleLine = (k) => { openSet.has(k) ? openSet.delete(k) : openSet.add(k); const top = box.scrollTop, f = follow; follow = false; relines(); schedule("logs"); requestAnimationFrame(() => { box.scrollTop = top; paint(); follow = f && !openSet.has(k); }); };
rowsEl.addEventListener("click", (e) => {
  const r = e.target.closest("[data-run]"); if (r) { app.emit("show-run", Number(r.dataset.run)); return; }
  if (holding()) return;
  const l = e.target.closest("[data-k]"); if (l) { sel = l.dataset.k; toggleLine(sel); }
});
box.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "f") { e.preventDefault(); find.focus(); find.select(); return; }
  if (e.key === "End") { e.preventDefault(); follow = true; schedule("logs"); return; }
  if (e.key === "Home") { e.preventDefault(); follow = false; box.scrollTop = 0; return; }
  if (e.key === "Enter" && sel) { e.preventDefault(); toggleLine(sel); return; }
  const d = { ArrowDown: 1, ArrowUp: -1 }[e.key]; if (!d || !entries.length) return; e.preventDefault();
  let i = entries.findIndex((x) => keyOf(x) === sel); i = i < 0 ? entries.length - 1 : Math.max(0, Math.min(entries.length - 1, i + d)); sel = keyOf(entries[i]);
  const k = lines.findIndex((x) => x.j < 0 && keyOf(x.e) === sel); follow = false;
  if (k * ROW < box.scrollTop) box.scrollTop = k * ROW; else if ((k + 1) * ROW > box.scrollTop + box.clientHeight) box.scrollTop = (k + 1) * ROW - box.clientHeight;
  schedule("logs");
});
const refilter = () => { F = parse(filter.value); stale = true; follow = true; hitAt = -1; schedule("logs"); };
let t1; filter.addEventListener("input", () => { clearTimeout(t1); t1 = setTimeout(refilter, 90); });
for (const id of ["logAgent", "logLevel", "logBus"]) $(id).addEventListener("change", refilter);
find.addEventListener("input", () => { hitAt = -1; search(true); schedule("logs"); });
find.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); step(e.shiftKey ? -1 : 1); } if (e.key === "Escape") { e.stopPropagation(); find.value = ""; search(false); schedule("logs"); box.focus(); } });
$("logPrev").addEventListener("click", () => step(-1)); $("logNext").addEventListener("click", () => step(1));
$("logBack").addEventListener("click", () => { follow = true; schedule("logs"); box.focus(); });
$("logPause").addEventListener("click", () => { paused = !paused; if (!paused) { held = 0; stale = true; } schedule("logs"); });
$("logClear").addEventListener("click", () => { clearedAt = { row: app.st.timeline.at(-1)?.id ?? 0, bus: app.st.bus.at(-1)?.id ?? 0 }; openSet.clear(); stale = true; paused = false; held = 0; $("logAll").hidden = false; schedule("logs"); });
$("logAll").addEventListener("click", () => { clearedAt = null; $("logAll").hidden = true; stale = true; schedule("logs"); });
const allText = () => lines.map((l) => (l.j < 0 ? textOf(l.e) : `${" ".repeat(hasWall ? 21 : 7)}${l.text}`)).join("\n");
$("logCopy").addEventListener("click", (e) => { const b = e.currentTarget, s = holding() ? String(getSelection()) : allText(); navigator.clipboard?.writeText(s).then(() => { b.textContent = "Copied"; setTimeout(() => (b.textContent = "Copy"), 1200); }, () => app.emit("toast-error", "The browser did not allow copying.")); });
$("logSave").addEventListener("click", () => { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([allText() + "\n"], { type: "text/plain" })); a.download = "fleetmind-logs.txt"; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); });
app.on("show-log-run", (run) => { openPanel("logs"); $("logAgent").value = ""; $("logLevel").value = ""; clearedAt = null; $("logAll").hidden = true; paused = false; filter.value = `run ${run}`; refilter(); requestAnimationFrame(() => box.focus()); });
$("logAgent").innerHTML = `<option value="">All agents</option>` + AGENTS.map((a) => `<option>${a}</option>`).join("");
$("logLevel").innerHTML = `<option value="">All levels</option>` + LEVELS.map((a) => `<option>${a}</option>`).join("");
export const logsState = () => ({ entries: entries.length, lines: lines.length, dom: rowsEl.children.length, follow, paused, hits: hits.length });
