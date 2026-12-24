// Tabs: one module, so the tab look and motion can change in one place.
// Roving tabindex, arrow keys, Home and End; aria-selected and tabpanels; unread badges.
import { app } from "./core.js";
import { $ } from "./util.js";
// ------------------------------------------------------------------ tabs
const TABS = ["chat", "activity", "bus"];
export function setTab(name, { focus = false } = {}) {
  app.st.tab = name;
  for (const t of document.querySelectorAll(".tab")) {
    const on = t.dataset.tab === name;
    t.classList.toggle("on", on);
    t.setAttribute("aria-selected", String(on));
    t.tabIndex = on ? 0 : -1;
    if (on && focus) t.focus();
  }
  for (const n of TABS) $("pane-" + n).hidden = n !== name;
  app.emit("tab", name);
}
export function setBadge(tab, n, alert = false) {
  const b = document.querySelector(`.tab[data-tab="${tab}"] .badge`); if (!b) return;
  b.hidden = !n; b.textContent = n > 99 ? "99+" : String(n); b.classList.toggle("alert", alert);
  b.setAttribute("aria-label", `${n} new`);
}

export function initTabs() {
  const list = document.querySelector(".tabs");
  list.addEventListener("click", (e) => { const t = e.target.closest(".tab"); if (t) setTab(t.dataset.tab); });
  list.addEventListener("keydown", (e) => {
    const t = e.target.closest(".tab"); if (!t) return;
    const i = TABS.indexOf(t.dataset.tab);
    let j = null;
    if (e.key === "ArrowRight") j = (i + 1) % TABS.length;
    else if (e.key === "ArrowLeft") j = (i - 1 + TABS.length) % TABS.length;
    else if (e.key === "Home") j = 0;
    else if (e.key === "End") j = TABS.length - 1;
    if (j === null) return;
    e.preventDefault(); setTab(TABS[j], { focus: true });
  });
}

