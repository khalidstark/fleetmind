// Shift handover page: asks /api/handover every two seconds and draws the warehouse as lists.
// Everything on it comes from the server's state or was typed by a person; all of it is escaped.
// Self-contained on purpose: it shares no module with the control room.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const join = (xs) => xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`;
const flat = (s) => s.replace(/\s+/g, " ").trim();
const POLL_MS = 2000, LOST_MS = 5500;
const copyId = new URLSearchParams(location.search).get("copy");

const st = {
  view: null, notes: {}, site: null, session: null,
  local: {},              // typed here and not on the server yet: about -> {text, base, state, theirs}
  open: new Set(),        // pinned notes being written now
  okAt: 0, seq: 0, lost: false, frozen: null,
};

// ------------------------------------------------------------------ dates and small texts
const day = (iso) => new Date(iso).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" }).replace(",", "");
const shortDay = (iso) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
const clock = (t, sec) => new Date(t).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", ...(sec ? { second: "2-digit" } : {}) });
const textOf = (about) => st.local[about]?.text ?? st.notes[about]?.text ?? "";

// ------------------------------------------------------------------ drawing in place
// Redraws change only what differs, so a field keeps its focus, its cursor and what is being typed.
function morph(from, to) {
  if (from.nodeType !== 1) { if (from.nodeValue !== to.nodeValue) from.nodeValue = to.nodeValue; return; }
  for (const a of [...from.attributes]) if (!to.hasAttribute(a.name)) from.removeAttribute(a.name);
  for (const a of to.attributes) if (from.getAttribute(a.name) !== a.value) from.setAttribute(a.name, a.value);
  if (from.nodeName !== "TEXTAREA") morphChildren(from, to);
}
const keyOf = (n) => n.nodeType === 1 ? n.dataset.key || "" : "";
function morphChildren(from, to) {
  let at = from.firstChild;
  for (let want = to.firstChild, next; want; want = next) {
    next = want.nextSibling;
    const key = keyOf(want);
    if (key && at && keyOf(at) !== key) {
      let same = at.nextSibling; while (same && keyOf(same) !== key) same = same.nextSibling;
      if (same) { from.insertBefore(same, at); at = same; }
    }
    if (at && at.nodeName === want.nodeName && keyOf(at) === key) { morph(at, want); at = at.nextSibling; }
    else from.insertBefore(want, at);
  }
  while (at) { const n = at.nextSibling; at.remove(); at = n; }
}
const drawn = new WeakMap();
function draw(el, html) {
  if (drawn.get(el) === html) return;
  drawn.set(el, html);
  const t = document.createElement("template"); t.innerHTML = html;
  const focused = el.contains(document.activeElement) ? document.activeElement : null;
  morphChildren(el, t.content);
  if (focused?.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
}

// ------------------------------------------------------------------ the lists
const td = (cls, html, label) => `<td class="${cls}"${label ? ` data-l="${label}"` : ""}>${html}</td>`;
const mark = (level, text) => level ? `<span class="mark ${level}">${esc(text)}</span>` : esc(text);

/** The last cell of a line (Add note) and the note itself under it. */
function pin(about, cols, live) {
  const text = textOf(about), open = live && st.open.has(about);
  const cell = live ? `<td class="add screen">${text || open ? "" : `<button class="link" data-add="${esc(about)}">Add note</button>`}</td>` : "";
  const n = cols + (live ? 1 : 0);
  const state = st.local[about]?.error;
  const row = !text && !open ? "" : `<tr class="pin"><td colspan="${n}">${open
    ? `<textarea class="screen" data-pin="${esc(about)}" data-key="ta" rows="1" maxlength="${st.view.limits.pin}" aria-label="Note on this line"></textarea><p class="said paper"><b>Note:</b> ${esc(text)}</p>`
    : `<p class="said"><b>Note:</b> ${esc(text)}${live ? ` <button class="link screen" data-add="${esc(about)}">Edit note</button>` : ""}</p>`}${
    state ? `<p class="error screen">${esc(state)}</p>` : ""}</td></tr>`;
  return { cell, row };
}
const head = (cols, live) => `<thead><tr>${cols.map(([c, t]) => `<th scope="col" class="${c}">${t}</th>`).join("")}${live ? '<td class="add screen"></td>' : ""}</tr></thead>`;
const body = (key, problem, rows) => `<tbody data-key="${esc(key)}"${problem ? ' class="problem"' : ""}>${rows}</tbody>`;
/** Alerts about a truck, an aisle or a forklift that has its own line: said once, on that line. */
let onLine = new Map();
function alertRow(key, cols, own) {
  const xs = onLine.get(key); if (!xs) return "";
  const text = xs.map((a) => (COVERED.has(a.rule) ? "" : `<b>${esc(a.title)}.</b> ${esc(a.detail)} `)
    + `Alert${a.since === own ? "" : ` at ${esc(a.since)},`} ${a.seen ? "looked at" : "not looked at yet"}.`
    + (a.suggestion ? ` FleetMind suggests: ${esc(a.suggestion.label.slice(0, 1).toLowerCase() + a.suggestion.label.slice(1))}.` : "")).join(" ");
  return `<tr class="sub alert"><td colspan="${cols}">${text}</td></tr>`;
}
const section = (key, title, inner) => `<section class="list ${key}" data-key="${key}"><h2>${title}</h2>${inner}</section>`;

function workLine(t) {
  if (!t.work.length) return "";
  const waiting = t.work.filter((w) => w.waiting).map((w) => `${w.waiting} from shelf ${esc(w.shelf)}`);
  const carried = t.work.reduce((n, w) => n + w.carried, 0);
  const stuck = t.work.filter((w) => w.unreachable).map((w) => esc(w.shelf));
  return (waiting.length ? `Still to fetch: ${join(waiting)}. ` : "") + (carried ? `${carried} on a forklift now. ` : "")
    + (stuck.length ? `<b>Shelf ${join(stuck)} can't be reached.</b>` : "");
}
function trucks(f, live) {
  const cols = [["name", "Truck"], ["big", "Spare time"], ["", "Ready"], ["", "Leaves"], ["", "Loaded"], ["team", "Forklifts on it"]];
  const quiet = f.trucks.filter((t) => t.state === "none" && !textOf(`truck:${t.id}`) && !st.open.has(`truck:${t.id}`));
  const rows = f.trucks.filter((t) => !quiet.includes(t)).map((t) => {
    const level = t.state === "late" ? "bad" : t.state === "at_risk" || t.state === "hold" ? "warn" : t.state === "tight" ? "tight" : "";
    const p = pin(`truck:${t.id}`, cols.length, live), work = workLine(t);
    const done = t.done_late_min ? `, ${t.done_late_min} min after it should have left` : "";
    return body(`truck:${t.id}`, t.problem, `<tr>${td("name", esc(t.id))}${td("big", mark(level, t.text + done))}${
      td("", t.ready ? esc(t.ready) : "", t.ready ? "Ready" : "")}${td("", esc(t.departs), "Leaves")}${
      td("", t.needed ? `${t.loaded} of ${t.needed}` : "", t.needed ? "Loaded" : "")}${
      td("team", t.team.length ? esc(join(t.team)) : t.left ? "None" : "", t.left ? "Forklifts on it" : "")}${p.cell}</tr>${
      work ? `<tr class="sub"><td colspan="${cols.length + (live ? 1 : 0)}">${work}</td></tr>` : ""}${
      alertRow(`truck:${t.id}`, cols.length + (live ? 1 : 0))}${p.row}`);
  }).join("");
  const none = quiet.length ? `<p class="plain">Nothing ordered for ${esc(join(quiet.map((t) => t.id).sort((a, b) => a.localeCompare(b, "en", { numeric: true }))))}.</p>` : "";
  return section("trucks", "Trucks and work still open", (rows ? `<table>${head(cols, live)}${rows}</table>` : "") + none);
}
function places(f, live) {
  const cols = [["name", "Place"], ["big", "State"], ["", "Since"], ["wide", "Reported by"]];
  const rows = f.places.map((p) => ({ ...p, about: p.aisle ? `aisle:${p.aisle}` : null }));
  const seen = new Set(rows.map((p) => p.about)), first = new Set();
  for (const a of f.aisles) if (!seen.has(`aisle:${a}`) && (textOf(`aisle:${a}`) || st.open.has(`aisle:${a}`)))
    rows.push({ key: `aisle:${a}`, about: `aisle:${a}`, where: a, kind: "open" });
  const html = rows.map((p) => {
    const own = p.about && !first.has(p.about); if (own) first.add(p.about);
    const n = own ? pin(p.about, cols.length, live) : { cell: live ? '<td class="add screen"></td>' : "", row: "" };
    return body(p.key + p.kind, p.kind !== "open", `<tr>${td("name", esc(p.where))}${
      td("big", p.kind === "open" ? "Open" : mark("warn", p.kind === "closed" ? "Closed" : "Blocked"))}${
      td("", p.kind === "open" ? "" : p.since ? esc(p.since) : "Not known", p.kind === "open" ? "" : "Since")}${
      td("wide", p.kind === "open" ? "" : p.by ? esc(p.by) : "Not known", p.kind === "open" ? "" : "Reported by")}${n.cell}</tr>${
      own || !p.about ? alertRow(p.about || p.key, cols.length + (live ? 1 : 0), p.since) : ""}${n.row}`);
  }).join("");
  return section("places", "Closed and blocked aisles", (html ? `<table>${head(cols, live)}${html}</table>` : "")
    + (f.places.length ? "" : '<p class="plain">Every aisle is open.</p>'));
}
// alerts about something that already has its own line above need no second explanation
const COVERED = new Set(["deadline", "breakdown", "offline", "battery", "aisle_blocked", "stalled"]);
function alerts(f) {
  const told = new Set([...onLine.values()].flat());
  const main = f.alerts.filter((a) => a.severity !== "info" && !told.has(a)), info = f.alerts.filter((a) => a.severity === "info" && !told.has(a));
  const cols = [["name", "Alert"], ["", "Since"], ["wide", "FleetMind suggests"], ["", "Looked at"]];
  // said on its own line already and nothing to answer: one sentence is enough
  const short = main.filter((a) => COVERED.has(a.rule) && !a.suggestion), full = main.filter((a) => !short.includes(a));
  const rows = full.map((a) => body(a.id, !a.seen, `<tr>${
    td("name", esc(a.title) + (COVERED.has(a.rule) ? "" : `<span class="more">${esc(a.detail)}</span>`))}${td("", esc(a.since), "Since")}${
    td("wide", a.suggestion ? esc(a.suggestion.label) : "", a.suggestion ? "Suggested" : "")}${td("", a.seen ? "Looked at" : "Not looked at yet")}</tr>`)).join("")
    + f.suggestions.map((s) => body(s.id, true, `<tr>${td("name", esc(s.text))}${td("", esc(s.since), "Since")}${
      td("wide", esc(s.label), "Suggested")}${td("", "Not answered yet")}</tr>`)).join("");
  const say = (label, xs) => xs.length ? `<p class="plain">${label}: ${esc(join(xs.map((a) => a.title)))}.</p>` : "";
  const rest = say("Nobody has looked at", short.filter((a) => !a.seen)) + say("Looked at and still open", short.filter((a) => a.seen))
    + say("For information", info);
  if (told.size && !rows && !rest) return "";       // every open alert is on its own line above
  return section("alerts", told.size ? "Other open alerts and suggestions" : "Alerts still open and suggestions not answered",
    (rows ? `<table>${head(cols)}${rows}</table>` : "") + (rows || rest ? rest : '<p class="plain">None.</p>'));
}
function robots(f, live) {
  const cols = [["name", "Forklift"], ["big", "State"], ["", "Battery"], ["where", "Where"], ["wide", "Doing"]];
  const rows = f.robots.map((r) => {
    const level = ["broken", "offline"].includes(r.state) ? "bad" : r.problem ? "warn" : "";
    const p = pin(`robot:${r.id}`, cols.length, live);
    const battery = r.last_report ? `${r.battery}% at ${esc(r.last_report)}` : r.low ? `<b>${r.battery}%</b>` : `${r.battery}%`;
    return body(`robot:${r.id}`, r.problem, `<tr>${td("name", esc(r.name))}${
      td("big", mark(level, r.word) + (r.since ? ` <span class="since">since ${esc(r.since)}</span>` : ""))}${
      td("", battery, "Battery")}${td("where", esc(r.where), "Where")}${td("wide", esc(r.job || r.detail || ""))}${p.cell}</tr>${
      alertRow(`robot:${r.id}`, cols.length + (live ? 1 : 0), r.since)}${p.row}`);
  }).join("");
  return section("robots", "Forklifts", `<table>${head(cols, live)}${rows}</table>`);
}
function settings(f) {
  return section("settings", "Settings that differ from normal", f.settings.length
    ? `<ul>${f.settings.map((x) => `<li>${esc(x.text)}</li>`).join("")}</ul>` : '<p class="plain">None.</p>');
}
function shift(f) {
  const s = f.shift, by = Object.fromEntries(s.figures.map((x) => [x.key, x])), fig = (v, l) => `<div><b>${v}</b> ${l}</div>`;
  const figures = [fig(by.loaded.value, by.loaded.value === 1 ? "pallet loaded" : "pallets loaded"),
    by.trucks.of ? fig(`${by.trucks.value} of ${by.trucks.of}`, by.trucks.of === 1 ? "truck fully loaded" : "trucks fully loaded") : "",
    fig(by.problems.value, by.problems.value ? `warning${by.problems.value === 1 ? "" : "s"}, ${by.problems.cleared} cleared` : "warnings"),
    by.busy ? fig(`${by.busy.value}%`, "of forklift time in use") : ""].join("");
  const more = s.decisions_total - s.decisions.length;
  const rows = s.decisions.map((d) => `<li><span class="t">${esc(d.time)}</span><span>${esc(d.text)}${
    d.by ? `, by ${d.by === "FleetMind" ? "FleetMind" : "a supervisor"}` : ""}</span></li>`).join("");
  return section("shift", `This shift, since ${s.whole ? "" : "the last handover at "}${esc(s.since)}`, `<div class="figures">${figures}</div>`
    + (rows ? `<ol class="log">${rows}</ol>` : "")
    + (more > 0 ? `<p class="plain">The latest ${s.decisions.length} of ${s.decisions_total}. The others are in the control room's log.</p>` : ""));
}
function lists(f, live) {
  // which lines will be drawn, so an alert about one of them can sit on it
  const drawn = new Set([
    ...f.trucks.filter((t) => t.state !== "none" || textOf(`truck:${t.id}`) || st.open.has(`truck:${t.id}`)).map((t) => `truck:${t.id}`),
    ...f.places.map((p) => p.aisle ? `aisle:${p.aisle}` : p.key), ...f.robots.map((r) => `robot:${r.id}`)]);
  onLine = new Map();
  for (const a of f.alerts) {
    const key = `${a.entity.kind}:${a.entity.id}`;
    if (a.severity !== "info" && drawn.has(key)) onLine.set(key, [...(onLine.get(key) ?? []), a]);
  }
  return trucks(f, live) + places(f, live) + alerts(f) + robots(f, live) + settings(f) + shift(f);
}

// ------------------------------------------------------------------ the page
/** Which handover a loose second sheet belongs to: printed at the foot of every page. */
let foot = "";
function footer(f, id) {
  const text = `${f.site.name}, ${shortDay(f.at)}, ${f.time}${id ? `, copy ${id}` : ""}`.replace(/[^\p{L}\p{N} ,:()-]/gu, "");
  const rule = `@page { @bottom-left { content: "${text}"; font: 8pt Helvetica, Arial, sans-serif; color: #000; } }`;
  if (rule !== foot) $("foot").textContent = foot = rule;
}
function drawHead(f) {
  $("site").textContent = f.site.name;
  $("time").textContent = f.time;
  $("dateline").textContent = `Shift handover, ${day(f.at)}`;
  // a simulated or offset warehouse clock differs from this computer's: then say both
  $("timeNote").textContent = f.time === clock(f.at) ? "" : `warehouse time, ${clock(f.at)} on the computer's clock`;
  const s = f.summary;
  $("summary").className = `summary ${s.level}`;
  draw($("summary"), `<p class="lead">${esc(s.lines[0])}</p>${s.lines.length > 1 ? `<p class="rest">${esc(s.lines.slice(1).join(" "))}</p>` : ""}`);
}
function drawNotes() {
  const v = st.view, ta = $("general"), text = textOf("general");
  $("notes").hidden = false;
  ta.maxLength = v.limits.note;
  if (flat(ta.value) !== flat(text) || (document.activeElement !== ta && ta.value !== text)) ta.value = text;
  fit(ta);
  $("generalText").textContent = text;
  $("notes").classList.toggle("empty", !text);
  const any = Object.values(st.notes).some((n) => n.text) || Object.keys(st.local).length;
  $("lastNotes").hidden = any || !v.copies.length;
  const f = v.facts, opt = (about, name) => `<option value="${esc(about)}">${esc(name)}</option>`;
  const by = (xs) => [...xs].sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
  if (document.activeElement !== $("pinTo")) draw($("pinTo"), `<option value="">choose where</option>
    <optgroup label="Trucks">${by(f.trucks.map((t) => ({ name: t.id }))).map((t) => opt(`truck:${t.name}`, t.name)).join("")}</optgroup>
    <optgroup label="Aisles">${f.aisles.map((a) => opt(`aisle:${a}`, a)).join("")}</optgroup>
    <optgroup label="Forklifts">${by(f.robots).map((r) => opt(`robot:${r.id}`, r.name)).join("")}</optgroup>`);
  const loc = Object.values(st.local);
  $("saved").textContent = loc.some((l) => l.state === "failed") ? "Not saved yet, trying again" : loc.some((l) => l.error) ? "Not saved"
    : loc.length ? "Saving" : any ? "Notes saved" : "";
  $("saved").classList.toggle("error", loc.some((l) => l.state === "failed" || l.error));
  const clash = Object.entries(st.local).find(([, l]) => l.theirs !== undefined), err = st.local.general?.error;
  $("conflict").hidden = !clash && !err;
  draw($("conflict"), clash ? `<p>The note ${clash[0] === "general" ? "" : `on ${esc(nameOf(clash[0]))} `}was changed on another screen. It now says: ${
    clash[1].theirs ? `“${esc(clash[1].theirs)}”` : "nothing, it was emptied."}</p>
    <button data-clash="mine" data-about="${esc(clash[0])}">Keep mine</button> <button data-clash="theirs" data-about="${esc(clash[0])}">Use theirs</button>`
    : err ? `<p class="error">${esc(err)}</p>` : "");
}
const nameOf = (about) => { const [k, ref] = [about.slice(0, about.indexOf(":")), about.slice(about.indexOf(":") + 1)];
  return k === "robot" ? st.view.facts.robots.find((r) => r.id === ref)?.name ?? ref : ref; };

/** The changes that count, then the pallets loaded meanwhile, which are normal and not counted. */
function changeList(cs) {
  const big = cs.filter((c) => c.key !== "loaded"), loaded = cs.find((c) => c.key === "loaded");
  return (big.length ? `<ul class="changes">${big.map((c) => `<li>${esc(c.text)}</li>`).join("")}</ul>` : "")
    + (loaded ? `<p class="also">${big.length ? "Also " : ""}${esc(loaded.text)}</p>` : "");
}
const line = (label, who) => `<div><span>${label}</span><b>${who ? esc(who.by) : ""}</b><span>${who ? `${esc(who.time)}, ${shortDay(who.at)}` : "at"}</span>${who ? "" : "<i></i>"}</div>`;
function drawSign() {
  const v = st.view, p = v.prepared;
  $("signoff").hidden = false;
  $("outForm").hidden = !!p; $("inForm").hidden = !p;
  const big = v.changes.filter((c) => c.key !== "loaded");
  draw($("signState"), p ? `<p>${esc(p.by)} was ready to hand over at ${esc(p.time)}. <button class="link screen" data-act="unprepare">Take that back</button></p>
      <div id="changes" class="changebox${big.length ? " some" : ""}"><p><b>${big.length ? `${plural(big.length, "thing")} changed since then:` : "Nothing important has changed since then."}</b></p>${
      v.changes.length ? changeList(v.changes) : ""}</div>`
    : v.stale ? `<p class="screen">${esc(v.stale.by)} was ready at ${esc(v.stale.time)}, but the warehouse was restarted since, so the lists above are new. The notes are still here. Check them and press ready again.</p>` : "");
  draw($("signPaper"), line("Handed over by", p) + line("Read by", null));
  const ptr = $("pointer");
  ptr.hidden = !p;
  draw(ptr, p ? `${esc(p.by)} was ready to hand over at ${esc(p.time)}. ${big.length ? `<b>${plural(big.length, "thing")} changed since then.</b> ` : ""}<a href="#signoff">Read to the end, then accept</a>` : "");
}
function drawEarlier(copies) {
  const box = $("earlier"); box.hidden = false;
  draw(box, `<h2>Earlier handovers</h2>${copies.length ? `<ul>${copies.map((c) => `<li><a href="?copy=${encodeURIComponent(c.id)}">${esc(shortDay(c.at))}, ${esc(c.time)}</a><span>${esc(c.outgoing)} to ${esc(c.incoming)}</span><span>${esc(c.lead)}</span></li>`).join("")}</ul>`
    : "<p>None yet. A copy is kept here each time someone accepts a handover.</p>"}`);
}
function render() {
  const f = st.view.facts;
  document.title = `Handover ${f.site.name} ${f.time}`;
  footer(f);
  drawHead(f); drawNotes(); draw($("lists"), lists(f, true)); fillPins(); drawSign(); drawEarlier(st.view.copies);
  $("sheet").removeAttribute("aria-busy");
}
function fillPins() {
  document.querySelectorAll("textarea[data-pin]").forEach((ta) => {
    const text = textOf(ta.dataset.pin);
    if (!ta.dataset.ready || (flat(ta.value) !== flat(text) && document.activeElement !== ta)) { ta.dataset.ready = "1"; ta.value = text; }
    fit(ta);
  });
}
const fit = (ta) => { ta.style.height = "auto"; ta.style.height = `${ta.scrollHeight + 2}px`; };

// ------------------------------------------------------------------ is it live?
function drawLive() {
  const el = $("live"), box = $("status");
  if (st.frozen) return;
  const lost = st.okAt ? Date.now() - st.okAt > LOST_MS : st.lost;
  if (lost !== st.wasLost) { st.wasLost = lost; document.body.classList.toggle("lost", lost); }
  el.hidden = lost;
  el.textContent = st.okAt ? `Updated ${clock(st.okAt, true)}` : "Loading";
  box.hidden = !lost; box.className = "status bad";
  const text = st.okAt ? `Not live. The connection was lost at ${clock(st.okAt)}, so this shows the warehouse as it was at ${st.view.facts.time}. Trying again.`
    : "Can't reach the warehouse computer. Trying again.";
  if (lost && box.textContent !== text) box.textContent = text;
}
async function call(path, opt = {}) {
  const res = await fetch(path, { cache: "no-store", signal: AbortSignal.timeout(6000), ...opt });
  if (res.status >= 500) throw new Error(`server ${res.status}`);
  return res.json();
}
const post = (msg, opt) => call("/api/handover", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ site: st.site, ...msg }), ...opt });

