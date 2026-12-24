// Crisp HTML labels over the 3D view (CSS2DRenderer): forklift tags, truck labels, rack letters,
// dimensions and route ETA chips. The overlay is a sibling right after the canvas; only tags and truck
// labels take the pointer. Clicking a tag dispatches "fm:pick" on the canvas.
import { Vector3 } from "three";
import { CSS2DRenderer, CSS2DObject } from "../vendor/jsm/renderers/CSS2DRenderer.js";

const CSS = `
/* Labels follow the control room's sheet: paper, ink, hairline edges, regular-weight grotesk, no shadows.
   Colour only for state (at risk, late, broken, charging) or a forklift's identity tile. */
.fm-labels3d{position:absolute;left:0;top:0;pointer-events:none;overflow:hidden;contain:strict;
  font-family:var(--font,"Helvetica Neue",Helvetica,Arial,"Liberation Sans",sans-serif);-webkit-font-smoothing:antialiased;
  --l-bg:#fff;--l-fg:#000;--l-sub:#333;--l-line:color-mix(in srgb,#000 24%,transparent);--l-edge:color-mix(in srgb,#000 72%,#fff);
  --rack:#24508f;--ok:#0f8a8a;--caution:#c25a00;--warn:#b81d14;--blue:#24508f}
.fm-labels3d[data-theme=dark]{--l-bg:#111213;--l-fg:#f1f1f1;--l-sub:#bdbfc3;--l-line:color-mix(in srgb,#f1f1f1 21%,transparent);
  --l-edge:color-mix(in srgb,#f1f1f1 55%,#111213);--rack:#3b74c4;--ok:#26b3b3;--caution:#e8770e;--warn:#e5483d;--blue:#5b8fd6}
.fm-labels3d.off{filter:grayscale(1);opacity:.55}
.fm3d{position:absolute;left:0;top:0;white-space:nowrap;will-change:transform;transition:opacity .3s ease}
.fm3d-tag{pointer-events:auto;cursor:pointer;display:flex;align-items:center;gap:7px;padding:2px;border:1px solid var(--l-edge);border-radius:6px;
  background:var(--l-bg);color:var(--l-fg);font-size:12px;font-weight:400;line-height:1.2}
.fm3d-tag::after{content:"";position:absolute;left:50%;bottom:-7px;width:1px;height:6px;background:var(--l-edge)}
.fm3d-tag b{display:grid;place-items:center;width:17px;height:17px;border-radius:3px;background:var(--c);color:#000;font-size:11px;font-weight:600}
.fm3d-tag .tx{display:none;padding-right:6px}
.fm3d-tag .nm{display:block}
.fm3d-tag .st,.fm3d-tag .jb,.fm3d-tag .bt{display:none;color:var(--l-sub);font-size:11px}
.fm3d-tag .bt{align-items:center;gap:6px;font-variant-numeric:tabular-nums}
.fm3d-tag .bat{width:34px;height:3px;background:var(--l-line)}.fm3d-tag .bat i{display:block;height:100%;background:var(--l-fg)}
.fm3d-tag:hover .tx{display:block}
.fm3d-tag.sel{border-color:var(--l-fg);outline:1px solid var(--l-fg);padding:4px 4px 5px}
.fm3d-tag.sel b{align-self:flex-start}
.fm3d-tag.sel .tx{display:grid;gap:2px}.fm3d-tag.sel .st,.fm3d-tag.sel .jb{display:block}.fm3d-tag.sel .bt{display:flex}
.fm3d-tag.warn,.fm3d-tag.crit,.fm3d-tag.charge{padding-right:6px}
.fm3d-tag.warn .tx,.fm3d-tag.crit .tx,.fm3d-tag.charge .tx{display:grid;gap:2px}
.fm3d-tag.warn .st,.fm3d-tag.crit .st,.fm3d-tag.charge .st{display:block}
.fm3d-tag.warn{border-color:var(--caution)}.fm3d-tag.warn .st{color:var(--caution)}
.fm3d-tag.crit{border-color:var(--warn);outline:1px solid var(--warn)}.fm3d-tag.crit .st{color:var(--warn)}
.fm3d-tag.charge{border-color:var(--ok)}.fm3d-tag.charge .st{color:var(--ok)}
.fm3d-tag.low .bat i{background:var(--warn)}
.fm3d-tag.offline{border-style:dashed;opacity:.7}
.fm3d-truck{pointer-events:auto;cursor:pointer;display:grid;gap:5px;min-width:84px;padding:6px 8px 7px;border:1px solid var(--l-edge);border-radius:6px;
  background:var(--l-bg);color:var(--l-fg);font-size:12px;font-weight:400;line-height:1.15}
.fm3d-truck .row{display:flex;justify-content:space-between;gap:12px}.fm3d-truck .n{font-variant-numeric:tabular-nums}
.fm3d-truck .bar{height:3px;background:var(--l-line)}.fm3d-truck .bar i{display:block;height:100%;background:var(--l-fg)}
.fm3d-truck .sub{font-size:11px;color:var(--l-sub)}
.fm3d-truck.idle{border-color:var(--l-line);color:var(--l-sub)}.fm3d-truck.idle .bar,.fm3d-truck.idle .sub{display:none}
.fm3d-truck.at_risk{border-color:var(--caution)}.fm3d-truck.at_risk .bar i{background:var(--caution)}.fm3d-truck.at_risk .sub{color:var(--caution)}
.fm3d-truck.late{border-color:var(--warn);outline:1px solid var(--warn)}.fm3d-truck.late .bar i{background:var(--warn)}.fm3d-truck.late .sub{color:var(--warn)}
.fm3d-truck.done .bar i{background:var(--ok)}.fm3d-truck.done .sub{color:var(--ok)}
.fm3d-rack{display:grid;place-items:center;min-width:19px;height:19px;padding:0 4px;border-radius:4px;background:var(--rack);color:#fff;font-weight:500;font-size:12px}
.fm3d-dim{padding:1px 4px;background:var(--l-bg);color:var(--l-sub);font-size:11px}
.fm3d-eta{display:flex;align-items:center;gap:5px;padding:1px 5px 1px 1px;border:1px solid var(--l-edge);border-radius:4px;background:var(--l-bg);color:var(--l-fg);
  font-size:11px;font-variant-numeric:tabular-nums;line-height:1.2}
.fm3d-eta b{display:grid;place-items:center;width:14px;height:14px;border-radius:2px;background:var(--c);color:#000;font-size:10px;font-weight:600}
.fm3d-eta.sel{border-color:var(--l-fg)}
.fm3d-alert{padding:4px 8px;border-radius:4px;background:var(--warn);color:#fff;font-size:12px;font-weight:400}
.fm3d-alert.warning{background:var(--caution)}
`;

