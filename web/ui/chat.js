// Chat: the conversation, the "working on it" stage, reply actions, clarification buttons,
// context-aware chips, the suggestion tray and the "while you were away" digest.
import { app, schedule, renderer } from "./core.js";
import { $, esc, setHtml, setText, store } from "./util.js";
import { setCount, shown } from "./workspace.js";
import { suggestionHtml, openSuggestions } from "./suggest.js";
import { truckInfo } from "./fleet.js";
import { frontAlert, inSight } from "./briefing.js";

const MAX_MSGS = 250, REPLY_TIMEOUT = 25000;
const log = $("chatLog"), input = $("chatInput");
let reqSeq = 0, unread = 0;
const pending = new Map();   // req -> { text, at }
let failed = null;           // { text, error }

// ------------------------------------------------------------------ sending
export function say(text, { fromInput = false } = {}) {
  text = String(text || "").trim(); if (!text) return false;
  const req = `r${Date.now().toString(36)}${++reqSeq}`;
  if (!app.send({ type: "command", text, req })) {
    note(`Not sent: the warehouse is offline. Your message is kept${fromInput ? " in the box" : ""} and you can send it when the connection is back.`, true);
    if (!fromInput) { input.value = text; }
    return false;
  }
  pending.set(req, { text, at: Date.now() }); failed = null;
  const hist = app.st.lastCommand; if (hist[hist.length - 1] !== text) hist.push(text); if (hist.length > 50) hist.shift();
  store.set("fleetmind.history", JSON.stringify(hist.slice(-20)));
  recall = -1; note("");
  schedule("stage");
  return true;
}
function note(text, bad = false) { const n = $("sendNote"); setText(n, text); n.classList.toggle("bad", bad); }

$("chatForm").addEventListener("submit", (e) => {
  e.preventDefault();
  if (say(input.value, { fromInput: true })) input.value = "";
});
// Up and Down walk through earlier commands, like a terminal.
let recall = -1;
try { app.st.lastCommand.push(...JSON.parse(store.get("fleetmind.history", "[]"))); } catch {}
input.addEventListener("keydown", (e) => {
  const hist = app.st.lastCommand;
  if (e.key === "ArrowUp" && hist.length && (input.value === "" || recall >= 0)) {
    e.preventDefault(); recall = recall < 0 ? hist.length - 1 : Math.max(0, recall - 1); input.value = hist[recall];
  } else if (e.key === "ArrowDown" && recall >= 0) {
    e.preventDefault(); recall++; if (recall >= hist.length) { recall = -1; input.value = ""; } else input.value = hist[recall];
  } else if (e.key === "Enter" && !app.st.connected) {
    // the Send button is disabled offline, so the form never submits: say so, and keep the text
    e.preventDefault(); say(input.value, { fromInput: true });
  } else if (e.key === "Escape") { input.blur(); }
  else if (e.key.length === 1) recall = -1;
});
app.on("connection", (up) => { if (up && $("sendNote").classList.contains("bad")) note(""); });