function apply(view) {
  st.okAt = Date.now();
  if (view.session !== st.session || view.facts.site.id !== st.site) {
    st.session = view.session; st.notes = {};
    if (view.facts.site.id !== st.site) { st.site = view.facts.site.id; st.local = readUnsaved(); st.open.clear(); }
  }
  // a reply that left the server before the last save must not bring the old text back
  for (const [k, n] of Object.entries(view.notes)) if (!st.notes[k] || n.rev >= st.notes[k].rev) st.notes[k] = n;
  st.view = view;
  render(); drawLive();
}
async function poll() {
  const seq = st.seq;
  try {
    const view = await call("/api/handover");
    if (seq === st.seq) apply(view);
    for (const k in st.local) if (st.local[k].state === "failed") save(k);
  } catch (e) { if (!(e instanceof TypeError) && e.name !== "TimeoutError") console.warn(e); if (!st.okAt) st.lost = true; }
  drawLive();
}
async function loop() { for (;;) { await poll(); await new Promise((r) => { st.wake = r; setTimeout(r, POLL_MS); }); } }

// ------------------------------------------------------------------ notes: saved while typing
const unsavedKey = () => `fleetmind.handover.unsaved.${st.site}`;
function readUnsaved() {
  try { const o = JSON.parse(localStorage.getItem(unsavedKey()) || "{}"), out = {};
    for (const k in o) if (typeof o[k]?.text === "string") out[k] = { text: o[k].text, base: o[k].base, state: "failed" };
    return out; } catch { return {}; }
}
function keepUnsaved() {
  try { const o = Object.fromEntries(Object.entries(st.local).map(([k, l]) => [k, { text: l.text, base: l.base }]));
    if (Object.keys(o).length) localStorage.setItem(unsavedKey(), JSON.stringify(o)); else localStorage.removeItem(unsavedKey()); } catch { /* private window: the server copy is what counts */ }
}
function typed(about, text) {
  const l = st.local[about] ??= { base: st.notes[about]?.rev ?? 0 };
  l.text = text; l.state = "typing"; delete l.error;
  keepUnsaved(); clearTimeout(l.timer);
  l.timer = setTimeout(() => save(about), 450);
  drawNotes();
}
async function save(about, keepalive = false) {
  const l = st.local[about];
  if (!l || l.busy || l.theirs !== undefined) return;
  clearTimeout(l.timer); l.busy = true; l.state = "saving";
  const sent = l.text;
  try {
    const r = await post({ type: "note", about, text: sent, base: l.base }, { keepalive });
    if (r.ok) {
      st.notes[about] = r.note; l.base = r.note.rev;
      if (l.text === sent) delete st.local[about];
    } else if (r.code === "conflict") { l.theirs = r.note.text; l.theirRev = r.note.rev; st.notes[about] = r.note; }
    else if (r.code === "disk") { l.state = "failed"; }
    else { l.state = "refused"; l.error = r.error; }
  } catch { l.state = "failed"; }
  l.busy = false; keepUnsaved();
  if (st.local[about]?.state === "saving") l.timer = setTimeout(() => save(about), 200);     // typed on meanwhile
  if (st.view) render();
}
async function saveAll() { await Promise.all(Object.keys(st.local).map((k) => save(k))); }

