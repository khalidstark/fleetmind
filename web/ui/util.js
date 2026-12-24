// Small helpers shared by the control-room modules.
export const $ = (id) => document.getElementById(id);
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Only touch the DOM where the markup really changed, and change it in place: a live redraw must not take
// keyboard focus away or swallow a click that is half way (pressed before the redraw, released after it).
const keyOf = (n) => n.nodeType === 1 ? n.id || n.dataset.id || n.dataset.truck || n.dataset.sugg || "" : "";
function morph(from, to) {
  if (from.nodeType !== 1) { if (from.nodeValue !== to.nodeValue) from.nodeValue = to.nodeValue; return; }
  for (const a of [...from.attributes]) if (!to.hasAttribute(a.name)) from.removeAttribute(a.name);
  for (const a of to.attributes) if (from.getAttribute(a.name) !== a.value) from.setAttribute(a.name, a.value);
  morphChildren(from, to);
}
function morphChildren(from, to) {
  let at = from.firstChild;
  for (let want = to.firstChild, next; want; want = next) {
    next = want.nextSibling;
    const key = keyOf(want);
    if (key && at && keyOf(at) !== key) {            // the same card further down: bring it up here
      let same = at.nextSibling; while (same && keyOf(same) !== key) same = same.nextSibling;
      if (same) { from.insertBefore(same, at); at = same; }
    }
    if (at && at.nodeName === want.nodeName && keyOf(at) === key) { morph(at, want); at = at.nextSibling; }
    else from.insertBefore(want, at);
  }
  while (at) { const n = at.nextSibling; at.remove(); at = n; }
}
const lastHtml = new WeakMap();
export function setHtml(el, html) {
  if (typeof el === "string") el = $(el);
  if (!el || lastHtml.get(el) === html) return false;
  lastHtml.set(el, html);
  const t = document.createElement("template"); t.innerHTML = html;
  const focused = el.contains(document.activeElement) ? document.activeElement : null;
  morphChildren(el, t.content);
  if (focused && focused.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });   // it moved
  return true;
}
export function setText(el, text) { if (el && el.textContent !== String(text)) el.textContent = text; }

// "13:41" -> minutes since midnight
export function hm(t) {
  const m = /^(\d{1,2}):(\d{2})/.exec(t || "");
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
export function minsText(m) {
  const a = Math.abs(m);
  if (a < 1) return "under a minute";
  if (a < 60) return `${Math.round(a)} min`;
  const h = Math.floor(a / 60), r = Math.round(a % 60);
  return r ? `${h} h ${r} min` : `${h} h`;
}
export function plural(n, one, many = one + "s") { return `${n} ${n === 1 ? one : many}`; }

export const store = {
  get(k, d = null) { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};

// Typing in a field must never trigger single-key shortcuts.
export function isTyping(e) {
  const t = e.target;
  return t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
}

// Severity as an icon with a meaning: a warning triangle for critical and warning, an "i" for information.
export function sevIcon(sev) {
  const s = sev === "critical" || sev === "warning" ? sev : "info";
  const path = s === "info" ? '<circle cx="8" cy="8" r="6"/><path d="M8 7.3v3.9M8 4.9v.1"/>' : '<path d="M8 2l6.5 11.5h-13zM8 6.5v3.2M8 11.6v.1"/>';
  return `<svg class="ico sev-ico ${s}" viewBox="0 0 16 16" aria-hidden="true">${path}</svg>`;
}

export const ICONS = {
  check: '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3 3 7-7"/></svg>',
  clock: '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 4.5V8l2.5 1.5"/></svg>',
  warn: '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2l6.5 11.5h-13zM8 6.5v3.2M8 11.6v.1"/></svg>',
  stop: '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 4.8v3.8M8 11v.1"/></svg>',
  pause: '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M5 3.5v9M11 3.5v9"/></svg>',
  play: '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M5 3.5l7 4.5-7 4.5z"/></svg>',
  spark: '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2v3M8 11v3M2 8h3M11 8h3M4 4l2 2M10 10l2 2M12 4l-2 2M6 10l-2 2"/></svg>',
  target: '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><circle cx="8" cy="8" r="1.5"/></svg>',
  x: '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
};
export const cap = (s) => { s = String(s ?? ""); return s.charAt(0).toUpperCase() + s.slice(1); };