// ------------------------------------------------------------------ messages
const CARD = { summary: "Shift summary", digest: "While you were away", nudge: "Idle forklifts" };
// A reply may point at a page of this same site. Anything else, such as "//elsewhere" or a full address, is not drawn.
const ownPath = (h) => typeof h === "string" && /^\/(?![/\\])[^\\\s\x00-\x1f]*$/.test(h);
// "Truck 2 will be fully loaded by 13:33": a time that was true when it was said. The page keeps such a sentence at the
// forecast of this moment, so no two places name different times; the words as they were said are in Logs and on hover.
const READY = /(Truck \d+)( will be fully loaded by \d\d:\d\d(?: \(\d+\/\d+ now, departs \d\d:\d\d\))?(?:, about \d+ min after its departure time)?)|(Truck \d+)(: \d+ of \d+ pallets loaded, leaves at \d\d:\d\d)|(At the current pace it is ready about \d\d:\d\d(?:, about \d+ min late|, with \d+ min to spare)?)|(Truck \d+)( will be about \d+ min late)/g;
function readyText(id, form) {
  const t = app.st.snap?.fleet.trucks.find((x) => x.id === id); if (!t) return null;
  const { done, eta, margin } = truckInfo(t), late = margin !== null && margin < -0.5 ? Math.round(-margin) : 0;
  if (form === "count") return `${id}: ${t.loaded} of ${t.needed} pallets loaded, leaves at ${t.departs}`;
  if (form === "late" && !done && t.needed) return late ? `${id} will be about ${late} min late` : `${id} has time to spare now`;
  if (done) return form === "pace" ? "It is loaded" : `${id} is fully loaded`;
  if (!t.needed) return form === "pace" ? "Nothing is ordered for it now" : `${id} has no pallets ordered now`;
  if (!eta) return form === "pace" ? "It waits for a free forklift" : `${id} waits for a free forklift`;
  return `${form === "pace" ? "At the current pace it is ready about" : `${id} will be fully loaded by`} ${eta}${late ? `, about ${late} min ${form === "pace" ? "late" : "after its departure time"}` : ""}`;
}
function liveWords(html, time) {
  let id = null;
  return html.replace(READY, (all, a, _1, b, _2, pace, c) => {
    id = a || b || c || id; if (!id) return all; const form = pace ? "pace" : b ? "count" : c ? "late" : "by";
    return `<span data-ready="${id}" data-form="${form}" title="Said at ${esc(time)}: ${all}">${readyText(id, form) || all}</span>`;
  }).replace(/\s?<span data-ready="[^"]*" data-form="by"[^>]*>[^<]*<\/span>\.?/g, '<span class="told-ready">$&</span>');
}
renderer("ready", () => {
  log.classList.toggle("trucks-seen", inSight("trucks"));      // Trucks says it: only the newest answer repeats it
  for (const e of log.querySelectorAll("[data-ready]")) { const s = readyText(e.dataset.ready, e.dataset.form); if (s) setText(e, s); } });
// A problem is one line here: the alert, How it decided and Logs tell the rest, and a press on the line shows all that was said.
const ROUTINE = ["why", "undo", "prioritise"];
function headline(m) {
  const meta = m.meta || {}; if (m.role === "supervisor" || m.kind !== "alert" || meta.choices || meta.link || (meta.actions || []).some((a) => a.kind !== "suggestion" && !ROUTINE.includes(a.kind))) return null;
  const text = String(m.text || "");
  if (meta.alerts?.length > 1) {      // several at once: name every one, or keep the whole message
    const all = meta.alerts.map((id) => app.st.snap?.fleet.alerts?.find((a) => a.id === id)?.title); return all.every(Boolean) ? all.join(", ") : null;
  }
  const first = text.split("\n")[0].replace(/ \([^)]*\)/g, "").replace(/^Heads up: /, "").match(/^.*?[.?!](?= |$)/)?.[0]; if (!first) return null;
  const line = first.replace(/ at (this pace|square)(?=[.])/, "").replace(/(\d% battery): .*$/, "$1.");
  return line.length < text.length - 12 ? line.replace(/[.]$/, "") : null;
}
function msgNode(m) {
  const div = document.createElement("div");
  const kind = m.kind || "reply", meta = m.meta || {};
  const card = CARD[kind];
  div.className = `msg ${m.role} ${kind}${card ? " card" : ""}${meta.error ? " error" : ""}`;
  div.dataset.text = (m.text || "").toLowerCase();
  if (meta.run != null) div.dataset.run = meta.run;
  // who said it is the side the bubble sits on (and is read out); the time goes under the message in plain type
  const who = m.role === "supervisor" ? "You" : "FleetMind";
  const foot = card ? "" : `<div class="msg-meta"><span class="sr">${who}, </span><time>${esc(m.time)}</time>${meta.error ? `<span class="msg-flag">Not done</span>` : ""}${m.role !== "supervisor" && meta.run != null ? `<button class="trace-link" data-run="${esc(meta.run)}">How it decided</button>` : ""}</div>`;
  let html = card
    ? `<div class="card-head"><b>${esc(card)}</b><time>${esc(m.time)}</time></div>${esc(m.text)}`
    : m.role === "supervisor" ? esc(m.text) : liveWords(esc(m.text), m.time);
  if (Array.isArray(meta.items) && meta.items.length) {
    // the newest five, with their times; the rest are in the chat above and in How it decided
    const shown = meta.items.slice(-5), more = meta.items.length - shown.length;
    html += `<ul>${shown.map((i) => typeof i === "string" ? `<li>${esc(i)}</li>`
      : `<li>${i.time ? `<span class="t">${esc(i.time)}</span>` : ""}<span>${esc(i.text)}</span></li>`).join("")}</ul>`
      + (more > 0 ? `<div class="more">and ${more} earlier ${more === 1 ? "update" : "updates"} in the chat above</div>` : "");
  }
  const line = headline(m);
  if (line) { html = `<button class="msg-line" aria-expanded="false" title="Show the whole message">${liveWords(esc(line), m.time)}</button><div class="msg-full">${html}</div>`; div.classList.add("oneline"); }
  const buttons = [], routine = [];
  for (const a of meta.actions || []) (ROUTINE.includes(a.kind) ? routine : buttons).push(`<button data-action='${esc(JSON.stringify(a))}'>${esc(a.label)}</button>`);
  for (const c of meta.choices || []) buttons.push(`<button class="choice" data-say="${esc(c.text)}">${esc(c.label)}</button>`);
  if (!meta.choices && /\(yes\s*\/\s*no\)\s*$/i.test(m.text || "")) buttons.push(`<button class="choice" data-say="yes">Yes</button><button class="choice" data-say="no">No</button>`);
  html += foot;
  if (meta.link && ownPath(meta.link.href) && meta.link.label) html += `<a class="msg-link" href="${esc(meta.link.href)}" target="_blank" rel="noopener">${esc(meta.link.label)}</a>`;
  if (buttons.length) html += `<div class="msg-actions">${buttons.join("")}</div>`;
  if (routine.length) { html += `<div class="msg-actions routine">${routine.join("")}</div>`; div.tabIndex = -1; }      // a tap gives it the focus, which shows them
  div.innerHTML = html;
  return div;
}