document.addEventListener("input", (e) => {
  const t = e.target;
  if (t.id === "general") { fit(t); typed("general", t.value); }
  else if (t.dataset?.pin) { fit(t); typed(t.dataset.pin, t.value); }
});
document.addEventListener("focusout", (e) => {
  const about = e.target.dataset?.pin; if (!about) return;
  save(about);
  setTimeout(() => { if (document.activeElement !== e.target) { st.open.delete(about); render(); } }, 120);
});
document.addEventListener("keydown", (e) => { if (e.target.dataset?.pin && (e.key === "Enter" || e.key === "Escape")) { e.preventDefault(); e.target.blur(); } });
function openPin(about) {
  st.open.add(about); render();
  const ta = document.querySelector(`textarea[data-pin="${CSS.escape(about)}"]`);
  ta?.focus(); ta?.setSelectionRange(ta.value.length, ta.value.length);
  ta?.scrollIntoView({ block: "center" });
}
$("pinTo").addEventListener("change", (e) => { const about = e.target.value; e.target.value = ""; e.target.blur(); if (about) openPin(about); });

// ------------------------------------------------------------------ signing off
async function act(msg) {
  $("signError").hidden = true;
  st.seq++;
  try {
    const r = await post(msg);
    if (r.facts) apply({ ...r, ok: true });
    if (!r.ok) { $("signError").textContent = r.error; $("signError").hidden = false; if (r.code === "changed") $("changes")?.scrollIntoView({ block: "center" }); }
    return r;
  } catch {
    $("signError").textContent = "That did not reach the warehouse computer, so nothing was changed. Try again when the page is live."; $("signError").hidden = false;
    return { ok: false };
  }
}
const busy = (form, on) => { form.querySelector("button").disabled = on; };
$("outForm").addEventListener("submit", async (e) => {
  e.preventDefault(); busy(e.target, true);
  await saveAll();
  if (Object.keys(st.local).length) { $("signError").textContent = "The notes are not saved yet. Sort that out first."; $("signError").hidden = false; }
  else await act({ type: "prepare", name: $("outName").value });
  busy(e.target, false);
});
$("inForm").addEventListener("submit", async (e) => {
  e.preventDefault(); busy(e.target, true);
  await saveAll();
  const r = await act({ type: "accept", name: $("inName").value, read: true, changes_key: st.view.changes_key });
  if (r.ok) location.href = `?copy=${encodeURIComponent(r.copy.id)}`;
  busy(e.target, false);
});
document.addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  if (b.dataset.add) openPin(b.dataset.add);
  else if (b.dataset.act) act({ type: b.dataset.act });
  else if (b.id === "lastNotes") act({ type: "last_notes" });
  else if (b.dataset.clash) {
    const about = b.dataset.about, l = st.local[about];
    if (b.dataset.clash === "theirs") delete st.local[about]; else { l.base = l.theirRev; delete l.theirs; save(about); }
    keepUnsaved(); render();
    if (b.dataset.clash === "theirs") document.querySelectorAll("textarea[data-pin]").forEach((t) => { if (t.dataset.pin === about) t.value = textOf(about); });
  }
});

