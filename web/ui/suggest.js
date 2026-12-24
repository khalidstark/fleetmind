// One-click suggestions: the same box in a toast, the alert centre and the chat tray.
// Accept sends {type:"suggestion", id, accept:true}: the server runs the pre-parsed intents, no language model.
import { app, schedule } from "./core.js";
import { esc } from "./util.js";

const local = new Map();   // id -> "accepting" | "ignoring" | "accepted" | "ignored" (optimistic, until the server agrees)
const doneAt = new Map();  // id -> when it was answered; answered ones leave the tray after a few seconds
const settle = (id, v) => { local.set(id, v); doneAt.set(id, Date.now()); setTimeout(() => schedule("tray"), 6100); };

export function suggestionState(s) { return local.get(s.id) || s.state || "open"; }

export function suggestionHtml(s, { compact = false } = {}) {
  const state = suggestionState(s);
  if (state === "accepted" || state === "ignored" || state === "expired") {
    const word = { accepted: "Accepted", ignored: "Ignored", expired: "No longer needed" }[state];
    return `<div class="sugg done" data-sugg="${esc(s.id)}"><div class="sugg-label">Suggestion · ${word}</div><div class="sugg-text">${esc(s.label || s.text)}</div></div>`;
  }
  const busy = state === "accepting" || state === "ignoring";
  return `<div class="sugg" data-sugg="${esc(s.id)}">
    <div class="sugg-label"><svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5a4 4 0 0 1 2.5 7.1V11h-5V9.6A4 4 0 0 1 8 2.5zM6 13.5h4"/></svg>FleetMind suggests</div>
    ${compact ? "" : `<div class="sugg-text">${esc(s.text || s.label)}</div>`}
    <div class="sugg-actions">
      <button class="primary small" data-accept="${esc(s.id)}" ${busy ? "disabled" : ""}>${state === "accepting" ? "Sending…" : esc(s.accept || s.label || "Accept")}</button>
      <button class="ghost small" data-ignore="${esc(s.id)}" ${busy ? "disabled" : ""}>Ignore</button>
    </div></div>`;
}

export function answerSuggestion(id, accept) {
  if (!app.send({ type: "suggestion", id, accept })) { app.emit("toast-error", "Not sent: the warehouse is offline."); return; }
  local.set(id, accept ? "accepting" : "ignoring");
  schedule("alerts", "tray", "toasts");
  setTimeout(() => { if (local.get(id) === "accepting" || local.get(id) === "ignoring") { settle(id, accept ? "accepted" : "ignored"); schedule("alerts", "tray", "toasts"); } }, 4000);
}
app.on("ack", (m) => {
  if (m.for !== "suggestion") return;
  const id = m.id || [...local.keys()].find((k) => local.get(k) === "accepting" || local.get(k) === "ignoring");
  if (!id) return;
  if (m.ok === false) { local.delete(id); app.emit("toast-error", m.error || "That suggestion could not be carried out."); }
  else settle(id, local.get(id) === "ignoring" ? "ignored" : "accepted");
  schedule("alerts", "tray", "toasts");
});
document.addEventListener("click", (e) => {
  const a = e.target.closest("[data-accept]"), i = e.target.closest("[data-ignore]");
  if (a) answerSuggestion(a.dataset.accept, true);
  else if (i) answerSuggestion(i.dataset.ignore, false);
});

// All open suggestions, from the list and from alerts, without duplicates.
export function openSuggestions(fleet) {
  const out = new Map();
  for (const s of fleet.suggestions || []) out.set(s.id, s);
  for (const a of fleet.alerts || []) if (a.suggestion && a.state !== "resolved" && !out.has(a.suggestion.id)) out.set(a.suggestion.id, { ...a.suggestion, alert: a.id });
  const fresh = (id) => !doneAt.has(id) || Date.now() - doneAt.get(id) < 6000;
  return [...out.values()].filter((s) => ((s.state || "open") === "open" || local.has(s.id)) && fresh(s.id));
}
