// The 3D floor's own labels, kept from lying on top of each other: the one that matters stays, the one under it steps
// aside. It only adds a class to the label elements; nothing in the 3D code knows about it.
import { app } from "./core.js";
import { frontAlert, ringOn3d } from "./briefing.js";

const rankOf = (e, name) => {
  const c = e.classList;
  if (name && e.textContent.includes(name)) return 6;               // what the briefing is about
  if (c.contains("fm3d-alert") || c.contains("crit")) return 5;
  if (c.contains("sel")) return 4;
  if (c.contains("fm3d-truck")) return 3;
  if (c.contains("fm3d-tag")) return 2;
  if (c.contains("fm3d-eta")) return 1;
  return 0;                                                          // shelf signs, measures
};
function declutter() {
  if (document.hidden) return;
  const stage = document.getElementById("p-floor3d"); if (!stage || stage.hidden) return;
  const ring = ringOn3d(), a = frontAlert(), e = a?.entity, name = !e ? null : e.kind === "robot" ? app.st.snap?.fleet.robots.find((r) => r.id === e.id)?.name : e.id;
  const list = [...stage.querySelectorAll(".fm3d")].filter((x) => x.style.visibility !== "hidden" && x.style.display !== "none")
    .map((x) => ({ x, k: rankOf(x, name), r: x.getBoundingClientRect() })).filter((l) => l.r.width).sort((p, q) => q.k - p.k);
  const kept = [];
  for (const l of list) {
    const was = l.x.classList.contains("under"), slack = was ? 5 : -1;     // a little sticky, so a passing forklift does not make a sign flicker
    const hit = (o) => l.r.left < o.right + slack && l.r.right > o.left - slack && l.r.top < o.bottom + slack && l.r.bottom > o.top - slack;
    // two forklifts side by side both keep their name; a truck keeps its card unless the alert itself lies on it
    const under = kept.some((o) => o.k > l.k && (l.k < 2 || o.k >= 5) && hit(o.r)) || (ring && l.k < 5 && hit(ring));
    l.x.classList.toggle("under", !!under); if (!under) kept.push(l);
  }
}
setInterval(declutter, 180);
