// Crisp HTML labels over the 3D view (CSS2DRenderer): forklift tags, truck labels, rack letters,
// dimensions and route ETA chips. The overlay is a sibling right after the canvas; only tags and truck
// labels take the pointer. Clicking a tag dispatches "fm:pick" on the canvas.
// After projecting, a placement pass keeps labels off each other and off the controls over the map: the more
// urgent label keeps its place, the other moves aside on a hairline leader, and rack letters give way.
import { Vector3 } from "three";
import { CSS2DRenderer, CSS2DObject } from "../vendor/jsm/renderers/CSS2DRenderer.js";

const CSS = `
/* Labels follow the control room's sheet and use its tokens (style.css): paper, ink, one real edge, regular-weight
   grotesk, no shadows. Colour only for state (at risk, late, broken, charging) or a forklift's identity tile. */
.fm-labels3d{position:absolute;left:0;top:0;pointer-events:none;overflow:hidden;contain:strict;
  font-family:var(--font,"Helvetica Neue",Helvetica,Arial,"Liberation Sans",sans-serif);-webkit-font-smoothing:antialiased;--rack:#24508f}
.fm-labels3d[data-theme=dark]{--rack:#3b6db5}
.fm-labels3d.off{filter:grayscale(1);opacity:.55}
.fm-labels3d svg{position:absolute;inset:0;width:100%;height:100%;fill:none;stroke:var(--edge);stroke-width:1}
.fm3d{position:absolute;left:0;top:0;white-space:nowrap;transition:opacity .2s ease}
.fm3d.away{opacity:0!important;pointer-events:none!important}
.fm3d-tag,.fm3d-truck,.fm3d-alert{background:var(--panel);color:var(--ink);border:1px solid var(--frame);border-radius:var(--r-ctl,9px);
  font-size:var(--t1,13px);font-weight:400;line-height:1.2}
.fm3d-tag,.fm3d-truck{pointer-events:auto}.fm3d-tag,.fm3d-truck{cursor:pointer}
.fm3d-tag{display:flex;align-items:center;gap:7px;padding:2px;border-radius:7px}
.fm3d-tag::after{content:"";position:absolute;left:50%;bottom:-7px;width:1px;height:6px;background:var(--edge)}
.fm3d.led::after{display:none}
.fm3d-tag b,.fm3d-eta b{display:grid;place-items:center;border-radius:4px;background:var(--c);color:#000;font-weight:500}
.fm3d-tag b{width:18px;height:18px;font-size:var(--t1,13px)}
.fm3d-tag .tx{display:none;padding-right:6px}
.fm3d-tag .nm{display:block}
.fm3d-tag .st,.fm3d-tag .jb,.fm3d-tag .bt{display:none;color:var(--ink-2);font-size:var(--t1,13px)}
.fm3d-tag .bt{align-items:center;gap:6px;font-variant-numeric:tabular-nums}
.fm3d-tag .bat{width:34px;height:3px;background:var(--line)}.fm3d-tag .bat i{display:block;height:100%;background:var(--ink)}
.fm3d-tag:hover .tx{display:block}
.fm3d-tag.sel{border-color:var(--ink);outline:1px solid var(--ink)}
.fm3d-tag.sel,.fm3d-tag.warn,.fm3d-tag.crit,.fm3d-tag.charge{padding:4px 2px 4px 4px;border-radius:var(--r-ctl,9px)}
.fm3d-tag.sel b,.fm3d-tag.warn b,.fm3d-tag.crit b,.fm3d-tag.charge b{align-self:flex-start}
.fm3d-tag.sel .tx,.fm3d-tag.warn .tx,.fm3d-tag.crit .tx,.fm3d-tag.charge .tx{display:grid;gap:2px}
.fm3d-tag.sel .st,.fm3d-tag.sel .jb:not(:empty),.fm3d-tag.warn .st,.fm3d-tag.crit .st,.fm3d-tag.charge .st{display:block}
.fm3d-tag.sel .bt{display:flex}
.fm3d-tag.warn:not(.sel){border-color:var(--caution)}.fm3d-tag.warn .st{color:var(--caution-ink)}
.fm3d-tag.crit:not(.sel){border-color:var(--warn)}.fm3d-tag.crit .st{color:var(--warn-ink)}
.fm3d-tag.charge:not(.sel){border-color:var(--ok)}.fm3d-tag.charge .st{color:var(--ok-ink)}
/* the briefing is saying it: the tag only says who, inside the ring */
.fm3d-tag.said:not(.sel) .st{display:none}
.fm3d-tag.low .bat i{background:var(--warn)}
.fm3d-tag.offline{border-style:dashed;color:var(--ink-3)}
.fm3d-truck{display:grid;gap:4px;padding:5px 8px 6px}
.fm3d-truck .hd{display:flex;justify-content:space-between;gap:14px}.fm3d-truck .ct{font-variant-numeric:tabular-nums}
.fm3d-truck .mt{height:3px;background:var(--line)}.fm3d-truck .mt i{display:block;height:100%;background:var(--ink)}
.fm3d-truck .nt{color:var(--ink-2);font-variant-numeric:tabular-nums}
.fm3d-truck.idle{border-color:var(--line-2);color:var(--ink-2);padding:3px 7px}
.fm3d-truck.name{padding:3px 7px}
.fm3d-truck.at_risk{border-color:var(--caution)}.fm3d-truck.at_risk .mt i{background:var(--caution)}.fm3d-truck.at_risk .nt{color:var(--caution-ink)}
.fm3d-truck.late{border-color:var(--warn)}.fm3d-truck.late .mt i{background:var(--warn)}.fm3d-truck.late .nt{color:var(--warn-ink)}
.fm3d-truck.done{border-color:var(--ok)}.fm3d-truck.done .mt i{background:var(--ok)}.fm3d-truck.done .nt{color:var(--ok-ink)}
.fm3d-rack{display:flex;justify-content:center;gap:4px;min-width:17px;padding:1px 4px;border-radius:4px;background:var(--rack);color:#fff;font-weight:500;font-size:var(--t1,13px);line-height:15px}
.fm3d-rack.flip{flex-direction:row-reverse}
.fm3d-dim{padding:0 4px;background:var(--panel);color:var(--ink-2);font-size:var(--t1,13px);line-height:16px}
.fm3d-eta{display:flex;align-items:center;gap:5px;padding:1px 5px 1px 1px;border:1px solid var(--edge);border-radius:5px;background:var(--panel);color:var(--ink);
  font-size:var(--t1,13px);font-variant-numeric:tabular-nums;line-height:1.2}
.fm3d-eta b{width:17px;height:17px;font-size:var(--t1,13px);border-radius:3px}
.fm3d-alert{padding:4px 8px;border-color:var(--warn);color:var(--warn-ink)}
.fm3d-alert.warning{border-color:var(--caution);color:var(--caution-ink)}
@supports (corner-shape:squircle){.fm3d-tag,.fm3d-truck,.fm3d-alert{corner-shape:squircle}}
`;