// The log follows new messages until the supervisor scrolls up; it follows again once they are back at the end.
// Tracked from scroll events (not measured at append time), so the tray or chips changing height cannot unstick it.
let stuck = true;
log.addEventListener("scroll", () => { stuck = log.scrollTop + log.clientHeight >= log.scrollHeight - 40; }, { passive: true });
new ResizeObserver(() => { if (stuck) log.scrollTop = log.scrollHeight; }).observe(log);
export function addChat(list) {
  if (!list.length) return;
  const stick = stuck;
  const frag = document.createDocumentFragment();
  for (const m of list) {
    if (m.role !== "supervisor") {
      const req = m.meta?.req;
      if (req && pending.has(req)) pending.delete(req);
      else if (!req && pending.size) pending.delete(pending.keys().next().value);   // older server: first reply answers the oldest
      if (m.meta?.error) failed = null;
      // earlier clarification buttons are done once FleetMind says something new
      log.querySelectorAll(".msg-actions button.choice:not(.used)").forEach(use);
      if (!visible()) unread++;
    }
    const node = msgNode(m);
    applyFocus(node);
    frag.appendChild(node);
  }
  log.appendChild(frag);
  // Undo and Why? stand under the newest answer; an older one shows its own when pointed at, tapped or reached by Tab
  const mine = log.querySelectorAll(".msg.fleetmind"), last = mine[mine.length - 1];
  log.querySelectorAll(".msg.latest").forEach((e) => { if (e !== last) e.classList.remove("latest"); }); last?.classList.add("latest");
  while (log.children.length > MAX_MSGS) log.firstChild.remove();
  if (stick || list.some((m) => m.role === "supervisor")) { log.scrollTop = log.scrollHeight; stuck = true; }
  badge();
  schedule("stage", "chips");
}
export function clearChat() { log.innerHTML = ""; pending.clear(); failed = null; unread = 0; badge(); schedule("stage"); }

// An answered button stays readable but does nothing more, from the mouse or the keyboard: an old "Yes"
// must not answer a newer question.
function use(b) { b.classList.add("used"); b.setAttribute("aria-disabled", "true"); }