let styled = false;
export class Labels {
  constructor(canvas) {
    this.canvas = canvas;
    if (!styled) { const s = document.createElement("style"); s.id = "fm-labels3d-css"; s.textContent = CSS; document.head.appendChild(s); styled = true; }
    const el = this.el = document.createElement("div");
    el.className = "fm-labels3d";
    canvas.insertAdjacentElement("afterend", el);
    this.css = new CSS2DRenderer({ element: el });
    this.fades = new Set();
  }
  setSize(w, h) { this.css.setSize(w, h); }
  setTheme(name) { this.el.dataset.theme = name; }
  setConnected(on) { this.el.classList.toggle("off", !on); }
  show(on) { this.el.hidden = !on; }
  // fade: [start, end] in multiples of the camera-to-target distance, or null
  make(className, html, { fade = null, center = [0.5, 1] } = {}) {
    const d = document.createElement("div");
    d.className = "fm3d " + className; d.innerHTML = html;
    const o = new CSS2DObject(d); o.center.set(center[0], center[1]);
    if (fade) { o.userData.fade = fade; this.fades.add(o); }
    o.userData.op = 1;
    return o;
  }
  pickable(o, kind, id) {
    o.element.addEventListener("pointerdown", (e) => e.stopPropagation());
    o.element.addEventListener("click", (e) => {
      e.stopPropagation();
      this.canvas.dispatchEvent(new CustomEvent("fm:pick", { detail: { kind, id }, bubbles: true }));
    });
  }
  forget(o) { this.fades.delete(o); o.element.remove(); }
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
  }
}
const _v = new Vector3();