// Placement order: who keeps its place when two labels want the same spot (0 first).
const rankOf = (c) => {
  if (c.contains("said")) return -1;                 // what the briefing is about
  if (c.contains("fm3d-alert")) return 0;
  if (c.contains("fm3d-tag")) return c.contains("sel") ? 1 : c.contains("crit") || c.contains("warn") ? 2 : c.contains("charge") ? 3 : 6;
  if (c.contains("fm3d-truck")) return c.contains("late") || c.contains("at_risk") ? 4 : c.contains("idle") ? 8 : 5;
  if (c.contains("fm3d-eta")) return 7;
  return c.contains("fm3d-dim") ? 10 : 9;            // a measure moves out of the way of a shelf letter
};
// Where a label may go instead, nearest first: [dx in label widths, dy in px]. Rack letters never move.
const near = (xs, ys, w) => xs.flatMap((x) => ys.map((y) => [x, y])).sort((a, b) => Math.hypot(a[0] * w, a[1]) - Math.hypot(b[0] * w, b[1]));
const SPOTS = {
  tag: near([0, 0.58, -0.58, 1.05, -1.05, 1.6, -1.6], [0, -14, -26, -40, -56, -74, -96, 30], 60),
  truck: near([0, 0.55, -0.55, 1.08, -1.08, 1.6, -1.6], [0, 18, -18, 34, -34, 52, 70, 90, 112], 70),
  eta: near([0, 0.6, -0.6, 1.08, -1.08], [0, -20, 26, -40, 46, -60], 50),
  dim: near([0, 0.6, -0.6, 1.1, -1.1], [0, 18, -18, 36, -36], 60),
  rack: [[0, 0]],
};
const kindOf = (r) => (r === 9 ? "rack" : r === 10 ? "dim" : r === 7 ? "eta" : r === 4 || r === 5 || r === 8 ? "truck" : "tag");

