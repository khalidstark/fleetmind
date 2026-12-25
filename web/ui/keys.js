// Keyboard shortcuts, the shortcut sheet and the Ctrl+K command palette.
import { app } from "./core.js";
import { $, esc, isTyping } from "./util.js";
import { closeMenus, anyMenuOpen } from "./menus.js";
import { togglePanel, restoreMax } from "./workspace.js";

// ------------------------------------------------------------------ dialogs
export function openDialog(id) {
  const d = $(id); if (d.open) return;
  closeMenus(null, { restore: true });      // so that the focus has a visible button to go back to
  d.showModal();
}
for (const d of document.querySelectorAll("dialog.dlg")) {
  d.addEventListener("click", (e) => { if (e.target === d || e.target.closest("[data-close]")) d.close(); });
}
$("keysBtn").addEventListener("click", () => openDialog("keys"));
$("usesBtn").addEventListener("click", () => openDialog("uses"));
$("paletteBtn").addEventListener("click", () => openPalette());

// ------------------------------------------------------------------ palette
let actions = [], shownItems = [], active = 0;
export let paletteSource = () => [];   // set by app.js: returns [{group, label, hint, run}]
export function setPaletteSource(fn) { paletteSource = fn; }

export function openPalette() {
  const d = $("palette"); if (d.open) return;
  actions = paletteSource();
  $("palInput").value = ""; active = 0; draw();
  openDialog("palette");
  $("palInput").focus();
}
function score(item, q) {
  if (!q) return 1;
  const hay = `${item.label} ${item.group} ${item.hint || ""}`.toLowerCase();
  if (hay.includes(q)) return 3 - (item.label.toLowerCase().startsWith(q) ? 0 : 1) + (item.label.toLowerCase().includes(q) ? 1 : 0);
  // all words present, in any order
  const words = q.split(/\s+/).filter(Boolean);
  return words.every((w) => hay.includes(w)) ? 1 : 0;
}
function draw() {
  const q = $("palInput").value.trim().toLowerCase();
  shownItems = actions.map((a) => [a, score(a, q)]).filter(([, s]) => s > 0).sort((x, y) => (q ? y[1] - x[1] : 0)).map(([a]) => a);
  if (q.length > 2) shownItems.push({ group: "Tell FleetMind", label: `Send “${$("palInput").value.trim()}”`, hint: "as a chat order", run: () => app.say($("palInput").value.trim()) });
  active = Math.min(active, Math.max(0, shownItems.length - 1));
  let html = "", group = null;
  shownItems.forEach((a, i) => {
    if (a.group !== group && !q) { html += `<div class="pal-group" role="presentation">${esc(a.group)}</div>`; group = a.group; }
    html += `<div class="pal-item${i === active ? " on" : ""}" role="option" id="pal-${i}" aria-selected="${i === active}" data-i="${i}"><span>${esc(a.label)}</span>${a.hint ? `<small>${esc(a.hint)}</small>` : q ? `<small>${esc(a.group)}</small>` : ""}</div>`;
  });
  $("palList").innerHTML = html || `<div class="pal-empty">No matching action.</div>`;
  $("palInput").setAttribute("aria-activedescendant", shownItems.length ? `pal-${active}` : "");
  $("palList").querySelector(".pal-item.on")?.scrollIntoView({ block: "nearest" });
}
function run(i) {
  const a = shownItems[i]; if (!a) return;
  $("palette").close();
  try { a.run(); } catch (err) { console.error(err); }
}
$("palInput").addEventListener("input", () => { active = 0; draw(); });
$("palInput").addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown") { e.preventDefault(); active = (active + 1) % Math.max(1, shownItems.length); draw(); }
  else if (e.key === "ArrowUp") { e.preventDefault(); active = (active - 1 + shownItems.length) % Math.max(1, shownItems.length); draw(); }
  else if (e.key === "Enter") { e.preventDefault(); run(active); }
});
$("palList").addEventListener("click", (e) => { const it = e.target.closest(".pal-item"); if (it) run(Number(it.dataset.i)); });
$("palList").addEventListener("mousemove", (e) => { const it = e.target.closest(".pal-item"); if (it && Number(it.dataset.i) !== active) { active = Number(it.dataset.i); draw(); } });

// ------------------------------------------------------------------ shortcuts
const interactive = (t) => t.closest?.("button, a, select, input, textarea, [role='button'], [role='tab'], [role='separator'], summary");
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === "k" || e.key === "K")) { e.preventDefault(); $("palette").open ? $("palette").close() : openPalette(); return; }
  if (e.defaultPrevented || document.querySelector("dialog[open]")) return;
  if (e.key === "Escape") {
    if (!$("shiftDone").hidden) { $("shiftDone").hidden = true; return; }
    if (anyMenuOpen()) { closeMenus(null, { restore: true }); return; }
    if (restoreMax()) return;
    if (app.view?.selected) { app.select(null); return; }
    if (app.st.focusTruck) { import("./fleet.js").then((m) => m.focusTruck(null)); return; }
    return;
  }
  if (isTyping(e) || e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key;
  if (k === "/") { e.preventDefault(); app.emit("focus-chat"); return; }
  if (k === "?") { e.preventDefault(); openDialog("keys"); return; }
  if (k === " " && !interactive(e.target)) { e.preventDefault(); app.control("toggle"); return; }
  const speed = { 1: 1, 2: 5, 3: 20 }[k]; if (speed) { app.control("speed", speed); return; }
  if (k === ".") { app.control("step"); return; }
  if (k === "V" && e.shiftKey) { app.showBoth(); return; }
  if (k === "v" || k === "V") { app.toggleView(); return; }
  if (k === "A" && e.shiftKey) { togglePanel("alerts"); return; }
  if (k === "H" && e.shiftKey) { togglePanel("decided"); return; }
  if (k === "l" || k === "L") { togglePanel("logs"); return; }
  if (/^[a-jA-J]$/.test(k) && !e.shiftKey) {
    const robots = app.st.snap?.fleet.robots || [];
    const r = robots.find((f) => f.name.split(" ").pop().toLowerCase() === k.toLowerCase());
    if (r) app.select(app.view.selected === r.id ? null : r.id);
  }
});