log.addEventListener("click", (e) => {
  if (e.target.closest(".used")) return;
  const line = e.target.closest(".msg-line"); if (line) { line.setAttribute("aria-expanded", String(line.getAttribute("aria-expanded") !== "true")); return; }
  const s = e.target.closest("[data-say]"), a = e.target.closest("[data-action]"), r = e.target.closest(".trace-link");
  if (r) { app.emit("show-run", r.dataset.run); return; }
  if (s) { if (say(s.dataset.say)) s.closest(".msg-actions")?.querySelectorAll("button.choice").forEach(use); return; }
  if (!a) return;
  let act; try { act = JSON.parse(a.dataset.action); } catch { return; }
  const run = act.run ?? a.closest(".msg")?.dataset.run;
  if (act.kind === "suggestion" && act.suggestion) { import("./suggest.js").then((m) => m.answerSuggestion(act.suggestion, true)); use(a); }
  else if (act.kind === "why") { if (run != null) app.emit("show-run", run); else say(act.text || "Why?"); }
  else say(act.text || act.label);
});

const visible = () => shown("chat") && !document.hidden;
function badge() { setCount("chat", unread); }
app.on("ws", () => { if (visible() && unread) { unread = 0; badge(); } });
document.addEventListener("visibilitychange", () => { if (visible()) { unread = 0; badge(); } });

// ------------------------------------------------------------------ the stage indicator
const STAGES = ["understanding", "planning", "sending"];
renderer("stage", () => {
  const box = $("stage"), stage = app.st.snap?.fleet.stage;
  const now = Date.now();
  for (const [req, p] of pending) if (now - p.at > REPLY_TIMEOUT) { pending.delete(req); failed = { text: p.text, error: "No answer from FleetMind yet." }; }
  if (failed) {
    box.hidden = false; box.classList.add("failed"); box.removeAttribute("aria-busy");
    setHtml($("stageText"), `${esc(failed.error)} <button class="small" id="retrySay">Try again</button> <button class="small ghost" id="dismissSay">Dismiss</button>`);
    return;
  }
  box.classList.remove("failed");
  const busy = pending.size > 0 || (stage && stage.stage);
  box.hidden = !busy;
  if (!busy) return;
  box.setAttribute("aria-busy", "true");
  const cur = stage?.stage && STAGES.includes(stage.stage) ? stage.stage : "understanding";
  const i = STAGES.indexOf(cur);
  box.querySelectorAll("li").forEach((li, j) => { li.className = j < i ? "done" : j === i ? "now" : ""; });
  setHtml($("stageText"), "");
});
$("stage").addEventListener("click", (e) => {
  if (e.target.id === "retrySay") { const t = failed?.text; failed = null; say(t); schedule("stage"); }
  if (e.target.id === "dismissSay") { failed = null; schedule("stage"); }
});
setInterval(() => { if (pending.size) schedule("stage"); }, 2000);
app.on("ack", (m) => {
  if (m.for !== "command") return;
  if (m.ok === false) {
    const p = m.req && pending.get(m.req); if (m.req) pending.delete(m.req);
    if (m.limit) { if (!input.value) input.value = p?.text || ""; note(m.error, true); schedule("stage"); return; }      // too long: it goes back in the box, whole
    failed = { text: p?.text, error: m.error || "FleetMind could not take that order." };
    schedule("stage");
  }
});