// ------------------------------------------------------------------ paper and file
let css = "";
fetch("/handover.css").then((r) => r.ok ? r.text() : "").then((t) => { css = t; }).catch(() => {});
$("printBtn").addEventListener("click", async () => { await saveAll(); window.print(); });
$("downloadBtn").addEventListener("click", async () => {
  await saveAll();
  const sheet = $("sheet").cloneNode(true);
  sheet.querySelectorAll(".screen, textarea, button, form, [hidden]").forEach((n) => n.remove());
  sheet.querySelectorAll("[id]").forEach((n) => { if (n.id !== "hand") n.removeAttribute("id"); });
  const f = (st.frozen ?? st.view).facts, lost = document.body.classList.contains("lost");
  const note = st.frozen ? "" : `<p class="status${lost ? " bad" : ""}">${esc(lost ? $("status").textContent.replace(" Trying again.", "") : `Saved at ${clock(Date.now())}. This file does not update.`)}</p>`;
  const html = `<!doctype html>\n<html lang="en" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${esc(document.title)}</title><style>${css}\n${foot}</style></head>
<body class="file">${note}${sheet.outerHTML}</body></html>`;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  a.download = st.frozen ? `handover-${st.frozen.id}.html` : `handover-${f.site.id}-${f.at.slice(0, 10)}-${f.time.replace(":", "")}.html`;
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});