let styled = false;
export class Labels {
  constructor(canvas) {
    this.canvas = canvas;
    if (!styled) { const s = document.createElement("style"); s.id = "fm-labels3d-css"; s.textContent = CSS; document.head.appendChild(s); styled = true; }
    const el = this.el = document.createElement("div");
    el.className = "fm-labels3d";
    canvas.insertAdjacentElement("afterend", el);
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("aria-hidden", "true");
    this.leaders = svg.appendChild(document.createElementNS("http://www.w3.org/2000/svg", "path"));
    el.appendChild(svg);
    this.css = new CSS2DRenderer({ element: el });
    this.fades = new Set(); this.all = new Set(); this.byEl = new WeakMap();
    this.onResize = null;                       // a label changed size: the view draws one more frame
    this.sizes = new ResizeObserver((es) => {
      for (const e of es) {
        const o = this.byEl.get(e.target), b = e.borderBoxSize?.[0];
        if (o && b && b.inlineSize) { o.userData.w = b.inlineSize; o.userData.h = b.blockSize; }
      }
      this.onResize?.();
    });
    this.over = "";                              // what else stands on the floor: a selector, set by the page
    this.ringOf = null;                          // the briefing's ring in page pixels, or null: labels leave it free
    this.controls = []; this.controlsAt = 0; this.last = 0; this.W = this.H = 0;
  }
  setSize(w, h) { this.css.setSize(w, h); this.W = w; this.H = h; this.controlsAt = 0; }
  setTheme(name) { this.el.dataset.theme = name; }
  setConnected(on) { this.el.classList.toggle("off", !on); }
  show(on) { this.el.hidden = !on; }
  // fade: [start, end] in multiples of the camera-to-target distance, or null
  make(className, html, { fade = null, center = [0.5, 1] } = {}) {
    const d = document.createElement("div");
    d.className = "fm3d " + className; d.innerHTML = html;
    const o = new CSS2DObject(d); o.center.set(center[0], center[1]);
    if (fade) { o.userData.fade = fade; this.fades.add(o); }
    Object.assign(o.userData, { op: 1, w: 0, h: 0, spot: 0, ox: 0, oy: 0, away: false, fresh: true });
    this.all.add(o); this.byEl.set(d, o); this.sizes.observe(d);
    return o;
  }
  pickable(o, kind, id) {
    o.element.addEventListener("pointerenter", () => { o.userData.held = true; });
    o.element.addEventListener("pointerleave", () => { o.userData.held = false; this.onResize?.(); });
    o.element.addEventListener("pointerdown", (e) => e.stopPropagation());
    o.element.addEventListener("click", (e) => {
      e.stopPropagation();
      this.canvas.dispatchEvent(new CustomEvent("fm:pick", { detail: { kind, id }, bubbles: true }));
    });
  }
  forget(o) { this.fades.delete(o); this.all.delete(o); this.sizes.unobserve(o.element); o.element.remove(); }

  // The controls drawn over the map, in canvas pixels, read twice a second rather than every frame.
  // Returns true when they changed, so labels come back after a toast or card closes even while nothing moves.
  readControls(now) {
    if (now - this.controlsAt < 500) return false;
    this.controlsAt = now;
    const o = this.canvas.getBoundingClientRect(), out = [];
    for (const s of this.over ? document.querySelectorAll(this.over) : []) {
      if (s.hidden) continue;
      const r = s.getBoundingClientRect();
      if (r.width && r.height && r.right > o.left && r.left < o.right && r.bottom > o.top && r.top < o.bottom) out.push([r.left - o.left, r.top - o.top, r.right - o.left, r.bottom - o.top]);
    }
    const key = out.map((r) => r.map(Math.round).join()).join(";"), changed = key !== this.controlsKey;
    this.controls = out; this.controlsKey = key;
    return changed;
  }

  // Draws the labels. Returns true while one is still sliding to its place.
  render(scene, camera, targetDist) {
    for (const o of this.fades) {
      if (!o.parent) { this.fades.delete(o); continue; }
      const d = camera.position.distanceTo(o.getWorldPosition(_v)) / Math.max(1, targetDist);
      const [a, b] = o.userData.fade;
      const op = d <= a ? 1 : d >= b ? 0 : 1 - (d - a) / (b - a);
      const q = Math.round(op * 10) / 10;
      if (q !== o.userData.op) { o.userData.op = q; o.element.style.opacity = q; o.element.style.visibility = q === 0 ? "hidden" : ""; }
    }
    this.css.render(scene, camera);
    return this.place(camera, performance.now());
  }

