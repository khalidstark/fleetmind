// Menus: aria-expanded, arrow keys inside, Escape closes and returns focus.
// ------------------------------------------------------------------ menus
const items = (list) => [...list.querySelectorAll("button:not([disabled]), a[href]")].filter((b) => b.offsetParent !== null);
export function closeMenus(except, { restore = false } = {}) {
  for (const list of document.querySelectorAll(".menu-list")) {
    if (list === except || list.hidden) continue;
    list.hidden = true;
    const opener = list.parentElement.querySelector("[data-menu]");
    opener?.setAttribute("aria-expanded", "false");
    if (restore && list.contains(document.activeElement)) opener?.focus();
  }
}
function openMenu(opener, focusFirst) {
  const list = opener.parentElement.querySelector(".menu-list");
  closeMenus(list);
  list.hidden = false; opener.setAttribute("aria-expanded", "true");
  if (focusFirst) (list.querySelector("button.on, [aria-checked='true']") || items(list)[0])?.focus();
}
export function initMenus() {
  document.addEventListener("click", (e) => {
    const opener = e.target.closest("[data-menu]");
    if (opener) {
      const list = opener.parentElement.querySelector(".menu-list");
      if (list.hidden) openMenu(opener, e.detail === 0); else closeMenus();
      return;
    }
    const inMenu = e.target.closest(".menu-list");
    // choosing an item closes its menu; segmented choices inside a menu (autonomy, quality) keep it open
    if (inMenu && e.target.closest("button, a") && !e.target.closest(".seg, .choices")) { closeMenus(); return; }
    if (!inMenu) closeMenus();
  });
  document.addEventListener("keydown", (e) => {
    const list = e.target.closest?.(".menu-list");
    const opener = e.target.closest?.("[data-menu]");
    if (opener && (e.key === "ArrowDown") ) { e.preventDefault(); openMenu(opener, true); return; }
    if (!list) return;
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeMenus(null, { restore: true }); return; }
    if (e.key === "Tab") { closeMenus(); return; }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    const all = items(list), i = all.indexOf(document.activeElement);
    e.preventDefault();
    let j = e.key === "Home" ? 0 : e.key === "End" ? all.length - 1 : e.key === "ArrowDown" ? (i + 1) % all.length : (i - 1 + all.length) % all.length;
    all[j]?.focus();
  }, true);
}
export const anyMenuOpen = () => [...document.querySelectorAll(".menu-list")].some((l) => !l.hidden);