// ------------------------------------------------------------------ an accepted handover, opened again
async function showCopy(id) {
  document.body.classList.add("copy");
  $("live").hidden = true;
  const box = $("status"); box.hidden = false;
  let rec;
  try { rec = await call(`/api/handover/${encodeURIComponent(id)}`); } catch { rec = { ok: false, error: "Can't reach the warehouse computer. Load the page again in a moment." }; }
  if (!rec.facts) { box.className = "status bad"; box.innerHTML = `${esc(rec.error)} <a href="/handover">Open the current handover</a>`; $("sheet").hidden = true; return; }
  st.frozen = rec; st.notes = rec.notes;
  box.className = `status screen${rec.intact ? "" : " bad"}`;
  box.innerHTML = `${rec.intact ? `Accepted on ${esc(day(rec.accepted.at))}. This copy does not change.` : "This copy's file was edited after it was accepted, so don't rely on it."} <a href="/handover">Open the current handover</a>`;
  document.title = `Handover ${rec.id}`;
  footer(rec.facts, rec.id);
  drawHead(rec.facts);
  const text = textOf("general");
  $("notes").hidden = !text; $("generalText").textContent = text;
  ["general", "noteFoot"].forEach((x) => $(x).remove());
  if (text) $("notesTitle").textContent = `Notes from ${rec.prepared.by}`;
  draw($("lists"), lists(rec.facts, false));
  $("signoff").hidden = false; $("signoff").querySelector("h2").textContent = "Handed over";
  $("signPaper").classList.remove("paper");
  draw($("signPaper"), line("Handed over by", rec.prepared) + line("Read by", rec.accepted));
  const big = rec.changes.filter((c) => c.key !== "loaded");
  draw($("signState"), rec.changes.length ? `<p>Changed between the two, and seen by ${esc(rec.accepted.by)} before accepting:</p>${changeList(rec.changes)}` : "");
  $("signState").hidden = !big.length;
  $("signFine").textContent = `Copy ${rec.id}. Names are typed, not checked. This is a record, not a signature.`;
  $("hand").remove();
  $("sheet").removeAttribute("aria-busy");
  call("/api/handover").then((v) => drawEarlier(v.copies)).catch(() => {});
}

window.addEventListener("pagehide", () => { for (const k in st.local) save(k, true); });
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") st.wake?.(); });
window.addEventListener("online", () => st.wake?.());
window.addEventListener("storage", (e) => { if (e.key === "fleetmind.theme" && (e.newValue === "dark" || e.newValue === "light")) document.documentElement.dataset.theme = e.newValue; });
if (copyId) showCopy(copyId);
else { setInterval(drawLive, 1000); loop(); }