  place(camera, now) {
    const { W, H } = this, list = [], taken = this.controls.map((r) => [...r, 4]), ring = this.ringOf?.() || null, firm = [];
    const k = 1 - Math.exp(-Math.min(0.1, (now - this.last) / 1000) / 0.07); this.last = now;
    for (const o of this.all) {
      const el = o.element, u = o.userData;
      if (!o.parent) { this.all.delete(o); this.sizes.unobserve(el); continue; }
      if (el.style.display === "none" || u.op === 0 || el.parentNode !== this.el) { u.fresh = true; continue; }
      if (!u.w) { u.w = el.offsetWidth; u.h = el.offsetHeight; }
      _v.setFromMatrixPosition(o.matrixWorld).project(camera);
      u.ax = (_v.x + 1) * W / 2; u.ay = (1 - _v.y) * H / 2;
      if (u.pair) {                             // two racks back to back: letters in the order they stand on screen
        const x = _v.x, flip = _v.copy(u.pair).applyMatrix4(o.parent.matrixWorld).project(camera).x < x;
        setClass(el, "flip", flip);
      }
      u.rank = rankOf(el.classList);
      list.push(o);
    }
    if (ring) taken.push([...ring, 2]);
    list.sort((a, b) => a.userData.rank - b.userData.rank);
    let moving = false, path = "";
    for (const o of list) {
      const u = o.userData, el = o.element, { w, h, ax, ay, rank } = u, kind = kindOf(rank);
      // something under an open card or a chip is covered: its label stays with it instead of landing on a neighbour
      const covered = this.controls.some((c) => ax > c[0] && ax < c[2] && ay > c[1] && ay < c[3]);
      const bx = ax - w * o.center.x, by = ay - h * o.center.y;
      // an alert is the exception: when it would run into the ring or another alert, it finds clear room like any other
      const clash = covered && rank === 0 && (ring ? [ring, ...firm] : firm).some((t) => bx < t[2] + 3 && bx + w > t[0] - 3 && by < t[3] + 3 && by + h > t[1] - 3);
      const onScreen = (!covered || clash) && ax > -20 && ay > -20 && ax < W + 20 && ay < H + 20;
      const at = (s) => {
        let x = bx + s[0] * (kind === "tag" ? Math.max(w, 60) : w), y = by + s[1];      // a bare letter tile is narrow: its steps still clear a wide alert
        if (onScreen && kind !== "rack") { x = Math.min(Math.max(x, 5), W - w - 5); y = Math.min(Math.max(y, 5), H - h - 5); }
        return [x, y, x + w, y + h];
      };
      const hit = (r, pad) => { let a = 0; for (const t of taken) { const p = t[4] ?? pad, x = Math.min(r[2], t[2]) - Math.max(r[0], t[0]) + p, y = Math.min(r[3], t[3]) - Math.max(r[1], t[1]) + p; if (x > 0 && y > 0) a += x * y; } return a; };
      const spots = SPOTS[kind], pad = kind === "rack" ? 1 : 3;
      let i = 0, away = false;
      if (rank < 0) i = 0;                      // it stands in the ring
      else if (u.held) i = u.spot;                   // never slide out from under the pointer
      else if (onScreen) {
        // a label that moved aside goes home only when there is clear room, so it does not flicker
        if (hit(at(spots[0]), u.spot || u.away ? pad + 5 : pad) > 0) {
          if (!(u.spot && hit(at(spots[u.spot]), 1) === 0)) {
            let best = 0, area = Infinity;
            for (let s = 0; s < spots.length; s++) { const a = hit(at(spots[s]), pad); if (a < area) { area = a; best = s; if (!a) break; } }
            i = best; away = area > 0 && (rank >= 7 || (rank === 5 && ring && hit(at(spots[best]), 0) > w * h * 0.5));    // times, idle trucks, dimensions and rack letters step back
          } else i = u.spot;
        }
      }
      u.spot = i;
      u.away = away; setClass(el, "away", away);
      const r = at(spots[i]), tx = r[0] - bx, ty = r[1] - by;
      // a label still sliding never crosses an alert on its way: it jumps clear instead
      const cross = firm.some((t) => bx + u.ox < t[2] + 2 && bx + u.ox + w > t[0] - 2 && by + u.oy < t[3] + 2 && by + u.oy + h > t[1] - 2);
      if (u.fresh || away || cross) { u.ox = tx; u.oy = ty; u.fresh = false; }
      else { u.ox += (tx - u.ox) * k; u.oy += (ty - u.oy) * k; if (Math.abs(tx - u.ox) + Math.abs(ty - u.oy) > 0.5) moving = true; else { u.ox = tx; u.oy = ty; } }
      // whole pixels: hairlines and small type stay sharp
      const x = Math.round(bx + u.ox), y = Math.round(by + u.oy);
      el.style.transform = `translate(${x}px,${y}px)`;
      if (away) continue;
      if (onScreen) { taken.push(r); if (rank <= 0) firm.push(r); }
      const led = onScreen && kind !== "rack" && kind !== "dim" && Math.hypot(u.ox, u.oy) > 5;
      setClass(el, "led", led);
      if (led) {
        const px = Math.min(Math.max(ax, x + 6), x + w - 6), py = Math.min(Math.max(ay, y), y + h);
        if (Math.hypot(ax - px, ay - py) > 3) path += `M${px.toFixed(1)} ${py.toFixed(1)}L${ax.toFixed(1)} ${ay.toFixed(1)}`;
      }
    }
    if (path !== this.path) { this.path = path; this.leaders.setAttribute("d", path); }
    return moving;
  }
}
const _v = new Vector3();
// the view rewrites class names when a state changes, so compare with the element rather than a stored flag
function setClass(el, name, on) { if (el.classList.contains(name) !== on) el.classList.toggle(name, on); }
