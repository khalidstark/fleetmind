// Edges of things that scroll. Only how they look: nothing here opens, closes or changes anything.
import { $ } from "./util.js";

const CHEV = (d) => `<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="${d}"/></svg>`;

// The bottom bar on a narrow screen is one row that scrolls sideways. An arrow at either end says there is more
// that way, and a press moves the row by most of its width.
function dockArrows() {
  const row = document.querySelector("#dock .dtabs"); if (!row) return;
  const mk = (side, d, label) => {
    const b = document.createElement("button"); b.type = "button"; b.className = `dmore ${side}`; b.hidden = true; b.tabIndex = -1;
    b.setAttribute("aria-label", label); b.innerHTML = CHEV(d);
    b.addEventListener("click", () => row.scrollBy({ left: (side === "r" ? 1 : -1) * row.clientWidth * 0.7, behavior: "smooth" }));
    row.after(b); return b;
  };
  const l = mk("l", "M10 3.5L5.5 8l4.5 4.5", "More windows to the left"), r = mk("r", "M6 3.5l4.5 4.5L6 12.5", "More windows to the right");
  l.after(r); row.before(l);
  const show = () => {
    const more = row.scrollWidth - row.clientWidth > 2;
    l.hidden = !more || row.scrollLeft < 2; r.hidden = !more || row.scrollLeft > row.scrollWidth - row.clientWidth - 2;
  };
  row.addEventListener("scroll", show, { passive: true }); new ResizeObserver(show).observe(row);
  new MutationObserver(show).observe(row, { subtree: true, childList: true, characterData: true });
  // a window opened from elsewhere brings its tab into the row's view
  new MutationObserver((ms) => { for (const m of ms) if (m.target.classList?.contains("on") && !/\bon\b/.test(m.oldValue || "") && row.scrollWidth > row.clientWidth) {
    const t = m.target, a = t.offsetLeft - row.offsetLeft, z = a + t.offsetWidth;
    if (a < row.scrollLeft || z > row.scrollLeft + row.clientWidth) row.scrollTo({ left: Math.max(0, a - 32), behavior: "smooth" });
  } }).observe(row, { subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ["class"] });
  show();
}

// A list cut by its own edge leaves the cut line out whole rather than showing it sliced through its letters, and a
// hairline marks the fold. Anything taller than most of the list is always shown, so nothing can vanish for good,
// and the line that holds the focus is never left out.
const SLACK = 4;      // a line's own air: less than this is off the edge without touching a letter
function fold(box, sel) {
  if (!box) return;
  let raf = 0;
  const run = () => {
    raf = 0; if (!box.isConnected) return;
    const R = box.getBoundingClientRect(), top = R.top + box.clientTop, bot = top + box.clientHeight;
    for (const e of box.querySelectorAll(sel)) {
      const r = e.getBoundingClientRect();
      const cut = r.height > 0 && r.height < box.clientHeight * 0.6 && ((r.top < top - SLACK && r.bottom > top + 0.5) || (r.top < bot - 0.5 && r.bottom > bot + SLACK));
      if (e.classList.contains("infold") !== cut && !(cut && e.contains(document.activeElement))) e.classList.toggle("infold", cut);
    }
    box.classList.toggle("foldtop", box.scrollTop > 1);
    box.classList.toggle("foldbot", box.scrollTop + box.clientHeight < box.scrollHeight - 1);
  };
  const soon = () => { if (!raf) raf = requestAnimationFrame(run); };
  const mo = new MutationObserver(soon), ro = new ResizeObserver(soon), focus = (e) => e.target.closest?.(".infold")?.classList.remove("infold");
  mo.observe(box, { childList: true, subtree: true, characterData: true }); ro.observe(box);
  box.addEventListener("scroll", soon, { passive: true });
  box.addEventListener("focusin", focus);      // whatever takes the focus is shown, cut or not
  soon();
  return () => { mo.disconnect(); ro.disconnect(); cancelAnimationFrame(raf); box.removeEventListener("scroll", soon); box.removeEventListener("focusin", focus); };
}
// the briefing's middle is drawn anew with each step: the fold follows whichever one is there
function foldBrief() {
  const host = $("briefIn"); if (!host) return; let cur = null, stop = null;
  const look = () => { const m = host.querySelector(".bmid"); if (m === cur) return; stop?.(); cur = m; stop = m ? fold(m, ".bmid > :not(.chain), .chain > li > *") : null; };
  new MutationObserver(look).observe(host, { childList: true }); look();
}

dockArrows();
fold($("chatLog"), ".msg.supervisor, .msg:not(.supervisor) > :not(.msg-meta):not(.msg-actions), .msg:not(.supervisor) :is(.msg-meta, .msg-actions) > *");
// never an alert's own words or a truck's ready time: half a warning tells more than none
fold($("acList"), ".ar-actions > *");
foldBrief();