// ------------------------------------------------------------------ chips and the empty state
// The server's context chips win. Without them, the page makes its own from what it can see.
function localChips(m) {
  const out = [];
  for (const t of m.fleet.trucks) {
    const r = truckInfo(t).risk;
    if (r === "late" || r === "at_risk") out.push(`Add a forklift to ${t.id}`);
  }
  const truth = Object.fromEntries(m.world.robots.map((r) => [r.id, r]));
  for (const f of m.fleet.robots) {
    const b = truth[f.id]?.battery ?? f.battery;
    if (b < 30 && f.online && !f.broken && truth[f.id]?.status !== "charging" && !f.wants_charge) out.push(`Send ${f.name.split(" ").pop()} to charge`);
  }
  const busy = m.fleet.trucks.filter((t) => t.needed > t.loaded);
  if (busy.length) out.push(`When will ${busy[0].id} be ready?`);
  return out;
}
renderer("chips", () => {
  const m = app.st.snap, init = app.st.init; if (!m || !init) return;
  const cmds = init.scenario?.commands || [];
  let chips = Array.isArray(m.fleet.chips) && m.fleet.chips.length ? m.fleet.chips : localChips(m);
  let ctx = true;
  if (!chips.length) { chips = cmds.slice(0, 2); ctx = false; }
  // a chip whose answer or button is on the screen already steps out: the ready time in Trucks, the Why? above, the open suggestion
  const why = log.querySelector(".msg.latest [data-action*='\"why\"']"), offers = openSuggestions(m.fleet).map((s) => s.label), trucks = inSight("trucks");
  chips = [...new Set(chips)].filter((c) => !(why && c === "Why?") && !offers.includes(c) && !(trucks && /^When will Truck \d+ be ready\?$/.test(c))).slice(0, 4);
  setHtml("chips", log.children.length ? chips.map((c) => `<button type="button" class="${ctx ? "ctx" : ""}" data-say="${esc(c)}">${esc(c)}</button>`).join("") : "");
  setHtml("chatExamples", cmds.slice(0, 3).map((c) => `<button type="button" data-say="${esc(c)}">${esc(c)}</button>`).join(""));
});
for (const id of ["chips", "chatExamples"]) $(id).addEventListener("click", (e) => { const b = e.target.closest("[data-say]"); if (b) say(b.dataset.say); });

// ------------------------------------------------------------------ suggestion tray
renderer("tray", () => {
  const m = app.st.snap; if (!m) return;
  // the one in the briefing is not offered twice
  const front = frontAlert()?.suggestion?.id, open = openSuggestions(m.fleet), list = open.filter((s) => s.id !== front).slice(0, 2);
  setHtml("suggestTray", list.map((s) => suggestionHtml(s)).join(""));
  // nor in the conversation, once it is offered above or already answered
  for (const b of log.querySelectorAll('[data-action*=\'"suggestion"\']')) {
    let id; try { id = JSON.parse(b.dataset.action).suggestion; } catch { continue; }
    if (id) b.hidden = id === front || list.some((s) => s.id === id) || !open.some((s) => s.id === id);
  }
});

app.on("brief", () => schedule("tray"));

// ------------------------------------------------------------------ "while you were away"
// Asked for when the tab comes back after a while, or the socket reconnects.
let hiddenAt = null, hiddenTick = null, lastDigestAt = 0;
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { hiddenAt = Date.now(); hiddenTick = app.st.snap?.fleet.tick ?? null; }
  else if (hiddenAt && Date.now() - hiddenAt > 45000 && hiddenTick !== null) requestDigest(hiddenTick);
});
app.on("reconnected", ({ away, tick }) => { if (away > 4000 && tick != null) requestDigest(tick); });
function requestDigest(since) {
  if (Date.now() - lastDigestAt < 15000) return;
  lastDigestAt = Date.now();
  app.send({ type: "digest", since_tick: since });
}
app.on("ack", (m) => {
  if (m.for !== "digest" || m.ok === false) return;
  const items = m.items || [];
  if (!m.text && !items.length) return;
  addChat([{ role: "fleetmind", kind: "digest", time: app.st.snap?.fleet.time || "", text: m.text || "Here is what happened.", meta: { items } }]);
});

// ------------------------------------------------------------------ focus on one truck
function applyFocus(node) {
  const t = app.st.focusTruck;
  node.classList.toggle("dim", !!t && !node.dataset.text?.includes(t.toLowerCase()));
}
app.on("focusTruck", (id) => {
  const bar = $("chatFocus");
  bar.hidden = !id;
  if (id) bar.innerHTML = `<span>Showing <b>${esc(id)}</b> first.</span><button class="ghost" id="clearFocus">Show all</button>`;
  log.querySelectorAll(".msg").forEach(applyFocus);
});
$("chatFocus").addEventListener("click", (e) => { if (e.target.id === "clearFocus") import("./fleet.js").then((m) => m.focusTruck(null)); });
