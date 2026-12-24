// Light and dark. Stored in localStorage "fleetmind.theme"; until the user picks one it follows the system.
import { app } from "./core.js";
import { $, store } from "./util.js";

export const theme = () => document.documentElement.dataset.theme === "dark" ? "dark" : "light";

function apply(t, save) {
  document.documentElement.dataset.theme = t;
  if (save) store.set("fleetmind.theme", t);
  const btn = $("themeBtn");
  btn.setAttribute("aria-label", t === "dark" ? "Switch to light theme" : "Switch to dark theme");
  btn.title = btn.getAttribute("aria-label");
  app.eachView((v) => v.setTheme?.(t));
  app.emit("theme", t);
}

export function initTheme() {
  $("themeBtn").addEventListener("click", () => toggleTheme());
  const mq = matchMedia("(prefers-color-scheme: dark)");
  mq.addEventListener?.("change", (e) => { if (!store.get("fleetmind.theme")) apply(e.matches ? "dark" : "light", false); });
  apply(theme(), false);
}
export function toggleTheme() { apply(theme() === "dark" ? "light" : "dark", true); }
